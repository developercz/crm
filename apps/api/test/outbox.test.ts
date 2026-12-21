import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import { OutboxRelay, type EventEnvelope, type ModuleHandler } from '../src/platform/events.js'
import { createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL

describe.skipIf(!DATABASE_URL)('outbox a inbox (ADR-36, ADR-61)', () => {
  let t: TestApp
  let token: string
  const owner = randomUUID()

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    token = `Bearer ${await t.token(randomUUID(), ['admin'])}`
    // Vlastník firmy musí být známý aktivní uživatel (ADR-138).
    await t.signIn(owner, ['sales'])
  })
  afterAll(async () => {
    await t?.close()
  })

  const createAccount = async () =>
    t.app.inject({
      method: 'POST',
      url: '/v1/accounts',
      headers: { authorization: token, 'idempotency-key': randomUUID() },
      payload: { name: `Firma ${randomUUID()}`, owner_id: owner },
    })

  // Odstup opakování se v testu zkrátí posunem leasu do minulosti.
  const expireLeases = () => sql`UPDATE platform.outbox SET lease_until = now() - interval '1 second' WHERE published_at IS NULL`.execute(t.db)

  it('doručí událost každému odběrateli jednou a označí ji jako publikovanou', async () => {
    const received: EventEnvelope[] = []
    const handler: ModuleHandler = { name: 'test.once', module: 'core', types: ['account.created'], handle: async (e) => void received.push(e) }
    await createAccount()
    const relay = new OutboxRelay(t.db, [handler], t.events, t.policies, t.features, t.relayLog)
    while ((await relay.tick()) > 0) {}
    const count = received.length
    expect(count).toBeGreaterThan(0)
    await relay.tick()
    expect(received.length).toBe(count)
    const pending = await t.db.selectFrom('platform.outbox').select('event_id').where('published_at', 'is', null).execute()
    expect(pending).toEqual([])
  })

  it('selhání se opakuje a po vyčerpání pokusů skončí v dead letter', async () => {
    let calls = 0
    const failing: ModuleHandler = {
      module: 'core',
      name: 'test.failing',
      types: ['account.created'],
      handle: async () => {
        calls++
        throw new Error('selhání odběratele pro Jana Malá, jana.mala@example.cz')
      },
    }
    const res = await createAccount()
    const relay = new OutboxRelay(t.db, [failing], t.events, t.policies, t.features, t.relayLog, undefined, { batch: 100, leaseSeconds: 30, intervalMs: 1000, maxAttempts: 3 })
    for (let i = 0; i < 3; i++) {
      await expireLeases()
      await relay.tick()
    }
    const id = res.json().id
    const event = await t.db.selectFrom('platform.outbox').selectAll().where('aggregate_id', '=', id).executeTakeFirstOrThrow()
    const inbox = await t.db
      .selectFrom('platform.inbox')
      .selectAll()
      .where('handler', '=', 'test.failing')
      .where('event_id', '=', event.event_id)
      .executeTakeFirstOrThrow()
    expect(inbox.status).toBe('dead')
    expect(inbox.attempts).toBe(3)
    // V inboxu jen typ, kód a id pokusu, text výjimky ne (ADR-142). Záznam v logu nese stejné id pokusu.
    expect(inbox.last_error).toMatch(/^Error:handler_error:[0-9a-f-]{36}$/)
    expect(inbox.last_error).not.toMatch(/Jana|Malá|example/)
    const attemptId = inbox.last_error!.split(':')[2]
    const logged = t.relayErrors.find((r) => r.attempt_id === attemptId)
    expect(logged).toMatchObject({ handler: 'test.failing', event_id: event.event_id, correlation_id: event.correlation_id, dead: true })
    expect(event.published_at).not.toBeNull()
    expect(calls).toBeGreaterThanOrEqual(3)
    // Událost s položkou dead přežije úklid i po 30 dnech, aby šla přehrát (ADR-135).
    await sql`UPDATE platform.outbox SET published_at = now() - interval '40 days' WHERE event_id = ${event.event_id}::uuid`.execute(t.db)
    await t.scheduler.run('platform.housekeeping')
    expect(await t.db.selectFrom('platform.outbox').select('event_id').where('event_id', '=', event.event_id).executeTakeFirst()).toBeDefined()
  })

  it('přehraná událost jde jen odběratelům z redelivery_handlers a sloupec se po doručení vynuluje (ADR-135)', async () => {
    const calls: string[] = []
    const handler = (name: string): ModuleHandler => ({ name, module: 'core', types: ['account.created'], handle: async () => void calls.push(name) })
    const id = (await createAccount()).json().id
    const event = await t.db.selectFrom('platform.outbox').select('event_id').where('aggregate_id', '=', id).executeTakeFirstOrThrow()
    // Stav po replay: událost doručená dřív, odběratel test.replayed vrácený z dead do failed, záznam test.other smazaný úklidem.
    await t.db.insertInto('platform.inbox').values({ handler: 'test.replayed', event_id: event.event_id, status: 'failed', attempts: 0, last_error: null, processed_at: null }).execute()
    await t.db.updateTable('platform.outbox').set({ published_at: null, lease_until: null, redelivery_handlers: ['test.replayed'] }).where('event_id', '=', event.event_id).execute()
    await t.db.updateTable('platform.outbox').set({ published_at: new Date() }).where('event_id', '!=', event.event_id).where('published_at', 'is', null).execute()
    const relay = new OutboxRelay(t.db, [handler('test.replayed'), handler('test.other')], t.events, t.policies, t.features, t.relayLog)
    await relay.tick()
    expect(calls).toEqual(['test.replayed'])
    const row = await t.db.selectFrom('platform.outbox').select(['published_at', 'redelivery_handlers']).where('event_id', '=', event.event_id).executeTakeFirstOrThrow()
    expect(row.published_at).not.toBeNull()
    expect(row.redelivery_handlers).toBeNull()
    const inbox = await t.db.selectFrom('platform.inbox').select(['handler', 'status']).where('event_id', '=', event.event_id).execute()
    expect(inbox).toEqual([{ handler: 'test.replayed', status: 'processed' }])
  })

  it('položka přehraná během doručování se nezapíše jako vyřízená a relay ji zpracuje znovu (ADR-135)', async () => {
    let calls = 0
    const id = (await createAccount()).json().id
    const event = await t.db.selectFrom('platform.outbox').select('event_id').where('aggregate_id', '=', id).executeTakeFirstOrThrow()
    await t.db.updateTable('platform.outbox').set({ published_at: new Date() }).where('event_id', '!=', event.event_id).where('published_at', 'is', null).execute()
    await t.db.insertInto('platform.inbox').values({ handler: 'test.dead', event_id: event.event_id, status: 'dead', attempts: 5, last_error: null, processed_at: null }).execute()
    // Druhý odběratel při doručování napodobí replay, který mezitím vrátí položku test.dead do failed.
    const replaying: ModuleHandler = {
      name: 'test.replaying',
      module: 'core',
      types: ['account.created'],
      handle: async () => {
        await t.db.updateTable('platform.inbox').set({ status: 'failed', attempts: 0 }).where('handler', '=', 'test.dead').where('event_id', '=', event.event_id).execute()
      },
    }
    const dead: ModuleHandler = { name: 'test.dead', module: 'core', types: ['account.created'], handle: async () => void calls++ }
    const relay = new OutboxRelay(t.db, [dead, replaying], t.events, t.policies, t.features, t.relayLog)
    await relay.tick()
    expect(calls).toBe(0)
    const row = await t.db.selectFrom('platform.outbox').select(['published_at', 'lease_until']).where('event_id', '=', event.event_id).executeTakeFirstOrThrow()
    expect(row.published_at).toBeNull()
    expect(row.lease_until).toBeNull()
    await relay.tick()
    expect(calls).toBe(1)
    expect((await t.db.selectFrom('platform.outbox').select('published_at').where('event_id', '=', event.event_id).executeTakeFirstOrThrow()).published_at).not.toBeNull()
  })
})
