import { sql, type RawBuilder } from 'kysely'
import { activeTenants, withTenant, type Db, type TenantTx } from './db.js'
import type { GaugeSpec, Metrics } from './metrics.js'
import type { Job } from './modules.js'
import type { PolicyReader } from './policies.js'

// Uchování technických front Marketingu (ADR-326, ADR-328). Úklid maže jen položky v konečném stavu po lhůtě z politiky
// tenanta, po dávkách v krátkých transakcích tenanta s RLS. Dávku vybírá materializovaná CTE s LIMIT a FOR UPDATE
// SKIP LOCKED a maže DELETE ... USING, takže se výběr vyhodnotí právě jednou a řádek, se kterým pracuje worker, se
// přeskočí (ADR-135). Položka dead letter ani čekající položka se nemaže nikdy. Běh tenanta má rozpočet času, zbytek
// smaže další běh. Metrika počtu smazaných a ukazatel zpoždění úklidu nenesou tenanta ani data položek (ADR-321).

export const RETENTION_BATCH = 1000
export const RETENTION_BUDGET_MS = 60_000
export const RETENTION_INTERVAL_SECONDS = 600

export type RetentionTarget = {
  // Úložiště ve tvaru schéma.tabulka, je hodnotou štítku kind. Nikdy data položky.
  kind: string
  // Lhůta v sekundách z aktuální hodnoty politiky tenanta (x-policy-evaluation current).
  periodSeconds(tx: TenantTx): Promise<number>
  // Okamžik, od kterého běží lhůta nejstarší položky tenanta, kterou úklid smí smazat. null bez takové položky.
  oldest(tx: TenantTx): Promise<Date | null>
  // Smaže nejvýš limit položek tenanta s lhůtou před cutoff jedním příkazem a vrátí jejich počet.
  deleteBatch(tx: TenantTx, cutoff: Date, limit: number): Promise<number>
}

// Smazání dávky materializovanou CTE. pick vybírá klíče s LIMIT a FOR UPDATE SKIP LOCKED, join spojuje smazanou tabulku
// (alias t) s výběrem (alias picked). returning vrátí smazané řádky pro souhrn ve stejném příkazu.
export function pickedDelete(table: string, pick: RawBuilder<unknown>, join: RawBuilder<unknown>): RawBuilder<unknown> {
  return sql`WITH picked AS MATERIALIZED (${pick}) DELETE FROM ${sql.table(table)} AS t USING picked WHERE ${join}`
}

export async function deletePicked(tx: TenantTx, table: string, pick: RawBuilder<unknown>, join: RawBuilder<unknown>): Promise<number> {
  const r = await pickedDelete(table, pick, join).execute(tx)
  return Number(r.numAffectedRows ?? 0n)
}

export const oldestOf = async (tx: TenantTx, query: RawBuilder<{ at: Date | null }>) => (await query.execute(tx)).rows[0]?.at ?? null

const days = (policies: PolicyReader, key: string) => async (tx: TenantTx) => (await policies.get<number>(tx, key)) * 86_400

// Fronty platformy: hotové položky outboxu a zpracované nebo vědomě nezpracované (ignored) položky inboxu po
// queue_retention_days od zpracování. Inbox drží klíč deduplikace odesílatele, lhůta proto musí pokrýt opakované
// doručení téže události z CRM a od poskytovatele (ADR-25, ADR-328).
export function platformRetention(policies: PolicyReader): RetentionTarget[] {
  const period = days(policies, 'queue_retention_days')
  return [
    {
      kind: 'platform.outbox',
      periodSeconds: period,
      oldest: (tx) => oldestOf(tx, sql<{ at: Date | null }>`SELECT done_at AS at FROM platform.outbox WHERE status = 'done' ORDER BY done_at LIMIT 1`),
      deleteBatch: (tx, cutoff, limit) =>
        deletePicked(
          tx,
          'platform.outbox',
          sql`SELECT tenant_id, id FROM platform.outbox WHERE status = 'done' AND done_at < ${cutoff} ORDER BY done_at LIMIT ${limit} FOR UPDATE SKIP LOCKED`,
          sql`t.tenant_id = picked.tenant_id AND t.id = picked.id`,
        ),
    },
    {
      kind: 'platform.inbox',
      periodSeconds: period,
      oldest: (tx) => oldestOf(tx, sql<{ at: Date | null }>`SELECT processed_at AS at FROM platform.inbox WHERE status IN ('done', 'ignored') ORDER BY processed_at LIMIT 1`),
      deleteBatch: (tx, cutoff, limit) =>
        deletePicked(
          tx,
          'platform.inbox',
          sql`SELECT tenant_id, id FROM platform.inbox WHERE status IN ('done', 'ignored') AND processed_at < ${cutoff} ORDER BY processed_at LIMIT ${limit} FOR UPDATE SKIP LOCKED`,
          sql`t.tenant_id = picked.tenant_id AND t.id = picked.id`,
        ),
    },
  ]
}

export type RetentionDeps = { db: Db; targets: RetentionTarget[]; metrics: Metrics | null; batch?: number; budgetMs?: number; now?: () => number }

// Úklid jednoho tenanta. Každá dávka je samostatná transakce tenanta, mezi dávkami žádná transakce neběží.
export async function runRetention(deps: RetentionDeps, tenantId: string): Promise<number> {
  const batch = deps.batch ?? RETENTION_BATCH
  const now = deps.now ?? Date.now
  const deadline = now() + (deps.budgetMs ?? RETENTION_BUDGET_MS)
  let total = 0
  for (const target of deps.targets) {
    const period = await withTenant(deps.db, tenantId, (tx) => target.periodSeconds(tx))
    const cutoff = new Date(now() - period * 1000)
    while (now() < deadline) {
      const n = await withTenant(deps.db, tenantId, (tx) => target.deleteBatch(tx, cutoff, batch))
      if (n) deps.metrics?.retentionDeleted.inc({ kind: target.kind }, n)
      total += n
      if (n < batch) break
    }
  }
  return total
}

// Úloha úklidu v plánovači workeru po tenantech s lease (ADR-321).
export function retentionJob(deps: RetentionDeps): Job {
  return {
    name: 'platform.retention',
    intervalSeconds: async () => RETENTION_INTERVAL_SECONDS,
    run: async (tenantId) => {
      await runRetention(deps, tenantId)
    },
  }
}

// O kolik sekund je nejstarší smazatelná položka starší než lhůta, nejhorší hodnota přes tenanty. Nula znamená, že úklid
// stíhá. Alert MarketingRetentionLagging hlásí zpoždění přes den.
export function retentionGauge(db: Db, targets: RetentionTarget[]): GaugeSpec {
  return {
    name: 'marketing_retention_overdue_seconds',
    help: 'O kolik sekund nejstarší položka v konečném stavu překročila lhůtu uchování podle úložiště, nejhorší hodnota přes tenanty (ADR-328)',
    labels: ['kind'],
    read: async () => {
      const worst = new Map<string, number>(targets.map((t) => [t.kind, 0]))
      for (const tenantId of await activeTenants(db)) {
        await withTenant(db, tenantId, async (tx) => {
          for (const t of targets) {
            const oldest = await t.oldest(tx)
            if (!oldest) continue
            const overdue = Math.max(0, Math.floor((Date.now() - oldest.getTime()) / 1000) - (await t.periodSeconds(tx)))
            worst.set(t.kind, Math.max(worst.get(t.kind)!, overdue))
          }
        })
      }
      return [...worst].map(([kind, value]) => ({ labels: { kind }, value }))
    },
  }
}
