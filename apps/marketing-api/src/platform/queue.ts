import { sql } from 'kysely'
import { SpanKind, trace } from '@opentelemetry/api'
import { currentTraceparent, linkFromTraceparent, markError, withSpan } from './tracing.js'
import { activeTenants, json, withTenant, type Db, type TenantTx } from './db.js'
import type { PolicyReader } from './policies.js'
import type { Metrics } from './metrics.js'
import { PermanentError, RetryableError } from './problem.js'
import type { Job, QueueHandler, QueueItem } from './modules.js'

// Inbox a outbox s lease přes SKIP LOCKED, opakováním s exponenciálním odstupem a dead letter (ADR-135, ADR-224 bod 4).
// Síť se volá mimo transakci. Položka ve stavu dead se neuklízí a přehrává ji provozní nástroj.

export async function enqueue(tx: TenantTx, type: string, payload: Record<string, unknown>, opts: { availableAt?: Date; correlationId?: string | null } = {}): Promise<string> {
  const row = await tx
    .insertInto('platform.outbox')
    .values({ tenant_id: tx.tenantId, type, payload: json(payload), available_at: opts.availableAt ?? new Date(), correlation_id: opts.correlationId ?? null, last_error_code: null, lease_until: null, done_at: null, traceparent: currentTraceparent() })
    .returning('id')
    .executeTakeFirstOrThrow()
  return row.id
}

export type InboxStoreResult = { duplicate: boolean; id: string | null }

// Uloží položku inboxu, duplicitu podle id odesílatele zahodí (ADR-25).
export async function storeInbox(tx: TenantTx, source: 'crm' | 'provider', senderEventId: string, type: string, payload: Record<string, unknown>): Promise<InboxStoreResult> {
  const row = await tx
    .insertInto('platform.inbox')
    .values({ tenant_id: tx.tenantId, source, sender_event_id: senderEventId, type, payload: json(payload), lease_until: null, last_error_code: null, processed_at: null })
    .onConflict((oc) => oc.columns(['tenant_id', 'source', 'sender_event_id']).doNothing())
    .returning('id')
    .executeTakeFirst()
  return row ? { duplicate: false, id: row.id } : { duplicate: true, id: null }
}

const LEASE_SECONDS = 120
const BATCH = 20

type Table = 'platform.outbox' | 'platform.inbox'

export type ClaimedItem = { id: string; type: string; payload: Record<string, unknown>; attempts: number; source: string | null; traceparent: string | null }

// Zabere dávku nejvýš limit položek a nastaví jim lease (ADR-135). Výběr s LIMIT a FOR UPDATE SKIP LOCKED je
// materializovaná CTE, takže se vyhodnotí právě jednou. Podmínka IN nebo FROM s poddotazem to nezaručí: plánovač může
// poddotaz dát na vnitřní stranu vnořené smyčky a vyhodnotit ho znovu pro každý řádek. Opakované vyhodnocení přeskočí
// řádky, které tentýž příkaz už změnil, a zamkne další, takže dávka překročí limit a zůstanou zamčené i nevrácené řádky.
export async function claimBatch(tx: TenantTx, table: Table, limit: number, leaseSeconds = LEASE_SECONDS): Promise<ClaimedItem[]> {
  const r = await sql<ClaimedItem>`
    WITH picked AS MATERIALIZED (
      SELECT tenant_id, id FROM ${sql.table(table)}
       WHERE status = 'pending' AND available_at <= now() AND (lease_until IS NULL OR lease_until < now())
       ORDER BY available_at LIMIT ${limit} FOR UPDATE SKIP LOCKED)
    UPDATE ${sql.table(table)} q SET lease_until = now() + make_interval(secs => ${leaseSeconds}), attempts = q.attempts + 1
      FROM picked WHERE q.tenant_id = picked.tenant_id AND q.id = picked.id
    RETURNING q.id, q.type, q.payload, q.attempts, ${table === 'platform.inbox' ? sql`q.source, NULL::text AS traceparent` : sql`NULL::text AS source, q.traceparent`}`.execute(tx)
  return r.rows
}

export class QueueWorker {
  private timer: NodeJS.Timeout | null = null
  private running: Promise<unknown> | null = null

  constructor(
    private readonly db: Db,
    private readonly policies: PolicyReader,
    private readonly outbox: Map<string, QueueHandler>,
    private readonly inbox: Map<string, QueueHandler>,
    private readonly metrics: Metrics | null,
    private readonly log: (message: string, fields: Record<string, unknown>) => void = () => {},
  ) {}

  // Jeden průchod přes všechny tenanty. Vrací počet zpracovaných položek.
  async runOnce(): Promise<number> {
    let n = 0
    for (const tenantId of await activeTenants(this.db)) {
      n += await this.drain(tenantId, 'platform.inbox')
      n += await this.drain(tenantId, 'platform.outbox')
    }
    return n
  }

  private async drain(tenantId: string, table: Table): Promise<number> {
    const claimed = await withTenant(this.db, tenantId, (tx) => claimBatch(tx, table, BATCH))
    for (const row of claimed) await this.process(tenantId, table, row)
    return claimed.length
  }

  // Zpracování položky je samostatná stopa s odkazem na stopu, která položku zařadila (ADR-323). Položka inboxu
  // přichází zvenku a odkaz nemá.
  private process(tenantId: string, table: Table, row: ClaimedItem): Promise<void> {
    const queue = table === 'platform.inbox' ? 'inbox' : 'outbox'
    return withSpan(
      `process ${row.type}`,
      { kind: SpanKind.CONSUMER, root: true, links: linkFromTraceparent(row.traceparent), attributes: { 'messaging.system': 'postgresql', 'messaging.operation.type': 'process', 'messaging.operation.name': 'process', 'messaging.destination.name': `${queue}.${row.type}`, 'messaging.message.id': row.id } },
      () => this.handle(tenantId, table, row),
    )
  }

  private async handle(tenantId: string, table: Table, row: ClaimedItem): Promise<void> {
    const item: QueueItem = { tenantId, id: row.id, type: row.type, payload: row.payload, attempts: row.attempts }
    const handler = table === 'platform.inbox' ? this.inbox.get(row.source ?? '') : this.outbox.get(row.type)
    const queue = table === 'platform.inbox' ? 'inbox' : 'outbox'
    try {
      if (!handler) throw new PermanentError('no_handler')
      const outcome = await handler(item)
      await this.finish(tenantId, table, row.id, outcome === 'ignored' && table === 'platform.inbox' ? 'ignored' : 'done', null, null)
      this.metrics?.queueProcessed.inc({ queue, type: row.type, outcome })
    } catch (e) {
      // Odložení bránou odchozích volání není pokus: cizí systém volání nedostal (ADR-324).
      if (e instanceof RetryableError && e.deferred) {
        await this.finish(tenantId, table, row.id, 'pending', e.code, new Date(Date.now() + Math.max(1, e.retryAfterSeconds ?? 5) * 1000), true)
        this.metrics?.queueProcessed.inc({ queue, type: row.type, outcome: 'deferred' })
        return
      }
      const span = trace.getActiveSpan()
      if (span) markError(span, e)
      const permanent = e instanceof PermanentError
      const code = e instanceof RetryableError || e instanceof PermanentError ? e.code : 'internal'
      if (!(e instanceof RetryableError) && !permanent) this.log('chyba zpracování fronty', { err: e, queue, type: row.type })
      const max = await withTenant(this.db, tenantId, (tx) => this.policies.get<number>(tx, 'outbox_max_attempts'))
      if (permanent || row.attempts >= max) {
        await this.finish(tenantId, table, row.id, 'dead', code, null)
        this.metrics?.queueProcessed.inc({ queue, type: row.type, outcome: 'dead' })
      } else {
        const delay = await this.backoff(tenantId, row.attempts, e instanceof RetryableError ? e.retryAfterSeconds : null)
        await this.finish(tenantId, table, row.id, 'pending', code, new Date(Date.now() + delay * 1000))
        this.metrics?.queueProcessed.inc({ queue, type: row.type, outcome: 'retry' })
      }
    }
  }

  // Odstup base * 2^(pokus - 1) s horní mezí a náhodnou složkou do poloviny, nejméně podle Retry-After.
  private async backoff(tenantId: string, attempt: number, retryAfter: number | null): Promise<number> {
    const [base, max] = await withTenant(this.db, tenantId, async (tx) => [await this.policies.get<number>(tx, 'outbox_retry_base_seconds'), await this.policies.get<number>(tx, 'outbox_retry_max_seconds')])
    const exp = Math.min(max, base * 2 ** Math.max(0, attempt - 1))
    return Math.max(retryAfter ?? 0, Math.round(exp / 2 + (Math.random() * exp) / 2))
  }

  private async finish(tenantId: string, table: Table, id: string, status: string, code: string | null, availableAt: Date | null, uncountAttempt = false) {
    await withTenant(this.db, tenantId, async (tx) => {
      const done = status === 'done' || status === 'ignored'
      const time = table === 'platform.inbox' ? sql`processed_at` : sql`done_at`
      await sql`UPDATE ${sql.table(table)} SET status = ${status}, lease_until = NULL, last_error_code = ${code},
        available_at = coalesce(${availableAt}, available_at), ${time} = ${done ? sql`now()` : sql`NULL`}${uncountAttempt ? sql`, attempts = greatest(0, attempts - 1)` : sql``} WHERE id = ${id}`.execute(tx)
    })
  }

  start(intervalMs = 1000) {
    const tick = async () => {
      this.running = (this.metrics ? this.metrics.loop('queue', () => this.runOnce()) : this.runOnce()).catch((e) => this.log('chyba průchodu fronty', { err: e }))
      await this.running
      if (this.timer) this.timer = setTimeout(tick, intervalMs)
    }
    this.timer = setTimeout(tick, intervalMs)
  }

  async stop() {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    await this.running
  }
}

// Plánovač úloh po tenantech s lease, takže úlohu tenanta spouští jen jeden pod.
export class Scheduler {
  private timer: NodeJS.Timeout | null = null
  private running: Promise<unknown> | null = null

  constructor(
    private readonly db: Db,
    private readonly jobs: Job[],
    private readonly metrics: Metrics | null,
    private readonly log: (message: string, fields: Record<string, unknown>) => void = () => {},
  ) {}

  async runDue(now = new Date()): Promise<string[]> {
    const ran: string[] = []
    for (const tenantId of await activeTenants(this.db)) {
      for (const job of this.jobs) {
        const claimed = await withTenant(this.db, tenantId, async (tx) => {
          await tx.insertInto('platform.job_runs').values({ tenant_id: tenantId, job: job.name, next_run_at: now, last_started_at: null, last_finished_at: null, last_error_code: null, lease_until: null }).onConflict((oc) => oc.columns(['tenant_id', 'job']).doNothing()).execute()
          const r = await sql<{ job: string }>`UPDATE platform.job_runs SET lease_until = ${now}::timestamptz + interval '15 minutes', last_started_at = ${now}
            WHERE job = ${job.name} AND next_run_at <= ${now} AND (lease_until IS NULL OR lease_until < ${now}) RETURNING job`.execute(tx)
          return r.rows.length > 0
        })
        if (!claimed) continue
        let code: string | null = null
        try {
          await withSpan(`job ${job.name}`, { root: true, attributes: { 'marketing.job.name': job.name } }, () => job.run(tenantId))
          this.metrics?.jobRuns.inc({ job: job.name, outcome: 'success' })
        } catch (e) {
          code = e instanceof RetryableError || e instanceof PermanentError ? e.code : 'internal'
          this.metrics?.jobRuns.inc({ job: job.name, outcome: 'error' })
          this.log('chyba úlohy', { err: e, job: job.name })
        }
        await withTenant(this.db, tenantId, async (tx) => {
          const interval = await job.intervalSeconds(tx)
          // Po chybě se úloha zkusí dřív, nejpozději za 5 minut, aby výpadek CRM nečekal na denní interval.
          const next = code ? Math.min(interval, 300) : interval
          await sql`UPDATE platform.job_runs SET lease_until = NULL, last_finished_at = now(), last_error_code = ${code},
            next_run_at = now() + make_interval(secs => ${next}) WHERE job = ${job.name}`.execute(tx)
        })
        ran.push(job.name)
      }
    }
    return ran
  }

  start(intervalMs = 15_000) {
    const tick = async () => {
      this.running = (this.metrics ? this.metrics.loop('scheduler', () => this.runDue()) : this.runDue()).catch((e) => this.log('chyba plánovače', { err: e }))
      await this.running
      if (this.timer) this.timer = setTimeout(tick, intervalMs)
    }
    this.timer = setTimeout(tick, 1000)
  }

  async stop() {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    await this.running
  }
}
