import type { Db, Tx } from '../../platform/db.js'
import { writeAudit } from '../../platform/audit.js'
import type { ErasureHandler } from '../../platform/modules.js'
import { anonymizeCustomValueHistory } from '../../platform/custom-value-history.js'
import { ANONYMIZED } from '../core/index.js'
import { dealIdsOfContacts } from '../deals/index.js'

// Modul leadů vlastní subjekt lead, anonymizuje v poslední fázi (ADR-67). Opakování přeskočí hotové leady.
export const eraseLeads: ErasureHandler = async (tx, scope) => {
  if (!scope.leadIds.length) return { leads: 0, lead_custom_history: 0 }
  const done = await tx
    .updateTable('leads.leads')
    .set((eb) => ({ first_name: null, last_name: ANONYMIZED, company_name: null, email: null, phone: null, disqualification_note: null, preferred_locale: null, custom: '{}', anonymized_at: new Date(), version: eb('version', '+', 1), updated_at: new Date() }))
    .where('id', 'in', scope.leadIds)
    .where('anonymized_at', 'is', null)
    .returning('id')
    .execute()
  for (const l of done) {
    await writeAudit(tx, { actorType: 'system', actorId: null, action: 'lead.anonymized', entityType: 'lead', entityId: l.id, changedFields: ['first_name', 'last_name', 'company_name', 'email', 'phone', 'disqualification_note', 'custom'], correlationId: scope.requestId })
  }
  // Hodnoty historie vlastních polí všech zahrnutých leadů, i dříve anonymizovaných, opakování nic nezmění (ADR-207).
  const history = await anonymizeCustomValueHistory(tx, 'lead', scope.leadIds)
  return { leads: done.length, lead_custom_history: history }
}

// ---------- veřejné API pro modul soukromí a obchody (ADR-35) ----------

export type LeadNode = { id: string; mergedIntoId: string | null; convertedContactId: string | null; anonymized: boolean }

export async function leadNode(db: Db | Tx, id: string): Promise<LeadNode | null> {
  const r = await db.selectFrom('leads.leads').select(['id', 'merged_into_id', 'converted_contact_id', 'anonymized_at']).where('id', '=', id).executeTakeFirst()
  return r ? { id: r.id, mergedIntoId: r.merged_into_id, convertedContactId: r.converted_contact_id, anonymized: !!r.anonymized_at } : null
}

export async function leadsMergedInto(db: Db | Tx, id: string): Promise<string[]> {
  return (await db.selectFrom('leads.leads').select('id').where('merged_into_id', '=', id).execute()).map((r) => r.id)
}

// Leady, ze kterých kontakt vznikl konverzí (ADR-89).
export async function leadsConvertedTo(db: Db | Tx, contactId: string): Promise<string[]> {
  return (await db.selectFrom('leads.leads').select('id').where('converted_contact_id', '=', contactId).execute()).map((r) => r.id)
}

// Obchody vzniklé konverzí leadů. Obchody anonymizují jejich volný text (ADR-89, ADR-98).
export async function convertedDealIds(db: Db | Tx, leadIds: string[]): Promise<string[]> {
  if (!leadIds.length) return []
  const rows = await db.selectFrom('leads.leads').select('converted_deal_id').where('id', 'in', leadIds).where('converted_deal_id', 'is not', null).execute()
  return rows.map((r) => r.converted_deal_id!)
}

// Obchody zasažené výmazem: s hlavním kontaktem z výmazu a vzniklé konverzí leadu z výmazu (ADR-89, ADR-98, ADR-128).
// Moduly, které k obchodům ukládají volný text, podle nich anonymizují.
export async function erasureDealIds(db: Db | Tx, scope: { contactIds: string[]; leadIds: string[] }): Promise<string[]> {
  return [...new Set([...(await dealIdsOfContacts(db, scope.contactIds)), ...(await convertedDealIds(db, scope.leadIds))])]
}

export async function setLeadsErasurePending(tx: Tx, ids: string[], pending: boolean) {
  if (!ids.length) return
  await tx
    .updateTable('leads.leads')
    .set((eb) => ({ erasure_pending: pending, version: eb('version', '+', 1), updated_at: new Date() }))
    .where('id', 'in', ids)
    .where('erasure_pending', '=', !pending)
    .execute()
}
