import type { Db, Tx } from '../../platform/db.js'
import { writeAudit } from '../../platform/audit.js'
import type { ErasureHandler } from '../../platform/modules.js'
import { anonymizeCustomValueHistory } from '../../platform/custom-value-history.js'

// Značka místo příjmení. Rozhraní podle anonymized_at zobrazí přeložený popisek (ADR-96).
export const ANONYMIZED = 'anonymized'

// Jádro vlastní kontakty, proto anonymizuje až v poslední fázi (ADR-67). Opakování přeskočí hotové kontakty.
export const eraseContacts: ErasureHandler = async (tx, scope) => {
  if (!scope.contactIds.length) return { contacts: 0, contact_custom_history: 0 }
  const done = await tx
    .updateTable('core.contacts')
    .set((eb) => ({ first_name: null, last_name: ANONYMIZED, email: null, phone: null, preferred_locale: null, custom: '{}', anonymized_at: new Date(), version: eb('version', '+', 1), updated_at: new Date() }))
    .where('id', 'in', scope.contactIds)
    .where('anonymized_at', 'is', null)
    .returning('id')
    .execute()
  for (const c of done) {
    await writeAudit(tx, { actorType: 'system', actorId: null, action: 'contact.anonymized', entityType: 'contact', entityId: c.id, changedFields: ['first_name', 'last_name', 'email', 'phone', 'custom'], correlationId: scope.requestId })
  }
  // Hodnoty historie vlastních polí všech zahrnutých kontaktů, i dříve anonymizovaných, opakování nic nezmění (ADR-207).
  const history = await anonymizeCustomValueHistory(tx, 'contact', scope.contactIds)
  return { contacts: done.length, contact_custom_history: history }
}

// ---------- veřejné API pro modul soukromí (ADR-35) ----------

export type ContactNode = { id: string; mergedIntoId: string | null; anonymized: boolean }

export async function contactNode(db: Db | Tx, id: string): Promise<ContactNode | null> {
  const r = await db.selectFrom('core.contacts').select(['id', 'merged_into_id', 'anonymized_at']).where('id', '=', id).executeTakeFirst()
  return r ? { id: r.id, mergedIntoId: r.merged_into_id, anonymized: !!r.anonymized_at } : null
}

export async function contactsMergedInto(db: Db | Tx, id: string): Promise<string[]> {
  return (await db.selectFrom('core.contacts').select('id').where('merged_into_id', '=', id).execute()).map((r) => r.id)
}

// Zámek výmazu (ADR-83, ADR-89). Mění reprezentaci kontaktu, proto zvyšuje verzi.
export async function setContactsErasurePending(tx: Tx, ids: string[], pending: boolean) {
  if (!ids.length) return
  await tx
    .updateTable('core.contacts')
    .set((eb) => ({ erasure_pending: pending, version: eb('version', '+', 1), updated_at: new Date() }))
    .where('id', 'in', ids)
    .where('erasure_pending', '=', !pending)
    .execute()
}
