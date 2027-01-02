import { sql, type RawBuilder } from 'kysely'
import type { Db, Tx } from './db.js'
import type { PolicyReader } from './policies.js'
import type { OwnTransactionContext, OwnTransactionJob } from './scheduler.js'
import { QUOTA_DAILY_RETENTION_DAYS } from './quota-daily.js'

// Uchování technických front a úložišť (ADR-326, ADR-327). Úklid maže jen položky v konečném stavu po lhůtě, po dávkách
// s limitem v krátkých transakcích. Dávku vybírá materializovaná CTE s LIMIT a FOR UPDATE SKIP LOCKED a mazání jde přes
// DELETE ... USING, takže se výběr vyhodnotí právě jednou a řádek, se kterým pracuje relay nebo doručení, se přeskočí
// (ADR-136). Položka dead letter se nemaže nikdy, zmizí jen přehráním nebo uzavřením podle ADR-135 a ADR-158.
// Běh má rozpočet času, zbytek smaže další běh. Stáří nejstarší smazatelné položky a lhůta jsou metriky pro alert.

export const RETENTION_BATCH = 1000
export const RETENTION_BUDGET_MS = 60_000
// Lease úlohy pokryje rozpočet s rezervou na poslední dávku.
export const RETENTION_LEASE_SECONDS = 300

export type RetentionTarget = {
  // Úložiště ve tvaru schéma.tabulka, je štítkem metrik. Nese jen název tabulky, nikdy data.
  table: string
  // Lhůta uchování v sekundách. Čte se při každém běhu a sběru, u politiky aktuální hodnota.
  periodSeconds(policies: PolicyReader): Promise<number>
  // Okamžik, od kterého běží lhůta nejstarší položky, kterou úklid smí smazat. null, když taková položka není.
  oldest(db: Db): Promise<Date | null>
  // Smaže nejvýš limit položek s lhůtou před cutoff jedním příkazem a vrátí jejich počet.
  deleteBatch(tx: Tx, cutoff: Date, limit: number): Promise<number>
}

export type ModuleRetentionTarget = RetentionTarget & { module: string }

const fixed = (seconds: number) => async () => seconds
const DAY = 86_400

// Smazání dávky materializovanou CTE. pick vybere klíče řádků s LIMIT a FOR UPDATE SKIP LOCKED, join je podmínka
// spojení se smazanou tabulkou přes alias picked.
export async function deletePicked(tx: Tx, table: string, pick: RawBuilder<unknown>, join: RawBuilder<unknown>): Promise<number> {
  const r = await sql`WITH picked AS MATERIALIZED (${pick}) DELETE FROM ${sql.table(table)} AS t USING picked WHERE ${join}`.execute(tx)
  return Number(r.numAffectedRows ?? 0n)
}

const oldestOf = async (db: Db, query: RawBuilder<{ at: Date | null }>) => (await query.execute(db)).rows[0]?.at ?? null

// Úložiště platformy. Lhůty 30 dní pro outbox a inbox jsou z ADR-61, 24 hodin pro klíče idempotence z kontraktu (ADR-142)
// a 400 dní pro denní čítače kvót z ADR-163.
export const platformRetention: ModuleRetentionTarget[] = [
  {
    module: 'platform',
    table: 'platform.outbox',
    periodSeconds: fixed(30 * DAY),
    // Událost s položkou dead zůstává, aby ji šlo přehrát (ADR-135). Nedoručená událost nemá published_at.
    oldest: (db) =>
      oldestOf(db, sql<{ at: Date | null }>`SELECT o.published_at AS at FROM platform.outbox o WHERE o.published_at IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM platform.inbox i WHERE i.event_id = o.event_id AND i.status = 'dead') ORDER BY o.published_at LIMIT 1`),
    deleteBatch: (tx, cutoff, limit) =>
      deletePicked(
        tx,
        'platform.outbox',
        sql`SELECT o.event_id FROM platform.outbox o WHERE o.published_at < ${cutoff}
          AND NOT EXISTS (SELECT 1 FROM platform.inbox i WHERE i.event_id = o.event_id AND i.status = 'dead')
          ORDER BY o.published_at LIMIT ${limit} FOR UPDATE OF o SKIP LOCKED`,
        sql`t.event_id = picked.event_id`,
      ),
  },
  {
    module: 'platform',
    table: 'platform.inbox',
    periodSeconds: fixed(30 * DAY),
    // Konečné jsou processed a uzavřená položka dead letter closed (ADR-158, ADR-327). Stavy failed a dead zůstávají.
    oldest: (db) =>
      oldestOf(
        db,
        sql<{ at: Date | null }>`SELECT min(at) AS at FROM (
          (SELECT processed_at AS at FROM platform.inbox WHERE status = 'processed' ORDER BY processed_at LIMIT 1)
          UNION ALL (SELECT closed_at AS at FROM platform.inbox WHERE status = 'closed' ORDER BY closed_at LIMIT 1)) x`,
      ),
    async deleteBatch(tx, cutoff, limit) {
      const processed = await deletePicked(
        tx,
        'platform.inbox',
        sql`SELECT handler, event_id FROM platform.inbox WHERE status = 'processed' AND processed_at < ${cutoff} ORDER BY processed_at LIMIT ${limit} FOR UPDATE SKIP LOCKED`,
        sql`t.handler = picked.handler AND t.event_id = picked.event_id`,
      )
      if (processed >= limit) return processed
      return (
        processed +
        (await deletePicked(
          tx,
          'platform.inbox',
          sql`SELECT handler, event_id FROM platform.inbox WHERE status = 'closed' AND closed_at < ${cutoff} ORDER BY closed_at LIMIT ${limit - processed} FOR UPDATE SKIP LOCKED`,
          sql`t.handler = picked.handler AND t.event_id = picked.event_id`,
        ))
      )
    },
  },
  {
    module: 'platform',
    table: 'platform.idempotency_keys',
    periodSeconds: fixed(DAY),
    oldest: (db) => oldestOf(db, sql<{ at: Date | null }>`SELECT created_at AS at FROM platform.idempotency_keys ORDER BY created_at LIMIT 1`),
    deleteBatch: (tx, cutoff, limit) =>
      deletePicked(
        tx,
        'platform.idempotency_keys',
        sql`SELECT user_id, operation_id, key FROM platform.idempotency_keys WHERE created_at < ${cutoff} ORDER BY created_at LIMIT ${limit} FOR UPDATE SKIP LOCKED`,
        sql`t.user_id = picked.user_id AND t.operation_id = picked.operation_id AND t.key = picked.key`,
      ),
  },
  {
    module: 'platform',
    table: 'platform.quota_daily_usage',
    periodSeconds: fixed(QUOTA_DAILY_RETENTION_DAYS * DAY),
    // Den je kalendářní den, lhůta se počítá od jeho začátku v UTC. Odchylka pásma je zanedbatelná proti 400 dnům.
    oldest: (db) => oldestOf(db, sql<{ at: Date | null }>`SELECT day::timestamp AT TIME ZONE 'UTC' AS at FROM platform.quota_daily_usage ORDER BY day LIMIT 1`),
    deleteBatch: (tx, cutoff, limit) =>
      deletePicked(
        tx,
        'platform.quota_daily_usage',
        sql`SELECT quota_key, subject, day FROM platform.quota_daily_usage WHERE day < (${cutoff}::timestamptz AT TIME ZONE 'UTC')::date ORDER BY day LIMIT ${limit} FOR UPDATE SKIP LOCKED`,
        sql`t.quota_key = picked.quota_key AND t.subject = picked.subject AND t.day = picked.day`,
      ),
  },
]

export type RetentionOptions = {
  batch?: number
  budgetMs?: number
  now?: () => number
  // Počet smazaných položek tabulky pro metriku crm_retention_deleted_total.
  onDeleted?: (table: string, count: number) => void
}

// Úklid všech úložišť v jednom běhu. Každá dávka je samostatná krátká transakce pod lease úlohy, mezi dávkami žádná
// transakce neběží. Úložiště vypnutého modulu se přeskočí stejně jako jeho úlohy (ADR-137). Vrací počet smazaných.
export async function runRetention(ctx: OwnTransactionContext, targets: ModuleRetentionTarget[], opts: RetentionOptions = {}): Promise<number> {
  const batch = opts.batch ?? RETENTION_BATCH
  const now = opts.now ?? Date.now
  const deadline = now() + (opts.budgetMs ?? RETENTION_BUDGET_MS)
  let total = 0
  for (const target of targets) {
    if (!(await ctx.features.moduleEnabled(target.module))) continue
    const cutoff = new Date(now() - (await target.periodSeconds(ctx.policies)) * 1000)
    while (now() < deadline && !ctx.signal.aborted) {
      const n = await ctx.transaction(({ tx }) => target.deleteBatch(tx, cutoff, batch))
      if (n) opts.onDeleted?.(target.table, n)
      total += n
      if (n < batch) break
    }
  }
  return total
}

// Úloha úklidu platformy. Jméno zůstává platform.housekeeping, úklid denních čítačů kvót a úložišť modulů běží v ní.
export function housekeepingJob(targets: ModuleRetentionTarget[], opts: RetentionOptions = {}): OwnTransactionJob & { module: string } {
  return {
    module: 'platform',
    name: 'platform.housekeeping',
    intervalSeconds: 600,
    transactions: 'own',
    leaseSeconds: RETENTION_LEASE_SECONDS,
    run: (ctx) => runRetention(ctx, targets, opts),
  }
}

// Řádky metrik úklidu čtené při sběru: stáří nejstarší smazatelné položky a lhůta podle tabulky. Alert CrmRetentionLagging
// porovná rozdíl, takže zaseknutý úklid nebo nový stav, který úklid nezná, se projeví dřív, než tabulka naroste.
export async function retentionLines(db: Db, policies: PolicyReader, targets: ModuleRetentionTarget[]): Promise<string[]> {
  const lines = [
    '# HELP crm_retention_oldest_age_seconds Stáří nejstarší položky v konečném stavu, kterou úklid smí smazat, podle tabulky',
    '# TYPE crm_retention_oldest_age_seconds gauge',
  ]
  const periods = ['# HELP crm_retention_period_seconds Lhůta uchování položek v konečném stavu podle tabulky', '# TYPE crm_retention_period_seconds gauge']
  const now = Date.now()
  for (const t of targets) {
    const oldest = await t.oldest(db)
    lines.push(`crm_retention_oldest_age_seconds{table="${t.table}"} ${oldest ? Math.max(0, Math.floor((now - oldest.getTime()) / 1000)) : 0}`)
    periods.push(`crm_retention_period_seconds{table="${t.table}"} ${await t.periodSeconds(policies)}`)
  }
  return [...lines, ...periods]
}
