import type pg from 'pg'
import { sql } from 'kysely'
import { activeTenants, withTenant, type Db, type TenantTx } from './db.js'
import type { GaugeSpec, Metrics } from './metrics.js'
import { checkTenantIsolation } from './migrate.js'
import type { ModuleDefinition } from './modules.js'
import { retentionGauge, type RetentionTarget } from './retention.js'

// Ukazatele platformy a registrace ukazatelů modulů (ADR-321). Hodnoty jsou souhrn nebo nejhorší hodnota přes tenanty,
// bez štítku tenanta a bez identifikátorů záznamů. Detail tenanta je v API a v databázi.

// Hodnoty funkce po tenantech, každý tenant ve vlastní transakci s RLS.
export async function acrossTenants<T>(db: Db, fn: (tx: TenantTx) => Promise<T>): Promise<T[]> {
  const out: T[] = []
  for (const t of await activeTenants(db)) out.push(await withTenant(db, t, fn))
  return out
}

// Klient Valkey, jehož dostupnost se hlásí jako marketing_valkey_available.
export type ValkeyProbe = { name: 'quota' | 'outbound'; available(): boolean }

// retention jsou úložiště s uchováním, jejich zpoždění úklidu hlásí marketing_retention_overdue_seconds (ADR-328).
export type PlatformGaugeDeps = { db: Db; pool: pg.Pool | null; poolMax: number; valkey: ValkeyProbe[]; retention?: RetentionTarget[] }

const QUEUES = [
  ['inbox', 'platform.inbox'],
  ['outbox', 'platform.outbox'],
] as const

export function platformGauges(deps: PlatformGaugeDeps): GaugeSpec[] {
  const { db } = deps
  const gauges: GaugeSpec[] = [
    {
      name: 'marketing_dead_letter_items',
      help: 'Položky inboxu a outboxu ve stavu dead podle fronty a typu (ADR-135)',
      labels: ['queue', 'type'],
      read: async () => {
        const sums = new Map<string, number>()
        for (const rows of await acrossTenants(db, async (tx) => {
          const out: { queue: string; type: string; n: number }[] = []
          for (const [queue, table] of QUEUES) {
            const r = await sql<{ type: string; n: number }>`SELECT type, count(*)::int AS n FROM ${sql.table(table)} WHERE status = 'dead' GROUP BY type`.execute(tx)
            for (const x of r.rows) out.push({ queue, type: x.type, n: x.n })
          }
          return out
        }))
          for (const r of rows) sums.set(`${r.queue}|${r.type}`, (sums.get(`${r.queue}|${r.type}`) ?? 0) + r.n)
        // Nulové řady front drží alert a graf spojitý i bez položek v dead letter.
        const out: { labels: Record<string, string>; value: number }[] = QUEUES.map(([queue]) => ({ labels: { queue, type: 'none' }, value: 0 }))
        for (const [k, value] of sums) {
          const [queue, type] = k.split('|') as [string, string]
          out.push({ labels: { queue, type }, value })
        }
        return out
      },
    },
    {
      name: 'marketing_queue_pending',
      help: 'Splatné položky inboxu a outboxu čekající na zpracování podle fronty',
      labels: ['queue'],
      read: async () => {
        const sums = new Map<string, number>(QUEUES.map(([q]) => [q, 0]))
        for (const rows of await acrossTenants(db, async (tx) => {
          const out: [string, number][] = []
          for (const [queue, table] of QUEUES) out.push([queue, (await sql<{ n: number }>`SELECT count(*)::int AS n FROM ${sql.table(table)} WHERE status = 'pending' AND available_at <= now()`.execute(tx)).rows[0]!.n])
          return out
        }))
          for (const [q, n] of rows) sums.set(q, sums.get(q)! + n)
        return [...sums].map(([queue, value]) => ({ labels: { queue }, value }))
      },
    },
    {
      name: 'marketing_queue_oldest_seconds',
      help: 'Stáří nejstarší splatné položky inboxu a outboxu, která čeká na zpracování, podle fronty',
      labels: ['queue'],
      read: async () => {
        const max = new Map<string, number>(QUEUES.map(([q]) => [q, 0]))
        for (const rows of await acrossTenants(db, async (tx) => {
          const out: [string, number][] = []
          for (const [queue, table] of QUEUES)
            out.push([queue, (await sql<{ age: number }>`SELECT coalesce(extract(epoch FROM now() - min(available_at)), 0)::float AS age FROM ${sql.table(table)} WHERE status = 'pending' AND available_at <= now()`.execute(tx)).rows[0]!.age])
          return out
        }))
          for (const [q, a] of rows) max.set(q, Math.max(max.get(q)!, a))
        return [...max].map(([queue, value]) => ({ labels: { queue }, value }))
      },
    },
    {
      // Tabulka bez vynucené RLS nebo aplikační role s BYPASSRLS by znamenala únik dat mezi tenanty. Migrace to hlídá
      // při nasazení (ADR-241), ukazatel hlídá i ruční změnu v databázi mezi nasazeními.
      name: 'marketing_db_rls_problems',
      help: 'Porušení izolace tenantů v databázi: tabulky bez vynucené RLS a politiky tenanta (table) a aplikační role se superuživatelem nebo BYPASSRLS (role)',
      labels: ['kind'],
      read: async () => {
        if (!deps.pool) return []
        const client = await deps.pool.connect()
        try {
          const tables = (await checkTenantIsolation(client)).length
          const role = (await client.query<{ bad: boolean }>('SELECT (rolsuper OR rolbypassrls) AS bad FROM pg_roles WHERE rolname = current_user')).rows[0]?.bad ? 1 : 0
          return [
            { labels: { kind: 'table' }, value: tables },
            { labels: { kind: 'role' }, value: role },
          ]
        } finally {
          client.release()
        }
      },
    },
    {
      name: 'marketing_db_pool_connections',
      help: 'Spojení poolu Postgresu v podu podle stavu (total, idle, waiting jsou čekající požadavky, max je strop poolu)',
      labels: ['state'],
      read: async () => {
        const p = deps.pool
        return [
          { labels: { state: 'total' }, value: p?.totalCount ?? 0 },
          { labels: { state: 'idle' }, value: p?.idleCount ?? 0 },
          { labels: { state: 'waiting' }, value: p?.waitingCount ?? 0 },
          { labels: { state: 'max' }, value: deps.poolMax },
        ]
      },
    },
    {
      name: 'marketing_valkey_available',
      help: 'Dostupnost Valkey v podu podle klienta (quota kvóty veřejných operací, outbound brána odchozích volání), 1 dostupný',
      labels: ['client'],
      read: async () => deps.valkey.map((v) => ({ labels: { client: v.name }, value: v.available() ? 1 : 0 })),
    },
  ]
  if (deps.retention) gauges.push(retentionGauge(db, deps.retention))
  return gauges
}

// Ukazatele jen ze stavu podu (pool a Valkey). Ostatní čtou databázi přes všechny tenanty.
const POD_GAUGES = ['marketing_db_pool_connections', 'marketing_valkey_available']

// Zaregistruje ukazatele platformy a modulů. Ukazatele z databáze vystavuje jen proces worker (database: true), aby každý
// sběr každého podu api, public a inbound nečetl fronty a stavy přes všechny tenanty (ADR-321). Stav podu vystavuje
// každý proces. Stejnou cestu používá proces i testy, takže test povoleného seznamu štítků vidí tytéž metriky jako provoz.
export function registerGauges(metrics: Metrics, platform: PlatformGaugeDeps, modules: ModuleDefinition[], opts: { database: boolean }) {
  for (const g of platformGauges(platform)) if (opts.database || POD_GAUGES.includes(g.name)) metrics.gauge(g)
  if (opts.database) for (const m of modules) for (const g of m.gauges ?? []) metrics.gauge(g)
}
