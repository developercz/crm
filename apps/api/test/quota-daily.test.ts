import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import { recordSourceActivity } from '../src/modules/activities/index.js'
import { DailyQuota, dayAndSecondsToMidnight } from '../src/platform/quota-daily.js'
import { platformRetention } from '../src/platform/retention.js'
import { createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const SALES = randomUUID()

describe('den a půlnoc v pásmu firmy (ADR-69, ADR-163)', () => {
  it('počítá sekundy do půlnoci v pásmu, i v den přechodu na letní a zimní čas', () => {
    expect(dayAndSecondsToMidnight('Europe/Prague', new Date('2026-12-21T22:00:00Z'))).toEqual({ day: '2026-12-21', seconds: 3600 })
    expect(dayAndSecondsToMidnight('Europe/Prague', new Date('2026-12-21T23:30:00Z'))).toEqual({ day: '2026-12-22', seconds: 84600 })
    expect(dayAndSecondsToMidnight('America/New_York', new Date('2026-12-21T22:00:00Z'))).toEqual({ day: '2026-12-21', seconds: 7 * 3600 })
    // 29. 3. 2026 má v Praze 23 hodin, 25. 10. 2026 25 hodin.
    expect(dayAndSecondsToMidnight('Europe/Prague', new Date('2026-03-28T23:00:00Z')).seconds).toBe(23 * 3600)
    expect(dayAndSecondsToMidnight('Europe/Prague', new Date('2026-10-24T22:00:00Z')).seconds).toBe(25 * 3600)
    expect(dayAndSecondsToMidnight('Europe/Prague', new Date('2026-12-21T22:59:59.500Z')).seconds).toBe(1)
  })
})

describe.skipIf(!DATABASE_URL)('denní strop plného těla e-mailu (ADR-27, ADR-163)', () => {
  let t: TestApp
  let sales: string
  let activityId: string

  const body = (id = activityId) => t.app.inject({ method: 'GET', url: `/v1/activities/${id}/body`, headers: { authorization: sales } })

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!, { policies: { mail_body_daily_limit_per_user: 3, company_timezone: 'Europe/Prague' } })
    sales = `Bearer ${await t.token(SALES, ['sales'], { azp: 'crm-web' })}`
    const lead = (await t.app.inject({ method: 'POST', url: '/v1/leads', headers: { authorization: sales, 'idempotency-key': randomUUID() }, payload: { last_name: 'Strop', source: 'web', owner_id: SALES } })).json().lead
    const written = await t.db.transaction().execute((tx) =>
      recordSourceActivity(tx, { kind: 'email', occurredAt: new Date(), subject: 'x', leadId: lead.id, actorId: SALES, sourceSystem: 'mail_m365', externalId: `m-${randomUUID()}` }, { events: t.events, actor: { type: 'integration', id: null }, correlationId: 'test' }),
    )
    if (written.result !== 'created') throw new Error('aktivita nevznikla')
    activityId = written.id
    await t.db.insertInto('platform.role_permissions').values({ role: 'sales', permissions: ['crm:activities:read', 'crm:mail:body', 'crm:leads:read', 'crm:leads:write'], version: 2, changed_by: null, changed_at: new Date() }).execute()
  })
  afterAll(async () => {
    await t?.close()
  })

  it('strop politiky projde, další vrátí 429 do půlnoci, 404 se nepočítá a první překročení za den je v auditu', async () => {
    expect((await body(randomUUID())).statusCode).toBe(404)
    for (let i = 0; i < 3; i++) expect((await body()).statusCode).toBe(503)
    const limited = await body()
    expect(limited.statusCode).toBe(429)
    expect(limited.json().type).toBe('https://crm.example.cz/problems/rate-limited')
    const expected = dayAndSecondsToMidnight('Europe/Prague').seconds
    expect(Math.abs(Number(limited.headers['retry-after']) - expected)).toBeLessThanOrEqual(2)
    expect((await body()).statusCode).toBe(429)
    const exceeded = await t.db.selectFrom('platform.audit_events').select(['actor_id', 'entity_id', 'changed_fields', 'outcome', 'correlation_id']).where('action', '=', 'quota.daily_exceeded').execute()
    expect(exceeded).toEqual([{ actor_id: SALES, entity_id: 'getEmailBody', changed_fields: ['in:getEmailBody'], outcome: 'denied', correlation_id: expect.any(String) }])
    const reads = await t.db.selectFrom('platform.audit_events').select('outcome').where('action', '=', 'mail.body_read').where('entity_id', '=', activityId).execute()
    expect(reads.map((r) => r.outcome)).toEqual(['failed', 'failed', 'failed'])
    const row = await t.db.selectFrom('platform.quota_daily_usage').selectAll().where('quota_key', '=', 'in:getEmailBody').where('subject', '=', SALES).executeTakeFirstOrThrow()
    expect([row.count, row.day, row.limited_at !== null]).toEqual(['3', dayAndSecondsToMidnight('Europe/Prague').day, true])
    expect(t.metrics.render()).toContain('crm_quota_daily_limited_total{quota="in:getEmailBody"} 2')
  })

  it('rollback operace čítač nezvýší a souběžná zvýšení strop nepřekročí', async () => {
    const quota = new DailyQuota({ db: t.db, policies: t.policies })
    const subject = randomUUID()
    await expect(
      t.db.transaction().execute(async (tx) => {
        expect(await quota.consume(tx, { key: 'in:test', subject, limit: 5 })).toEqual({ allowed: true, count: 1 })
        throw new Error('operace selhala')
      }),
    ).rejects.toThrow('operace selhala')
    expect(await t.db.selectFrom('platform.quota_daily_usage').select('count').where('subject', '=', subject).executeTakeFirst()).toBeUndefined()
    const results = await Promise.all(Array.from({ length: 12 }, () => t.db.transaction().execute((tx) => quota.consume(tx, { key: 'in:test', subject, limit: 5 }))))
    expect(results.filter((r) => r.allowed).length).toBe(5)
    expect((await quota.consume(t.db as never, { key: 'in:test', subject, limit: 5, cost: 6 })).allowed).toBe(false)
  })

  it('úklid smaže dny starší než 400 dnů a přičtení spotřeby bez stropu sčítá', async () => {
    const quota = new DailyQuota({ db: t.db, policies: t.policies })
    const subject = randomUUID()
    await quota.add([{ key: 'out:hubspot', subject, count: 3 }])
    await quota.add([{ key: 'out:hubspot', subject, count: 4 }])
    expect((await quota.today('out:')).get('out:hubspot')).toBeGreaterThanOrEqual(7)
    await t.db.insertInto('platform.quota_daily_usage').values({ quota_key: 'out:hubspot', subject, day: sql<string>`current_date - 401` as never, count: '1' }).execute()
    await t.db.insertInto('platform.quota_daily_usage').values({ quota_key: 'out:hubspot', subject, day: sql<string>`current_date - 399` as never, count: '1' }).execute()
    const target = platformRetention.find((r) => r.table === 'platform.quota_daily_usage')!
    const cutoff = new Date(Date.now() - (await target.periodSeconds(t.policies)) * 1000)
    const deleted = await t.db.transaction().execute((tx) => target.deleteBatch(tx, cutoff, 1000))
    expect(deleted).toBe(1)
    expect((await t.db.selectFrom('platform.quota_daily_usage').select('day').where('subject', '=', subject).execute()).length).toBe(2)
  })
})
