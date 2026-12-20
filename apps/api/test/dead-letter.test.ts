import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import { OutboxRelay, type ModuleHandler } from '../src/platform/events.js'
import { PermissionService } from '../src/platform/permissions.js'
import { buildManagement } from '../src/platform/metrics.js'
import { CLOSE_AUDIT_ACTION, REPLAY_AUDIT_ACTION, auditDeniedOperator, closeDeadLetters, checkOperator, listDeadLetters, replayDeadLetters, safeErrorCode } from '../src/platform/dead-letter.js'
import { EXIT_INCOMPLETE, EXIT_OK, EXIT_USAGE, UsageError, parseReplayCommand, runReplayCommand } from '../src/platform/replay-command.js'
import { contract, createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL

describe('kód chyby v dead letter bez textu výjimky (ADR-142)', () => {
  it('kód projde, text výjimky ne', () => {
    expect(safeErrorCode(null)).toBeNull()
    expect(safeErrorCode('module_disabled')).toBe('module_disabled')
    expect(safeErrorCode('DatabaseError:23505:7f1c')).toBe('DatabaseError:23505:7f1c')
    expect(safeErrorCode('Error: kontakt Jan Novák jan@example.cz nenalezen')).toBe('unclassified')
  })
})

describe.skipIf(!DATABASE_URL)('dead letter a replay (ADR-135)', () => {
  let t: TestApp
  let token: string
  let permissions: PermissionService
  const owner = randomUUID()
  const admin = randomUUID()

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    token = await t.signIn(admin, ['admin'])
    await t.signIn(owner, ['sales'])
    permissions = new PermissionService(t.db, contract, 0)
  })
  afterAll(async () => {
    await t?.close()
  })

  // Nová událost account.created. Ostatní nedoručené události se označí jako doručené, aby relay v testu viděl jen tuto.
  const freshEvent = async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/v1/accounts',
      headers: { authorization: token, 'idempotency-key': randomUUID() },
      payload: { name: `Firma ${randomUUID()}`, owner_id: owner },
    })
    const id = res.json().id
    const { event_id } = await t.db.selectFrom('platform.outbox').select('event_id').where('aggregate_id', '=', id).executeTakeFirstOrThrow()
    await t.db.updateTable('platform.outbox').set({ published_at: new Date() }).where('event_id', '!=', event_id).where('published_at', 'is', null).execute()
    return event_id
  }
  const expireLeases = () => sql`UPDATE platform.outbox SET lease_until = now() - interval '1 second' WHERE published_at IS NULL`.execute(t.db)
  const inboxOf = async (eventId: string) =>
    (await t.db.selectFrom('platform.inbox').select(['handler', 'status', 'attempts']).where('event_id', '=', eventId).orderBy('handler').execute())
  const opts = (handlers: string[], reason = 'INC-1') => ({ knownHandlers: new Set(handlers), actorId: admin, reason })

  // Odběratel, který selhává, dokud test nezmění fail na false. Text chyby nese osobní údaje jako skutečná výjimka.
  const flaky = (name: string) => {
    const h = { fail: true, calls: 0 }
    const handler: ModuleHandler = {
      name,
      module: 'core',
      types: ['account.created'],
      handle: async () => {
        h.calls++
        if (h.fail) throw new Error('kontakt Jan Novák jan@example.cz')
      },
    }
    return { h, handler }
  }
  const counting = (name: string) => {
    const h = { calls: 0 }
    const handler: ModuleHandler = { name, module: 'core', types: ['account.created'], handle: async () => void h.calls++ }
    return { h, handler }
  }

  it('replay události starší 30 dní doručí jen zvolenému odběrateli s auditem', async () => {
    const eventId = await freshEvent()
    const target = flaky('test.target')
    const other = counting('test.other')
    const relay = new OutboxRelay(t.db, [target.handler, other.handler], t.events, t.policies, t.features, t.relayLog, undefined, { batch: 100, leaseSeconds: 30, intervalMs: 1000, maxAttempts: 2 })
    for (let i = 0; i < 2; i++) {
      await expireLeases()
      await relay.tick()
    }
    expect(await inboxOf(eventId)).toEqual([
      { handler: 'test.other', status: 'processed', attempts: 1 },
      { handler: 'test.target', status: 'dead', attempts: 2 },
    ])
    expect(other.h.calls).toBe(1)

    // Událost i záznam processed ostatního odběratele zestárnou, úklid smaže jen záznam processed.
    await sql`UPDATE platform.outbox SET published_at = now() - interval '40 days', occurred_at = now() - interval '40 days' WHERE event_id = ${eventId}::uuid`.execute(t.db)
    await sql`UPDATE platform.inbox SET processed_at = now() - interval '40 days' WHERE event_id = ${eventId}::uuid AND status = 'processed'`.execute(t.db)
    await t.scheduler.run('platform.housekeeping')
    expect(await inboxOf(eventId)).toEqual([{ handler: 'test.target', status: 'dead', attempts: 2 }])

    const listed = (await listDeadLetters(t.db, { handler: 'test.target' })).find((d) => d.event_id === eventId)
    expect(listed).toMatchObject({ handler: 'test.target', type: 'account.created', version: 1, attempts: 2, event_retained: true })
    // Relay ukládá jen typ, kód a id pokusu (ADR-142), výpis kód předá beze změny.
    expect(listed?.error_code).toMatch(/^Error:handler_error:[0-9a-f-]{36}$/)
    expect(JSON.stringify(listed)).not.toContain('Novák')

    const result = await replayDeadLetters(t.db, { handler: 'test.target', eventIds: [eventId] }, opts(['test.target', 'test.other']))
    expect(result.replayed).toEqual([{ handler: 'test.target', event_id: eventId }])
    expect(result.orphaned).toEqual([])
    expect(result.rejected).toEqual([])
    const outbox = await t.db.selectFrom('platform.outbox').select(['published_at', 'attempts', 'redelivery_handlers']).where('event_id', '=', eventId).executeTakeFirstOrThrow()
    expect(outbox).toEqual({ published_at: null, attempts: 0, redelivery_handlers: ['test.target'] })

    target.h.fail = false
    await relay.tick()
    expect(await inboxOf(eventId)).toEqual([{ handler: 'test.target', status: 'processed', attempts: 1 }])
    expect(other.h.calls).toBe(1)
    const after = await t.db.selectFrom('platform.outbox').select(['published_at', 'redelivery_handlers']).where('event_id', '=', eventId).executeTakeFirstOrThrow()
    expect(after.published_at).not.toBeNull()
    expect(after.redelivery_handlers).toBeNull()

    const audit = await t.db.selectFrom('platform.audit_events').selectAll().where('action', '=', REPLAY_AUDIT_ACTION).where('entity_id', '=', `test.target:${eventId}`).execute()
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({ actor_type: 'user', actor_id: admin, outcome: 'success', entity_type: 'inbox', reason: 'INC-1', correlation_id: result.correlation_id })
  })

  it('opakovaný replay nic nezmění, položka, která není dead, se odmítne', async () => {
    const eventId = await freshEvent()
    await t.db.insertInto('platform.inbox').values({ handler: 'test.again', event_id: eventId, status: 'dead', attempts: 5, last_error: null, processed_at: null }).execute()
    const first = await replayDeadLetters(t.db, { handler: 'test.again', eventIds: [eventId] }, opts(['test.again']))
    expect(first.replayed).toHaveLength(1)
    const second = await replayDeadLetters(t.db, { handler: 'test.again', eventIds: [eventId] }, opts(['test.again']))
    expect(second.replayed).toEqual([])
    expect(second.rejected).toEqual([{ handler: 'test.again', event_id: eventId, reason: 'not_dead' }])
    expect(await inboxOf(eventId)).toEqual([{ handler: 'test.again', status: 'failed', attempts: 0 }])
    const audits = await t.db.selectFrom('platform.audit_events').select('id').where('action', '=', REPLAY_AUDIT_ACTION).where('entity_id', '=', `test.again:${eventId}`).execute()
    expect(audits).toHaveLength(1)
  })

  it('položka vypnutého modulu (failed, module_disabled) se nepřehraje', async () => {
    const eventId = await freshEvent()
    await t.db.insertInto('platform.inbox').values({ handler: 'test.disabled', event_id: eventId, status: 'failed', attempts: 0, last_error: 'module_disabled', processed_at: null }).execute()
    const result = await replayDeadLetters(t.db, { handler: 'test.disabled', all: true }, opts(['test.disabled']))
    expect(result).toMatchObject({ replayed: [], orphaned: [], rejected: [] })
    const listed = await listDeadLetters(t.db, { handler: 'test.disabled' })
    expect(listed).toEqual([])
    expect(await inboxOf(eventId)).toEqual([{ handler: 'test.disabled', status: 'failed', attempts: 0 }])
  })

  it('neznámý odběratel se odmítne beze změny', async () => {
    const eventId = await freshEvent()
    await t.db.insertInto('platform.inbox').values({ handler: 'test.removed', event_id: eventId, status: 'dead', attempts: 5, last_error: null, processed_at: null }).execute()
    const result = await replayDeadLetters(t.db, { handler: 'test.removed', all: true }, opts(['test.other']))
    expect(result.rejected).toEqual([{ handler: 'test.removed', event_id: eventId, reason: 'unknown_handler' }])
    expect(await inboxOf(eventId)).toEqual([{ handler: 'test.removed', status: 'dead', attempts: 5 }])
  })

  it('položka bez události v outboxu je osiřelá a nezmění se', async () => {
    const eventId = randomUUID()
    await t.db.insertInto('platform.inbox').values({ handler: 'test.orphan', event_id: eventId, status: 'dead', attempts: 5, last_error: null, processed_at: null }).execute()
    expect((await listDeadLetters(t.db, { handler: 'test.orphan' }))[0]).toMatchObject({ event_id: eventId, type: null, event_retained: false })
    const result = await replayDeadLetters(t.db, { handler: 'test.orphan', eventIds: [eventId] }, opts(['test.orphan']))
    expect(result.orphaned).toEqual([{ handler: 'test.orphan', event_id: eventId }])
    expect(await inboxOf(eventId)).toEqual([{ handler: 'test.orphan', status: 'dead', attempts: 5 }])
  })

  it('replay nedoručené události nechá doručení všem, které ji ještě nezpracovali', async () => {
    const eventId = await freshEvent()
    await t.db.insertInto('platform.inbox').values({ handler: 'test.pending.dead', event_id: eventId, status: 'dead', attempts: 5, last_error: null, processed_at: null }).execute()
    const result = await replayDeadLetters(t.db, { handler: 'test.pending.dead', eventIds: [eventId] }, opts(['test.pending.dead']))
    expect(result.replayed).toHaveLength(1)
    const outbox = await t.db.selectFrom('platform.outbox').select(['published_at', 'redelivery_handlers']).where('event_id', '=', eventId).executeTakeFirstOrThrow()
    expect(outbox).toEqual({ published_at: null, redelivery_handlers: null })
    const dead = counting('test.pending.dead')
    const waiting = counting('test.pending.other')
    await new OutboxRelay(t.db, [dead.handler, waiting.handler], t.events, t.policies, t.features, t.relayLog).tick()
    expect([dead.h.calls, waiting.h.calls]).toEqual([1, 1])
  })

  it('replay-cli: operátor bez oprávnění nic nezmění, výstup nenese důvod ani text chyby', async () => {
    const eventId = await freshEvent()
    await t.db.insertInto('platform.inbox').values({ handler: 'test.cli', event_id: eventId, status: 'dead', attempts: 5, last_error: 'Error:handler_error:0b9a3c1e-2f4d-4c55-9a8b-7e6d5c4b3a21', processed_at: null }).execute()
    const lines: string[] = []
    const deps = { db: t.db, knownHandlers: new Set(['test.cli']), roleHas: (r: string, p: string) => permissions.roleHas(r, p), out: (l: string) => void lines.push(l) }
    const argv = (actor: string) => ['replay', '--handler', 'test.cli', '--event', eventId, '--actor', actor, '--reason', 'INC-42 Jan Novák']

    expect(await runReplayCommand(argv(owner), deps)).toBe(EXIT_USAGE)
    expect(await inboxOf(eventId)).toEqual([{ handler: 'test.cli', status: 'dead', attempts: 5 }])
    expect(await runReplayCommand(['replay', '--handler', 'test.cli', '--event', eventId, '--actor', admin], deps)).toBe(EXIT_USAGE)

    expect(await runReplayCommand(['list', '--handler', 'test.cli'], deps)).toBe(EXIT_OK)
    expect(JSON.parse(lines.at(-2)!)).toMatchObject({ event_id: eventId, error_code: 'Error:handler_error:0b9a3c1e-2f4d-4c55-9a8b-7e6d5c4b3a21', known_handler: true })
    expect(await runReplayCommand(argv(admin), deps)).toBe(EXIT_OK)
    expect(await inboxOf(eventId)).toEqual([{ handler: 'test.cli', status: 'failed', attempts: 0 }])
    expect(await runReplayCommand(argv(admin), deps)).toBe(EXIT_INCOMPLETE)
    expect(lines.join('\n')).not.toContain('Novák')
  })

  it('metrika crm_inbox_dead má štítek handler a klesne po replay', async () => {
    const management = await buildManagement(t.db, t.metrics, [], ['test.metric', 'test.metric.idle'])
    const value = async (handler: string) => {
      const body = (await management.inject({ method: 'GET', url: '/metrics' })).body
      const line = body.split('\n').find((l) => l.startsWith(`crm_inbox_dead{handler="${handler}"} `))
      return line ? Number(line.split(' ')[1]) : null
    }
    try {
      const [a, b] = [await freshEvent(), await freshEvent()]
      for (const e of [a, b]) await t.db.insertInto('platform.inbox').values({ handler: 'test.metric', event_id: e, status: 'dead', attempts: 5, last_error: null, processed_at: null }).execute()
      expect(await value('test.metric')).toBe(2)
      expect(await value('test.metric.idle')).toBe(0)
      await replayDeadLetters(t.db, { handler: 'test.metric', eventIds: [a] }, opts(['test.metric']))
      expect(await value('test.metric')).toBe(1)
      const body = (await management.inject({ method: 'GET', url: '/metrics' })).body
      expect(body).toContain('# TYPE crm_inbox_dead gauge')
      expect(body).not.toMatch(/^crm_inbox_dead \d/m)
    } finally {
      await management.close()
    }
  })

  const dead = (handler: string, eventId: string, lastError: string | null = null) =>
    t.db.insertInto('platform.inbox').values({ handler, event_id: eventId, status: 'dead', attempts: 5, last_error: lastError, processed_at: null }).execute()
  const closedRow = (handler: string, eventId: string) =>
    t.db.selectFrom('platform.inbox').select(['status', 'close_cause', 'last_error']).select((eb) => eb('closed_at', 'is not', null).as('has_closed_at')).where('handler', '=', handler).where('event_id', '=', eventId).executeTakeFirstOrThrow()

  it('close uzavře osiřelou položku s auditem kódu příčiny a důvodu, řádek zůstává (ADR-158)', async () => {
    const eventId = randomUUID()
    await dead('test.close.orphan', eventId, 'Error:handler_error:0b9a3c1e-2f4d-4c55-9a8b-7e6d5c4b3a21')
    const result = await closeDeadLetters(t.db, { handler: 'test.close.orphan', eventIds: [eventId] }, opts(['test.close.orphan'], 'INC-9'))
    expect(result.closed).toEqual([{ handler: 'test.close.orphan', event_id: eventId, cause: 'orphaned' }])
    expect(result.rejected).toEqual([])
    expect(await closedRow('test.close.orphan', eventId)).toEqual({ status: 'closed', close_cause: 'orphaned', last_error: null, has_closed_at: true })
    const audit = await t.db.selectFrom('platform.audit_events').selectAll().where('action', '=', CLOSE_AUDIT_ACTION).where('entity_id', '=', `test.close.orphan:${eventId}`).execute()
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({ actor_type: 'user', actor_id: admin, outcome: 'success', entity_type: 'inbox', reason: 'orphaned: INC-9', correlation_id: result.correlation_id })
    expect(await listDeadLetters(t.db, { handler: 'test.close.orphan' })).toEqual([])
    // Opakované uzavření ani replay uzavřenou položku nezmění.
    const again = await closeDeadLetters(t.db, { handler: 'test.close.orphan', eventIds: [eventId] }, opts(['test.close.orphan']))
    expect(again.rejected).toEqual([{ handler: 'test.close.orphan', event_id: eventId, reason: 'not_dead' }])
    const replay = await replayDeadLetters(t.db, { handler: 'test.close.orphan', eventIds: [eventId] }, opts(['test.close.orphan']))
    expect(replay.rejected).toEqual([{ handler: 'test.close.orphan', event_id: eventId, reason: 'not_dead' }])
  })

  it('close uzavře položku neznámého odběratele, událost pak úklid smaže a relay ji neposílá (ADR-158)', async () => {
    const eventId = await freshEvent()
    await dead('test.close.removed', eventId)
    const result = await closeDeadLetters(t.db, { handler: 'test.close.removed', all: true }, opts(['test.other']))
    expect(result.closed).toEqual([{ handler: 'test.close.removed', event_id: eventId, cause: 'unknown_handler' }])
    expect(await closedRow('test.close.removed', eventId)).toMatchObject({ status: 'closed', close_cause: 'unknown_handler' })
    // Odběratel se stejným názvem se uzavřené položky nedotkne.
    const back = counting('test.close.removed')
    await t.db.updateTable('platform.outbox').set({ published_at: null, lease_until: null }).where('event_id', '=', eventId).execute()
    await new OutboxRelay(t.db, [back.handler], t.events, t.policies, t.features, t.relayLog).tick()
    expect(back.h.calls).toBe(0)
    await sql`UPDATE platform.outbox SET published_at = now() - interval '40 days' WHERE event_id = ${eventId}::uuid`.execute(t.db)
    await t.scheduler.run('platform.housekeeping')
    expect(await t.db.selectFrom('platform.outbox').select('event_id').where('event_id', '=', eventId).executeTakeFirst()).toBeUndefined()
    expect((await closedRow('test.close.removed', eventId)).status).toBe('closed')
  })

  it('close odmítne přehratelnou položku beze změny (ADR-158)', async () => {
    const eventId = await freshEvent()
    await dead('test.close.replayable', eventId)
    const result = await closeDeadLetters(t.db, { handler: 'test.close.replayable', eventIds: [eventId] }, opts(['test.close.replayable']))
    expect(result.closed).toEqual([])
    expect(result.rejected).toEqual([{ handler: 'test.close.replayable', event_id: eventId, reason: 'replayable' }])
    expect((await closedRow('test.close.replayable', eventId)).status).toBe('dead')
    expect(await t.db.selectFrom('platform.audit_events').select('id').where('action', '=', CLOSE_AUDIT_ACTION).where('entity_id', '=', `test.close.replayable:${eventId}`).execute()).toEqual([])
  })

  it('uzavřená položka se nepočítá do crm_inbox_dead (ADR-158)', async () => {
    const management = await buildManagement(t.db, t.metrics, [], ['test.close.metric'])
    const value = async () => {
      const body = (await management.inject({ method: 'GET', url: '/metrics' })).body
      return Number(body.split('\n').find((l) => l.startsWith('crm_inbox_dead{handler="test.close.metric"} '))!.split(' ')[1])
    }
    try {
      const eventId = randomUUID()
      await dead('test.close.metric', eventId)
      expect(await value()).toBe(1)
      await closeDeadLetters(t.db, { handler: 'test.close.metric', eventIds: [eventId] }, opts(['test.close.metric']))
      expect(await value()).toBe(0)
    } finally {
      await management.close()
    }
  })

  it('replay-cli close: operátor bez oprávnění nic nezmění a odmítnutí se audituje, výstup nenese důvod', async () => {
    const eventId = randomUUID()
    await dead('test.close.cli', eventId)
    const lines: string[] = []
    const deps = { db: t.db, knownHandlers: new Set(['test.close.cli']), roleHas: (r: string, p: string) => permissions.roleHas(r, p), out: (l: string) => void lines.push(l) }
    const argv = (actor: string) => ['close', '--handler', 'test.close.cli', '--event', eventId, '--actor', actor, '--reason', 'INC-77 Jan Novák']
    expect(await runReplayCommand(argv(owner), deps)).toBe(EXIT_USAGE)
    expect((await closedRow('test.close.cli', eventId)).status).toBe('dead')
    const correlation = JSON.parse(lines.at(-1)!).correlation_id as string
    const denied = await t.db.selectFrom('platform.audit_events').selectAll().where('correlation_id', '=', correlation).execute()
    expect(denied).toHaveLength(1)
    expect(denied[0]).toMatchObject({ action: CLOSE_AUDIT_ACTION, outcome: 'denied', actor_id: owner, reason: 'not_permitted' })
    expect(await runReplayCommand(['close', '--handler', 'test.close.cli', '--event', eventId, '--actor', admin], deps)).toBe(EXIT_USAGE)
    expect(await runReplayCommand(argv(admin), deps)).toBe(EXIT_OK)
    expect(JSON.parse(lines.at(-1)!).closed).toEqual([{ handler: 'test.close.cli', event_id: eventId, cause: 'orphaned' }])
    expect(lines.join('\n')).not.toContain('Novák')
  })

  it('operátor je aktivní uživatel s oprávněním crm:settings:admin, odmítnutí se audituje', async () => {
    const roleHas = (role: string, p: string) => permissions.roleHas(role, p)
    expect(await checkOperator(t.db, admin, roleHas)).toBe('ok')
    expect(await checkOperator(t.db, owner, roleHas)).toBe('not_permitted')
    expect(await checkOperator(t.db, randomUUID(), roleHas)).toBe('unknown_user')
    expect(await checkOperator(t.db, 'neplatne', roleHas)).toBe('invalid_id')
    const inactive = randomUUID()
    await t.signIn(inactive, ['admin'])
    await t.db.updateTable('platform.users').set({ active: false }).where('id', '=', inactive).execute()
    expect(await checkOperator(t.db, inactive, roleHas)).toBe('inactive_user')
    await auditDeniedOperator(t.db, owner, 'not_permitted', 'replay:test')
    const denied = await t.db.selectFrom('platform.audit_events').selectAll().where('action', '=', REPLAY_AUDIT_ACTION).where('outcome', '=', 'denied').where('correlation_id', '=', 'replay:test').execute()
    expect(denied).toHaveLength(1)
    expect(denied[0]).toMatchObject({ actor_id: owner, entity_type: 'inbox', entity_id: null, reason: 'not_permitted' })
  })
})

describe('parametry replay-cli (ADR-135)', () => {
  const actor = randomUUID()
  const event = randomUUID()
  const code = (argv: string[]) => {
    try {
      parseReplayCommand(argv)
      return 'ok'
    } catch (e) {
      return e instanceof UsageError ? e.code : 'unexpected'
    }
  }

  it('přehrání vyžaduje odběratele, události nebo --all, uživatele a důvod', () => {
    expect(parseReplayCommand(['replay', '--handler', 'h', '--event', event, '--actor', actor, '--reason', ' INC-7 '])).toEqual({
      command: 'replay',
      selection: { handler: 'h', eventIds: [event] },
      actorId: actor,
      reason: 'INC-7',
    })
    expect(parseReplayCommand(['replay', '--handler', 'h', '--all', '--actor', actor, '--reason', 'INC-7'])).toMatchObject({ selection: { handler: 'h', all: true } })
    expect(code(['replay', '--handler', 'h', '--event', event, '--actor', actor])).toBe('missing_reason')
    expect(code(['replay', '--handler', 'h', '--event', event, '--actor', actor, '--reason', '  '])).toBe('missing_reason')
    expect(code(['replay', '--handler', 'h', '--event', event, '--actor', actor, '--reason', 'x'.repeat(501)])).toBe('reason_too_long')
    expect(code(['replay', '--handler', 'h', '--event', event, '--reason', 'INC-7'])).toBe('missing_actor')
    expect(code(['replay', '--handler', 'h', '--event', event, '--actor', 'jan', '--reason', 'INC-7'])).toBe('invalid_actor')
    expect(code(['replay', '--event', event, '--actor', actor, '--reason', 'INC-7'])).toBe('missing_handler')
    expect(code(['replay', '--handler', 'h', '--actor', actor, '--reason', 'INC-7'])).toBe('missing_event')
    expect(code(['replay', '--handler', 'h', '--all', '--event', event, '--actor', actor, '--reason', 'INC-7'])).toBe('event_and_all')
    expect(code(['replay', '--handler', 'h', '--event', 'x', '--actor', actor, '--reason', 'INC-7'])).toBe('invalid_event_id')
    expect(code(['replay', '--handler', 'h', '--event', event, '--actor', actor, '--reason', 'INC-7', '--neznamy'])).toBe('invalid_arguments')
  })

  it('uzavření má stejné povinné parametry jako přehrání', () => {
    expect(parseReplayCommand(['close', '--handler', 'h', '--all', '--actor', actor, '--reason', 'INC-7'])).toEqual({ command: 'close', selection: { handler: 'h', all: true }, actorId: actor, reason: 'INC-7' })
    expect(code(['close', '--handler', 'h', '--all', '--actor', actor])).toBe('missing_reason')
    expect(code(['close', '--handler', 'h', '--all', '--reason', 'INC-7'])).toBe('missing_actor')
    expect(code(['close', '--handler', 'h', '--actor', actor, '--reason', 'INC-7'])).toBe('missing_event')
  })

  it('výpis a neznámý příkaz', () => {
    expect(parseReplayCommand(['list'])).toEqual({ command: 'list', limit: 1000 })
    expect(parseReplayCommand(['list', '--handler', 'h', '--limit', '5'])).toEqual({ command: 'list', handler: 'h', limit: 5 })
    expect(code(['list', '--limit', '0'])).toBe('invalid_limit')
    expect(code(['list', '--reason', 'x'])).toBe('invalid_arguments')
    expect(code([])).toBe('missing_command')
    expect(code(['smazat'])).toBe('unknown_command')
  })
})
