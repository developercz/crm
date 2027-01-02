import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import { retentionLines, runRetention, type ModuleRetentionTarget } from '../src/platform/retention.js'
import { retentionTargetsOf, type JobContext, type OwnTransactionContext } from '../src/platform/scheduler.js'
import { createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL

// Uchování technických front CRM (ADR-326, ADR-327): úklid maže jen položky v konečném stavu po lhůtě, po dávkách,
// dead letter nikdy a s rozpočtem času.
describe.skipIf(!DATABASE_URL)('uchování technických front CRM (ADR-326)', () => {
  let t: TestApp

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
  })
  afterAll(async () => {
    await t?.close()
  })

  const event = async (publishedDaysAgo: number | null) => {
    const id = randomUUID()
    await sql`INSERT INTO platform.outbox (event_id, type, version, producer, aggregate_type, aggregate_id, aggregate_version, occurred_at, correlation_id, actor, data, published_at)
      VALUES (${id}::uuid, 'test.retention', 1, 'test', 'test', ${randomUUID()}::uuid, 1, now(), 'test', '{"type":"system","id":null}', '{}',
        ${publishedDaysAgo === null ? null : sql`now() - make_interval(days => ${publishedDaysAgo})`})`.execute(t.db)
    return id
  }
  const inbox = async (eventId: string, handler: string, status: string, daysAgo: number) => {
    const at = sql`now() - make_interval(days => ${daysAgo})`
    await sql`INSERT INTO platform.inbox (handler, event_id, status, attempts, processed_at, closed_at, close_cause)
      VALUES (${handler}, ${eventId}::uuid, ${status}, 1, ${status === 'processed' ? at : null}, ${status === 'closed' ? at : null}, ${status === 'closed' ? 'orphaned' : null})`.execute(t.db)
  }
  const outboxLeft = async (ids: string[]) => (await t.db.selectFrom('platform.outbox').select('event_id').where('event_id', 'in', ids).execute()).map((r) => r.event_id).sort()
  const inboxLeft = async (ids: string[]) =>
    (await t.db.selectFrom('platform.inbox').select(['handler', 'status']).where('event_id', 'in', ids).orderBy('handler').execute()).map((r) => `${r.handler}:${r.status}`)

  it('smaže jen doručené události a zpracované nebo uzavřené položky inboxu po 30 dnech, dead letter a rozpracované nechá', async () => {
    const [old, fresh, unpublished, withDead] = [await event(31), await event(29), await event(null), await event(40)]
    await inbox(old, 'test.done', 'processed', 31)
    await inbox(fresh, 'test.done', 'processed', 29)
    await inbox(withDead, 'test.dead', 'dead', 40)
    await inbox(withDead, 'test.failed', 'failed', 40)
    await inbox(withDead, 'test.closed', 'closed', 31)
    await inbox(fresh, 'test.closed', 'closed', 29)
    await t.scheduler.run('platform.housekeeping')
    expect(await outboxLeft([old, fresh, unpublished, withDead])).toEqual([fresh, unpublished, withDead].sort())
    expect(await inboxLeft([old, withDead])).toEqual(['test.dead:dead', 'test.failed:failed'])
    expect(await inboxLeft([fresh])).toEqual(['test.closed:closed', 'test.done:processed'])
  })

  it('klíč idempotence přežije lhůtu opakování 24 hodin a po ní se smaže', async () => {
    const user = randomUUID()
    await sql`INSERT INTO platform.idempotency_keys (user_id, operation_id, key, request_hash, created_at) VALUES
      (${user}::uuid, 'x', 'stary', 'h', now() - interval '25 hours'), (${user}::uuid, 'x', 'mlady', 'h', now() - interval '23 hours')`.execute(t.db)
    await t.scheduler.run('platform.housekeeping')
    const keys = await t.db.selectFrom('platform.idempotency_keys').select('key').where('user_id', '=', user).execute()
    expect(keys.map((k) => k.key)).toEqual(['mlady'])
  })

  // Kontext úlohy s vlastními transakcemi bez lease, úklid běží jako v plánovači.
  const context = (): OwnTransactionContext => ({
    db: t.db,
    policies: t.policies,
    features: t.features,
    correlationId: 'test',
    signal: new AbortController().signal,
    transaction: (fn) => t.db.transaction().execute((tx) => fn({ tx } as JobContext)),
  })
  const outboxTarget = (): ModuleRetentionTarget[] => retentionTargetsOf(t.modules).filter((r) => r.table === 'platform.outbox')

  it('maže po dávkách v samostatných transakcích a počty hlásí po tabulce', async () => {
    const ids = await Promise.all(Array.from({ length: 7 }, () => event(35)))
    const batches: number[] = []
    const deleted = await runRetention(context(), outboxTarget(), { batch: 3, onDeleted: (table, n) => batches.push(n) })
    expect(deleted).toBeGreaterThanOrEqual(7)
    expect(batches.slice(0, 2)).toEqual([3, 3])
    expect(await outboxLeft(ids)).toEqual([])
  })

  it('rozpočet času zastaví úklid po dávce a zbytek smaže další běh', async () => {
    const ids = await Promise.all(Array.from({ length: 5 }, () => event(35)))
    // Každé čtení hodin posune čas o sekundu: po první dávce rozpočet vyprší.
    let clock = Date.now()
    const now = () => (clock += 1000)
    const first = await runRetention(context(), outboxTarget(), { batch: 2, budgetMs: 2500, now })
    expect(first).toBe(2)
    expect((await outboxLeft(ids)).length).toBe(3)
    await runRetention(context(), outboxTarget(), { batch: 2 })
    expect(await outboxLeft(ids)).toEqual([])
  })

  it('zamčený řádek přeskočí a nečeká na něj', async () => {
    const [locked, free] = [await event(35), await event(35)]
    await t.db.transaction().execute(async (tx) => {
      await sql`SELECT 1 FROM platform.outbox WHERE event_id = ${locked}::uuid FOR UPDATE`.execute(tx)
      await runRetention(context(), outboxTarget(), { batch: 10 })
    })
    expect(await outboxLeft([locked, free])).toEqual([locked])
    await runRetention(context(), outboxTarget(), { batch: 10 })
    expect(await outboxLeft([locked])).toEqual([])
  })

  it('metriky ukazují stáří nejstarší smazatelné položky, lhůtu a počet smazaných bez dat položek', async () => {
    await sql`DELETE FROM platform.inbox WHERE handler LIKE 'test.%'`.execute(t.db)
    await sql`DELETE FROM platform.outbox WHERE type = 'test.retention'`.execute(t.db)
    const stale = await event(45)
    await inbox(stale, 'test.dead', 'dead', 45)
    const kept = await event(10)
    const lines = await retentionLines(t.db, t.policies, retentionTargetsOf(t.modules))
    const age = Number(lines.find((l) => l.startsWith('crm_retention_oldest_age_seconds{table="platform.outbox"}'))!.split(' ')[1])
    // Událost s položkou dead se do stáří nepočítá, jinak by alert hlásil dead letter podruhé.
    expect(age).toBeLessThan(11 * 86_400)
    expect(age).toBeGreaterThanOrEqual(10 * 86_400 - 60)
    expect(lines).toContain('crm_retention_period_seconds{table="platform.outbox"} 2592000')
    expect(lines).toContain('crm_retention_period_seconds{table="webhooks.deliveries"} 2592000')
    expect(lines.some((l) => l.startsWith('crm_retention_oldest_age_seconds{table="inbound.events"}'))).toBe(true)
    await sql`UPDATE platform.outbox SET published_at = now() - interval '40 days' WHERE event_id = ${kept}::uuid`.execute(t.db)
    await t.scheduler.run('platform.housekeeping')
    expect(t.metrics.render()).toMatch(/crm_retention_deleted_total\{table="platform.outbox"\} \d+/)
    for (const l of lines) expect(l).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/)
  })
})
