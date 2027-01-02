import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { runRetention } from '../src/platform/retention.js'
import { storeInbox } from '../src/platform/queue.js'
import { createTestEnv, OTHER_TENANT, TENANT, type TestEnv } from './helpers.js'

// Uchování technických front Marketingu (ADR-326, ADR-328): úklid maže jen položky v konečném stavu po lhůtě z politiky
// tenanta, po dávkách, dead letter a rozpracované zprávy nikdy, nerozbije deduplikaci ani přehled kampaně.
describe('uchování technických front Marketingu (ADR-328)', () => {
  let env: TestEnv
  beforeAll(async () => {
    env = await createTestEnv()
  })
  afterAll(() => env.dispose())
  beforeEach(async () => {
    for (const t of ['platform.outbox', 'platform.inbox', 'delivery.outgoing', 'delivery.outgoing_summaries', 'delivery.events', 'delivery.soft_bounces', 'delivery.doi_daily', 'settings.policies']) await env.admin.query(`DELETE FROM ${t}`)
  })

  const ago = (days: number) => new Date(Date.now() - days * 86_400_000)
  const run = (tenant = TENANT, opts: { batch?: number; budgetMs?: number; now?: () => number } = {}) => runRetention({ db: env.db, targets: env.registry.retention, metrics: env.metrics, ...opts }, tenant)

  const outbox = async (status: string, doneDaysAgo: number | null, tenant = TENANT) => {
    const r = await env.admin.query<{ id: string }>(
      `INSERT INTO platform.outbox (tenant_id, type, payload, status, done_at, created_at) VALUES ($1, 'test.item', '{}', $2, $3, $4) RETURNING id`,
      [tenant, status, doneDaysAgo === null ? null : ago(doneDaysAgo), ago(doneDaysAgo ?? 50)],
    )
    return r.rows[0]!.id
  }
  const inbox = async (status: string, processedDaysAgo: number | null, sender: string = randomUUID()) => {
    const r = await env.admin.query<{ id: string }>(
      `INSERT INTO platform.inbox (tenant_id, source, sender_event_id, type, payload, status, processed_at) VALUES ($1, 'crm', $2, 'test.item', '{}', $3, $4) RETURNING id`,
      [TENANT, sender, status, processedDaysAgo === null ? null : ago(processedDaysAgo)],
    )
    return r.rows[0]!.id
  }
  const message = async (status: string, opts: { days: number; sentDays?: number | null; refId?: string; outcome?: string | null; dedupeKey?: string }) => {
    const id = randomUUID()
    await env.admin.query(
      `INSERT INTO delivery.outgoing (tenant_id, id, dedupe_key, stream, kind, subscriber_id, ref_id, status, outcome, available_at, created_at, sending_at, sent_at, lease_until)
       VALUES ($1, $2, $3, 'bulk', 'campaigns.message', $4, $5, $6, $7, $8, $8, $9, $9, $10)`,
      [TENANT, id, opts.dedupeKey ?? `test:${id}`, randomUUID(), opts.refId ?? null, status, opts.outcome ?? null, ago(opts.days), opts.sentDays == null ? null : ago(opts.sentDays), status === 'sending' || status === 'uncertain' ? ago(opts.days) : null],
    )
    return id
  }
  const ids = async (table: string) => (await env.admin.query<{ id: string }>(`SELECT id FROM ${table}`)).rows.map((r) => r.id).sort()

  it('outbox a inbox: smaže jen hotové a vědomě nezpracované položky po 30 dnech, čekající a dead letter nechá', async () => {
    const keep = [await outbox('done', 29), await outbox('pending', null), await outbox('dead', null)]
    await outbox('done', 31)
    const keepIn = [await inbox('done', 29), await inbox('pending', null), await inbox('dead', null)]
    await inbox('done', 31)
    await inbox('ignored', 40)
    await run()
    expect(await ids('platform.outbox')).toEqual(keep.sort())
    expect(await ids('platform.inbox')).toEqual(keepIn.sort())
  })

  it('inbox v lhůtě dál zahodí opakované doručení téže události', async () => {
    await inbox('done', 20, 'crm-evt-1')
    await run()
    const again = await env.tx((tx) => storeInbox(tx, 'crm', 'crm-evt-1', 'test.item', {}))
    expect(again.duplicate).toBe(true)
  })

  it('lhůta se čte z politiky tenanta queue_retention_days', async () => {
    await env.admin.query(`INSERT INTO settings.policies (tenant_id, key, value) VALUES ($1, 'queue_retention_days', '60')`, [TENANT])
    const kept = await outbox('done', 45)
    await outbox('done', 61)
    await run()
    expect(await ids('platform.outbox')).toEqual([kept])
  })

  it('úklid tenanta nesmaže položky jiného tenanta', async () => {
    const other = await outbox('done', 40, OTHER_TENANT)
    await outbox('done', 40)
    await run(TENANT)
    expect(await ids('platform.outbox')).toEqual([other])
  })

  it('brána odesílání: smaže zprávy v konečném stavu po delivery_retention_days od poslední změny, rozpracované nechá', async () => {
    const keep = [
      await message('queued', { days: 200 }),
      await message('sending', { days: 200 }),
      await message('uncertain', { days: 200 }),
      await message('sent', { days: 89, sentDays: 89 }),
      // Dlouho odkládaná zpráva odeslaná nedávno: lhůta běží od odeslání, stropy na odběratele ji potřebují (ADR-309).
      await message('sent', { days: 200, sentDays: 5 }),
    ]
    await message('sent', { days: 95, sentDays: 91 })
    await message('skipped', { days: 91 })
    await message('failed', { days: 100 })
    await run()
    expect(await ids('delivery.outgoing')).toEqual(keep.sort())
  })

  it('deduplikace platí pro zprávy v lhůtě i po úklidu starších zpráv', async () => {
    await message('sent', { days: 10, sentDays: 10, dedupeKey: 'campaigns.message:prijemce-1' })
    await message('sent', { days: 120, sentDays: 120, dedupeKey: 'campaigns.message:prijemce-2' })
    await run()
    const again = await env.tx((tx) => env.registry.ports.delivery.submit(tx, { dedupeKey: 'campaigns.message:prijemce-1', stream: 'bulk', kind: 'campaigns.message' }))
    expect(again.created).toBe(false)
  })

  it('přehled kampaně vrací stejné výsledky před úklidem i po něm a souhrn nenese identifikátory zpráv ani odběratelů', async () => {
    const campaign = randomUUID()
    for (const [outcome, days] of [['delivered', 100], ['delivered', 100], ['bounced', 100], ['complained', 10], ['delivered', 10]] as const) await message('sent', { days, sentDays: days, refId: campaign, outcome })
    await message('skipped', { days: 100, refId: campaign })
    const before = await env.tx((tx) => env.registry.ports.delivery.outcomes(tx, 'campaigns.message', campaign))
    expect(before).toEqual({ delivered: 3, bounced: 1, complained: 1, rejected: 0 })
    await run()
    expect((await ids('delivery.outgoing')).length).toBe(2)
    expect(await env.tx((tx) => env.registry.ports.delivery.outcomes(tx, 'campaigns.message', campaign))).toEqual(before)
    const columns = (await env.admin.query<{ column_name: string }>(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'delivery' AND table_name = 'outgoing_summaries' ORDER BY column_name`)).rows.map((r) => r.column_name)
    expect(columns).toEqual(['count', 'kind', 'outcome', 'ref_id', 'tenant_id', 'updated_at'])
    // Další úklid souhrn nezdvojí.
    await run()
    expect(await env.tx((tx) => env.registry.ports.delivery.outcomes(tx, 'campaigns.message', campaign))).toEqual(before)
  })

  it('události poskytovatele, dočasné odrazy a denní čítače potvrzení se mažou podle svých lhůt', async () => {
    const hash = Buffer.alloc(32, 7)
    await env.admin.query(`INSERT INTO delivery.events (tenant_id, provider_event_id, type, occurred_at) VALUES ($1, 'stara', 'delivered', $2), ($1, 'nova', 'delivered', $3)`, [TENANT, ago(91), ago(80)])
    await env.admin.query(`INSERT INTO delivery.soft_bounces (tenant_id, email_hash, occurred_at, provider_event_id) VALUES ($1, $2, $3, 'sb-stary'), ($1, $2, $4, 'sb-novy')`, [TENANT, hash, ago(31), ago(29)])
    await env.admin.query(`INSERT INTO delivery.doi_daily (tenant_id, email_hash, day, count) VALUES ($1, $2, current_date - 5, 1), ($1, $2, current_date, 1)`, [TENANT, hash])
    await run()
    expect((await env.admin.query(`SELECT provider_event_id FROM delivery.events`)).rows).toEqual([{ provider_event_id: 'nova' }])
    expect((await env.admin.query(`SELECT provider_event_id FROM delivery.soft_bounces`)).rows).toEqual([{ provider_event_id: 'sb-novy' }])
    expect((await env.admin.query(`SELECT (day = current_date) AS today FROM delivery.doi_daily`)).rows).toEqual([{ today: true }])
  })

  it('maže po dávkách, rozpočet času zastaví běh a zbytek smaže další běh', async () => {
    for (let i = 0; i < 5; i++) await outbox('done', 40)
    const before = await env.metrics.render()
    const counted = (text: string) => Number(/marketing_retention_deleted_total\{kind="platform.outbox"\} (\d+)/.exec(text)?.[1] ?? 0)
    // Každé čtení hodin posune čas o sekundu, rozpočet vystačí na jednu dávku.
    let clock = Date.now()
    const deleted = await run(TENANT, { batch: 2, budgetMs: 2500, now: () => (clock += 1000) })
    expect(deleted).toBe(2)
    expect((await ids('platform.outbox')).length).toBe(3)
    expect(await run(TENANT, { batch: 2 })).toBe(3)
    expect(await ids('platform.outbox')).toEqual([])
    expect(counted(await env.metrics.render()) - counted(before)).toBe(5)
  })

  it('ukazatel zpoždění úklidu hlásí položky po lhůtě bez tenanta a po úklidu nulu', async () => {
    await outbox('done', 35)
    const overdue = (text: string) => Number(/marketing_retention_overdue_seconds\{kind="platform.outbox"\} (\d+)/.exec(text)?.[1])
    const text = await env.metrics.render()
    expect(overdue(text)).toBeGreaterThan(4 * 86_400)
    expect(text).not.toMatch(/marketing_retention_overdue_seconds\{[^}]*tenant/)
    await run()
    expect(overdue(await env.metrics.render())).toBe(0)
  })

  it('úloha platform.retention je v plánovači workeru', () => {
    expect(env.registry.jobs.map((j) => j.name)).toContain('platform.retention')
  })
})
