import { sql } from 'kysely'
import type { Db } from './db.js'
import type { Gauge } from './modules.js'
import type { JobContext, OwnTransactionJob } from './scheduler.js'
import { DirectoryError, type DirectoryStatus, type UserDirectory } from './keycloak.js'

export type UserStatusSyncOptions = {
  directory: UserDirectory
  intervalSeconds: number
  batchSize: number
  // Souběžná čtení z Keycloaku. Drží běh úlohy krátký i při vypršení limitu u více uživatelů.
  concurrency?: number
  // Limit jednoho volání Keycloaku, podle něj se počítá délka lease.
  timeoutMs?: number
  // Neúspěšná kontrola s kódem chyby, nikdy s tělem odpovědi nebo údaji uživatele.
  onFailure?: (code: string) => void
}

type Outcome = { id: string; status: DirectoryStatus } | { id: string; error: string }

async function inParallel<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i]!)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return out
}

// Úloha platformy (ADR-138). Vezme dávku uživatelů registru s nejstarší kontrolou a stav převezme z Keycloaku.
// Zakázaného nebo smazaného označí active false, znovu povoleného vrátí. Každá změna zvýší verzi řádku, zapíše audit
// a publikuje user.status_changed, podle které modul procesů přeřadí přidělené kroky (ADR-150).
// Chyba čtení nic nemění a nezapíše čas kontroly, takže se uživatel zkontroluje v dalším běhu. Výpadek Keycloaku
// tak nikoho nedeaktivuje a je vidět na stáří nejstarší kontroly.
// Volání Keycloaku neběží v otevřené transakci: dávka se přečte mimo transakci, stav se čte z Keycloaku a výsledky
// se zapíší jednou krátkou transakcí. Exkluzivitu mezi pody drží lease plánovače, který pokryje nejdelší běh.
export function userStatusJob(opts: UserStatusSyncOptions): OwnTransactionJob {
  const concurrency = opts.concurrency ?? 10
  const timeoutSeconds = Math.ceil((opts.timeoutMs ?? 5000) / 1000)
  return {
    name: 'platform.user_status_sync',
    intervalSeconds: opts.intervalSeconds,
    transactions: 'own',
    // Token a jedno čtení na uživatele, každé nejvýš s limitem, ve vlnách podle souběhu, s rezervou na zápis.
    leaseSeconds: (Math.ceil(opts.batchSize / concurrency) + 1) * 2 * timeoutSeconds + 60,
    async run(job) {
      const batch = await job.db
        .selectFrom('platform.users')
        .select('id')
        .orderBy(sql`status_checked_at NULLS FIRST`)
        .orderBy('id')
        .limit(opts.batchSize)
        .execute()
      const outcomes = await inParallel<{ id: string }, Outcome>(batch, concurrency, async ({ id }) => {
        try {
          return { id, status: await opts.directory.status(id) }
        } catch (e) {
          return { id, error: e instanceof DirectoryError ? e.code : 'unexpected' }
        }
      })
      for (const o of outcomes) if ('error' in o) opts.onFailure?.(o.error)
      const done = outcomes.filter((o): o is { id: string; status: DirectoryStatus } => !('error' in o))
      if (!done.length) return 0
      return job.transaction(async (ctx) => {
        let changed = 0
        for (const o of done) if (await applyStatus(ctx, o.id, o.status)) changed++
        return changed
      })
    },
  }
}

// Zápis stavu jednoho uživatele v transakci zápisu. Podmínka na active dělá zápis idempotentní a odolný vůči
// souběžné změně mezi čtením z Keycloaku a zápisem. Vrací true, když se stav změnil.
async function applyStatus(ctx: JobContext, id: string, status: DirectoryStatus): Promise<boolean> {
  const now = new Date()
  const active = status === 'enabled'
  const row = await ctx.tx
    .updateTable('platform.users')
    .set(
      active
        ? { active: true, deactivated_at: null, deactivation_cause: null, status_checked_at: now, version: sql`version + 1` as never }
        : { active: false, deactivated_at: now, deactivation_cause: status, status_checked_at: now, version: sql`version + 1` as never },
    )
    .where('id', '=', id)
    .where('active', '=', !active)
    .returning('version')
    .executeTakeFirst()
  if (!row) {
    await ctx.tx.updateTable('platform.users').set({ status_checked_at: now }).where('id', '=', id).execute()
    return false
  }
  await ctx.audit(active ? 'user.reactivated' : 'user.deactivated', 'user', id, ['active'], `keycloak:${status}`)
  await ctx.event({
    type: 'user.status_changed',
    aggregateType: 'user',
    aggregateId: id,
    aggregateVersion: row.version,
    data: { user_id: id, active, cause: status },
  })
  return true
}

// Stáří nejstarší úspěšné kontroly stavu v sekundách. Uživatel bez kontroly se počítá od prvního přihlášení.
// Ukazatel se čte z databáze, takže nezáleží na tom, ve kterém podu úloha běží. Alert hlídá zastavenou synchronizaci
// i opakovaně neúspěšnou kontrolu jednoho uživatele.
export const userStatusGauge: Gauge = {
  name: 'crm_user_status_oldest_check_age_seconds',
  help: 'Stáří nejstarší úspěšné kontroly stavu uživatele v Keycloaku (ADR-138)',
  async read(db: Db) {
    const r = await sql<{ age: string | null }>`
      SELECT extract(epoch FROM now() - min(coalesce(status_checked_at, first_seen_at))) AS age FROM platform.users`.execute(db)
    return Math.max(0, Math.round(Number(r.rows[0]?.age ?? 0)))
  },
}
