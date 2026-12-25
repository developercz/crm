import { sql } from 'kysely'
import type { Db, Tx } from '../../platform/db.js'
import type { ReportSource } from '../../platform/reports.js'
import { subordinates } from '../org/index.js'
import { mailMetadataVisible } from '../settings/index.js'

// Autoři, jejichž e-maily uživatel nevidí: podřízení z týmů s vypnutým náhledem metadat (ADR-42).
export async function hiddenMailActorsOf(db: Db | Tx, userId: string, today: string): Promise<string[]> {
  const subs = await subordinates(db, userId, today)
  if (!subs.length) return []
  const visible = await mailMetadataVisible(db, subs.map((s) => s.teamId))
  return subs.filter((s) => !visible.get(s.teamId)).map((s) => s.userId)
}

// Zdroj reportu aktivit (ADR-183). Rozsah dat jako seznam aktivit bez filtru záznamu: autor v rozsahu uživatele a bez
// e-mailů podřízených se skrytými metadaty (ADR-42, ADR-104). Report tak nespočítá ani e-maily, které by uživatel neviděl.
// Úryvek těla e-mailu v katalogu není, je to volný text a pro report nemá význam (ADR-27).
export const activityReport: ReportSource = {
  entity: 'activity',
  from: (db) => db.selectFrom('activities.activities as a'),
  fields: {
    id: sql.ref('a.id'),
    kind: sql.ref('a.kind'),
    occurred_at: sql.ref('a.occurred_at'),
    subject: sql.ref('a.subject'),
    account_id: sql.ref('a.account_id'),
    contact_id: sql.ref('a.contact_id'),
    deal_id: sql.ref('a.deal_id'),
    lead_id: sql.ref('a.lead_id'),
    actor_id: sql.ref('a.actor_id'),
    source_system: sql.ref('a.source_system'),
    duration_seconds: sql.ref('a.duration_seconds'),
    created_at: sql.ref('a.created_at'),
  },
  async scope({ db, principal, owners, today }) {
    const own = owners === null ? sql<boolean>`true` : sql<boolean>`a.actor_id = any(${owners}::uuid[])`
    const hidden = await hiddenMailActorsOf(db, principal.id, today)
    if (!hidden.length) return own
    return sql<boolean>`(${own} and not (a.kind = 'email' and a.actor_id = any(${hidden}::uuid[])))`
  },
}
