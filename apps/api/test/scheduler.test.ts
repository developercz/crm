import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import { contract, createTestApp, type TestApp } from './helpers.js'
import { Scheduler } from '../src/platform/scheduler.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const OWNER = randomUUID()
const ENGINEER = randomUUID()
const czk = (amount: string) => ({ amount, currency: 'CZK' })

describe.skipIf(!DATABASE_URL)('politiky, plánovač a úkoly (ADR-61, ADR-62, ADR-69, ADR-84, ADR-93)', () => {
  let t: TestApp
  const auth: Record<string, string> = {}
  let pipeline: { id: string; stages: { id: string; name: string }[] }
  let accountId: string

  const req = (method: string, url: string, who: string, payload?: object, ifMatch?: string) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: auth[who]!, ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) },
      ...(payload ? { payload } : {}),
    })

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    auth.owner = `Bearer ${await t.token(OWNER, ['sales'])}`
    auth.engineer = `Bearer ${await t.token(ENGINEER, ['sales'])}`
    auth.admin = `Bearer ${await t.token(randomUUID(), ['admin'])}`
    for (const who of ['owner', 'engineer', 'admin']) await req('GET', '/v1/users/me', who)
    pipeline = (
      await req('POST', '/v1/pipelines', 'admin', {
        name: 'Plánovač',
        stages: [
          { name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10 },
          { name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 30, is_won: true },
          { name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 40, is_lost: true },
        ],
      })
    ).json()
    accountId = (await req('POST', '/v1/accounts', 'owner', { name: 'Théta', owner_id: OWNER })).json().id
  })
  afterAll(async () => {
    await t?.close()
  })

  const heldDeal = async () => {
    const deal = (
      await req('POST', '/v1/deals', 'owner', { name: `D ${randomUUID()}`, account_id: accountId, pipeline_id: pipeline.id, stage_id: pipeline.stages[0]!.id, amount: czk('1000.00'), owner_id: OWNER })
    ).json()
    await req('POST', `/v1/deals/${deal.id}/hold`, 'owner', { on_hold: true, on_hold_until: '2099-01-01', reason: 'rozpočet' }, '"1"')
    await t.db.updateTable('deals.deals').set({ on_hold_until: '2020-01-01' }).where('id', '=', deal.id).execute()
    return deal as { id: string }
  }
  const setPolicy = async (values: object) => {
    const current = await req('GET', '/v1/settings/policies', 'owner')
    return req('PATCH', '/v1/settings/policies', 'admin', { values, reason: 'test' }, current.headers.etag as string)
  }

  it('politiky: čte každý, mění jen admin s důvodem, kontrola pásma a jazyka, událost se změněnými klíči', async () => {
    const res = await req('GET', '/v1/settings/policies', 'owner')
    expect(res.statusCode).toBe(200)
    expect(contract.validateSchema('Policies', res.json())).toEqual([])
    expect(res.json().values.deal_hold_expiry_action).toBe('auto_resume')
    expect((await req('PATCH', '/v1/settings/policies', 'owner', { values: { deal_reopen_enabled: false }, reason: 'x' }, res.headers.etag as string)).statusCode).toBe(403)
    expect((await setPolicy({ company_timezone: 'Mars/Olympus' })).statusCode).toBe(422)
    expect((await setPolicy({ default_locale: 'en' })).statusCode).toBe(422)
    expect((await setPolicy({ nesmysl: true })).statusCode).toBe(422)
    const ok = await setPolicy({ lead_first_response_hours: 8, company_timezone: 'Europe/Prague' })
    expect(ok.statusCode).toBe(200)
    expect(ok.json().values.lead_first_response_hours).toBe(8)
    const ev = await t.db.selectFrom('platform.outbox').select(['data', 'aggregate_id']).where('type', '=', 'settings.policies_changed').orderBy('occurred_at', 'desc').executeTakeFirstOrThrow()
    expect(ev.data).toEqual({ version: 2, changed_keys: ['lead_first_response_hours'] })
    expect(ev.aggregate_id).toBe('6f1c2a00-0000-4000-8000-000000000001')
    const lead = (await req('POST', '/v1/leads', 'owner', { last_name: 'Rychlý', source: 'web', owner_id: OWNER })).json().lead
    expect(new Date(lead.first_response_due_at).getTime() - Date.now()).toBeLessThan(8 * 3_600_000 + 60_000)
  })

  it('auto_resume obnoví pozastavený obchod systémovou změnou jednou', async () => {
    const deal = await heldDeal()
    expect(await t.scheduler.run('deals.hold_expiry')).toBeGreaterThanOrEqual(1)
    const after = (await req('GET', `/v1/deals/${deal.id}`, 'owner')).json()
    expect(after).toMatchObject({ on_hold: false, forecast_category: 'pipeline' })
    const hist = (await req('GET', `/v1/deals/${deal.id}/history`, 'owner')).json().items.at(-1)
    expect(hist).toMatchObject({ change_type: 'hold_changed', cause: 'hold_expired', actor_id: null })
    const ev = await t.db.selectFrom('platform.outbox').select(['data', 'actor']).where('aggregate_id', '=', deal.id).where('type', '=', 'deal.hold_changed').orderBy('aggregate_version', 'desc').executeTakeFirstOrThrow()
    expect(ev.data).toMatchObject({ on_hold: false, cause: 'hold_expired' })
    expect(ev.actor).toEqual({ type: 'system', id: null })
    expect(await t.scheduler.run('tasks.hold_reminders')).toBe(0)
  })

  it('reminder_task založí vlastníkovi jeden úkol a obchod zůstane pozastavený', async () => {
    expect((await setPolicy({ deal_hold_expiry_action: 'reminder_task' })).statusCode).toBe(200)
    try {
      const deal = await heldDeal()
      expect(await t.scheduler.run('deals.hold_expiry')).toBe(0)
      expect(await t.scheduler.run('tasks.hold_reminders')).toBeGreaterThanOrEqual(1)
      expect(await t.scheduler.run('tasks.hold_reminders')).toBe(0)
      const tasks = (await req('GET', `/v1/tasks?assignee_id=${OWNER}&status=open`, 'owner')).json().items
      const reminder = tasks.filter((x: { related: { deal_id?: string } }) => x.related.deal_id === deal.id)
      expect(reminder).toHaveLength(1)
      expect(contract.validateSchema('Task', reminder[0])).toEqual([])
      expect((await req('GET', `/v1/deals/${deal.id}`, 'owner')).json().on_hold).toBe(true)
    } finally {
      await setPolicy({ deal_hold_expiry_action: 'auto_resume' })
    }
  })

  it('uplynutí lhůty podprocesu publikuje process.sla_breached jen jednou', async () => {
    const deal = (
      await req('POST', '/v1/deals', 'owner', { name: 'SLA', account_id: accountId, pipeline_id: pipeline.id, stage_id: pipeline.stages[0]!.id, amount: czk('1.00'), owner_id: OWNER })
    ).json()
    const inst = (await req('POST', '/v1/processes', 'owner', { type: 'presales', parent_type: 'deal', parent_id: deal.id, assignee_id: ENGINEER })).json()
    await t.db.updateTable('processes.instances').set({ due_at: new Date(Date.now() - 60_000) }).where('id', '=', inst.id).execute()
    expect(await t.scheduler.run('processes.sla')).toBe(1)
    expect(await t.scheduler.run('processes.sla')).toBe(0)
    const ev = await t.db.selectFrom('platform.outbox').select('data').where('aggregate_id', '=', inst.id).where('type', '=', 'process.sla_breached').execute()
    expect(ev).toHaveLength(1)
  })

  it('úkoly: výchozí řešitel je autor, zamčený lead nelze navázat, cizí úkol není vidět', async () => {
    const task = (await req('POST', '/v1/tasks', 'owner', { title: 'Zavolat', due_at: '2099-01-01T09:00:00Z' })).json()
    expect(task.assignee_id).toBe(OWNER)
    expect((await req('GET', `/v1/tasks/${task.id}`, 'engineer')).statusCode).toBe(404)
    const done = await req('PATCH', `/v1/tasks/${task.id}`, 'owner', { status: 'done' }, '"1"')
    expect(done.json().status).toBe('done')
    expect((await req('PATCH', `/v1/tasks/${task.id}`, 'owner', { status: 'open' }, '"2"')).json().status).toBe('open')
    const lead = (await req('POST', '/v1/leads', 'owner', { last_name: 'Zamčený', source: 'web', owner_id: OWNER })).json().lead
    await t.db.updateTable('leads.leads').set({ erasure_pending: true }).where('id', '=', lead.id).execute()
    expect((await req('POST', '/v1/tasks', 'owner', { title: 'X', due_at: '2099-01-01T09:00:00Z', related: { lead_id: lead.id } })).statusCode).toBe(409)
    expect((await req('POST', '/v1/tasks', 'owner', { title: 'X', due_at: '2099-01-01T09:00:00Z', related: { lead_id: lead.id, deal_id: randomUUID() } })).statusCode).toBe(422)
  })

  it('úkoly záznamu: filtr podle leadu vrátí jen jeho úkoly (ADR-118)', async () => {
    const lead = (await req('POST', '/v1/leads', 'owner', { last_name: 'S úkoly', source: 'web', owner_id: OWNER })).json().lead
    const mine = (await req('POST', '/v1/tasks', 'owner', { title: 'Zavolat leadu', due_at: '2099-01-02T09:00:00Z', related: { lead_id: lead.id } })).json()
    await req('POST', '/v1/tasks', 'owner', { title: 'Jiný úkol', due_at: '2099-01-02T09:00:00Z' })
    const listed = (await req('GET', `/v1/tasks?lead_id=${lead.id}`, 'owner')).json().items
    expect(listed.map((x: { id: string }) => x.id)).toEqual([mine.id])
    expect(listed[0].related).toEqual({ lead_id: lead.id })
    expect((await req('GET', '/v1/tasks?deal_id=neplatne', 'owner')).statusCode).toBe(422)
  })

  it('úklid maže staré klíče idempotence a zpracované události (ADR-61)', async () => {
    await sql`INSERT INTO platform.idempotency_keys (user_id, operation_id, key, request_hash, created_at) VALUES (${OWNER}::uuid, 'x', 'old', 'h', now() - interval '2 days')`.execute(t.db)
    await sql`UPDATE platform.outbox SET published_at = now() - interval '31 days' WHERE event_id IN (SELECT event_id FROM platform.outbox LIMIT 1)`.execute(t.db)
    expect(await t.scheduler.run('platform.housekeeping')).toBeGreaterThanOrEqual(2)
    const old = await t.db.selectFrom('platform.idempotency_keys').select('key').where('key', '=', 'old').execute()
    expect(old).toEqual([])
  })

  it('úklid nesmaže starou událost s položkou dead, starou bez ní smaže (ADR-135)', async () => {
    const created = async () => {
      const id = (await req('POST', '/v1/accounts', 'owner', { name: `Úklid ${randomUUID()}`, owner_id: OWNER })).json().id
      return (await t.db.selectFrom('platform.outbox').select('event_id').where('aggregate_id', '=', id).executeTakeFirstOrThrow()).event_id
    }
    const [withDead, withoutDead] = [await created(), await created()]
    await sql`UPDATE platform.outbox SET published_at = now() - interval '31 days' WHERE event_id IN (${withDead}::uuid, ${withoutDead}::uuid)`.execute(t.db)
    await sql`INSERT INTO platform.inbox (handler, event_id, status, attempts) VALUES ('test.dead', ${withDead}::uuid, 'dead', 5)`.execute(t.db)
    await sql`INSERT INTO platform.inbox (handler, event_id, status, attempts, processed_at) VALUES ('test.done', ${withDead}::uuid, 'processed', 1, now() - interval '31 days')`.execute(t.db)
    await t.scheduler.run('platform.housekeeping')
    const left = (await t.db.selectFrom('platform.outbox').select('event_id').where('event_id', 'in', [withDead, withoutDead]).execute()).map((r) => r.event_id)
    expect(left).toEqual([withDead])
    const inbox = await t.db.selectFrom('platform.inbox').select(['handler', 'status']).where('event_id', '=', withDead).execute()
    // Záznam processed jiného odběratele úklid smaže i u držené události. Replay proto doručuje jen zvoleným odběratelům.
    expect(inbox).toEqual([{ handler: 'test.dead', status: 'dead' }])
  })

  it('stop přeruší signal úlohy s vlastními transakcemi, počká na ni a další běh nespustí (ADR-143)', async () => {
    let started!: () => void
    const running = new Promise<void>((r) => (started = r))
    let aborted = false
    const job = {
      module: 'platform',
      name: 'platform.test_long',
      intervalSeconds: 3600,
      transactions: 'own' as const,
      leaseSeconds: 60,
      async run({ signal }: { signal: AbortSignal }) {
        started()
        await new Promise<void>((r) => signal.addEventListener('abort', () => r(), { once: true }))
        aborted = signal.aborted
        return 1
      },
    }
    const scheduler = new Scheduler(t.db, [job], t.events, t.policies, t.features)
    const run = scheduler.run('platform.test_long')
    await running
    await scheduler.stop()
    expect(await run).toBe(1)
    expect(aborted).toBe(true)
    expect(await scheduler.run('platform.test_long')).toBeNull()
    expect(await t.db.selectFrom('platform.job_leases').selectAll().where('name', '=', 'platform.test_long').execute()).toEqual([])
  })
})
