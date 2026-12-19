import { sql } from 'kysely'
import type { Db } from './db.js'
import type { Gauge } from './modules.js'
import type { Job } from './scheduler.js'
import { DirectoryError, type DirectoryStatus, type UserDirectory } from './keycloak.js'

export type UserStatusSyncOptions = {
  directory: UserDirectory
  intervalSeconds: number
  batchSize: number
  // Souběžná čtení z Keycloaku. Drží běh úlohy krátký i při vypršení limitu u více uživatelů.
  concurrency?: number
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
export function userStatusJob(opts: UserStatusSyncOptions): Job {
  return {
    name: 'platform.user_status_sync',
    intervalSeconds: opts.intervalSeconds,
    async run(ctx) {
      const batch = await ctx.tx
        .selectFrom('platform.users')
        .select('id')
        .orderBy(sql`status_checked_at NULLS FIRST`)
        .orderBy('id')
        .limit(opts.batchSize)
        .execute()
      const outcomes = await inParallel<{ id: string }, Outcome>(batch, opts.concurrency ?? 10, async ({ id }) => {
        try {
          return { id, status: await opts.directory.status(id) }
        } catch (e) {
          return { id, error: e instanceof DirectoryError ? e.code : 'unexpected' }
        }
      })
      let changed = 0
      for (const o of outcomes) {
        if ('error' in o) {
          opts.onFailure?.(o.error)
          continue
        }
        const now = new Date()
        const row =
          o.status === 'enabled'
            ? await ctx.tx
                .updateTable('platform.users')
                .set({ active: true, deactivated_at: null, deactivation_cause: null, status_checked_at: now, version: sql`version + 1` as never })
                .where('id', '=', o.id)
                .where('active', '=', false)
                .returning('version')
                .executeTakeFirst()
            : await ctx.tx
                .updateTable('platform.users')
                .set({ active: false, deactivated_at: now, deactivation_cause: o.status, status_checked_at: now, version: sql`version + 1` as never })
                .where('id', '=', o.id)
                .where('active', '=', true)
                .returning('version')
                .executeTakeFirst()
        if (!row) {
          await ctx.tx.updateTable('platform.users').set({ status_checked_at: now }).where('id', '=', o.id).execute()
          continue
        }
        changed++
        const active = o.status === 'enabled'
        await ctx.audit(active ? 'user.reactivated' : 'user.deactivated', 'user', o.id, ['active'], `keycloak:${o.status}`)
        await ctx.event({
          type: 'user.status_changed',
          aggregateType: 'user',
          aggregateId: o.id,
          aggregateVersion: row.version,
          data: { user_id: o.id, active, cause: o.status },
        })
      }
      return changed
    },
  }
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
