import { sql } from 'kysely'
import type { LookupLabel, ReportLookup, ReportSource } from '../../platform/reports.js'

// Zdroj reportu leadů a popisek leadu (ADR-183). Lead bez vlastníka je v rozsahu každého držitele crm:leads:read (ADR-104).
// Sloučený lead jen přesměrovává na přeživší (ADR-172), report ho nepočítá.
export const leadReport: ReportSource = {
  entity: 'lead',
  from: (db) => db.selectFrom('leads.leads as l').where('l.merged_into_id', 'is', null),
  fields: {
    id: sql.ref('l.id'),
    first_name: sql.ref('l.first_name'),
    last_name: sql.ref('l.last_name'),
    company_name: sql.ref('l.company_name'),
    email: sql.ref('l.email'),
    phone: sql.ref('l.phone'),
    source: sql.ref('l.source'),
    status: sql.ref('l.status'),
    owner_id: sql.ref('l.owner_id'),
    legal_entity_id: sql.ref('l.legal_entity_id'),
    disqualification_reason_code: sql.ref('l.disqualification_reason_code'),
    first_response_due_at: sql.ref('l.first_response_due_at'),
    anonymized: sql`(l.anonymized_at is not null)`,
    created_at: sql.ref('l.created_at'),
  },
  scope: async ({ owners }) => (owners === null ? sql<boolean>`true` : sql<boolean>`(l.owner_id = any(${owners}::uuid[]) or l.owner_id is null)`),
  legalEntityField: 'legal_entity_id',
  custom: sql.ref('l.custom'),
}

// Jméno leadu je osobní údaj, po výmazu anonymized true (ADR-107).
export const leadLookup: ReportLookup = {
  kind: 'lead',
  permission: 'crm:leads:read',
  async labels(db, ids, owners) {
    const rows = await db.selectFrom('leads.leads').select(['id', 'first_name', 'last_name', 'owner_id', 'anonymized_at']).where('id', 'in', ids).execute()
    return new Map(
      rows.map((r): [string, LookupLabel] => {
        if (owners !== null && r.owner_id !== null && !owners.includes(r.owner_id)) return [r.id, { label: null, restricted: true }]
        if (r.anonymized_at) return [r.id, { label: null, anonymized: true }]
        return [r.id, { label: [r.first_name, r.last_name].filter(Boolean).join(' ') }]
      }),
    )
  },  // Nový odkaz jen na lead, který není sloučený, anonymizovaný ani zamčený výmazem (ADR-98, ADR-170, ADR-172, ADR-198).
  async active(db, ids) {
    const rows = await db.selectFrom('leads.leads').select('id').where('id', 'in', ids).where('merged_into_id', 'is', null).where('anonymized_at', 'is', null).where('erasure_pending', '=', false).execute()
    return new Set(rows.map((r) => r.id))
  },
}
