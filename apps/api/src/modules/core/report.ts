import { sql } from 'kysely'
import type { Db, Tx } from '../../platform/db.js'
import type { LookupLabel, ReportLookup, ReportSource } from '../../platform/reports.js'

// Zdroje reportů firem a kontaktů a popisky firem, kontaktů a právních subjektů (ADR-183). Výrazy odkazují jen na tabulky
// jádra (ADR-35, ADR-139). Sloučený záznam jen přesměrovává na přeživší a jeho data přešla k přeživšímu (ADR-172),
// proto ho report nepočítá, jinak by se data započetla dvakrát.

const ownerScope = (column: string): ReportSource['scope'] => async ({ owners }) =>
  owners === null ? sql<boolean>`true` : sql<boolean>`${sql.ref(column)} = any(${owners}::uuid[])`

export const accountReport: ReportSource = {
  entity: 'account',
  from: (db) => db.selectFrom('core.accounts as a').where('a.merged_into_id', 'is', null),
  fields: {
    id: sql.ref('a.id'),
    name: sql.ref('a.name'),
    ico: sql.ref('a.ico'),
    status: sql.ref('a.status'),
    owner_id: sql.ref('a.owner_id'),
    legal_entity_id: sql.ref('a.legal_entity_id'),
    created_at: sql.ref('a.created_at'),
    updated_at: sql.ref('a.updated_at'),
  },
  scope: ownerScope('a.owner_id'),
  legalEntityField: 'legal_entity_id',
  custom: sql.ref('a.custom'),
}

export const contactReport: ReportSource = {
  entity: 'contact',
  from: (db) => db.selectFrom('core.contacts as c').where('c.merged_into_id', 'is', null),
  fields: {
    id: sql.ref('c.id'),
    first_name: sql.ref('c.first_name'),
    last_name: sql.ref('c.last_name'),
    email: sql.ref('c.email'),
    phone: sql.ref('c.phone'),
    account_id: sql.ref('c.account_id'),
    status: sql.ref('c.status'),
    master_source: sql.ref('c.master_source'),
    owner_id: sql.ref('c.owner_id'),
    legal_entity_id: sql.ref('c.legal_entity_id'),
    anonymized: sql`(c.anonymized_at is not null)`,
    created_at: sql.ref('c.created_at'),
  },
  scope: ownerScope('c.owner_id'),
  legalEntityField: 'legal_entity_id',
  custom: sql.ref('c.custom'),
}

const inScope = (owners: string[] | null, owner: string) => owners === null || owners.includes(owner)

export const accountLookup: ReportLookup = {
  kind: 'account',
  permission: 'crm:accounts:read',
  async labels(db, ids, owners) {
    const rows = await db.selectFrom('core.accounts').select(['id', 'name', 'owner_id']).where('id', 'in', ids).execute()
    return new Map(rows.map((r) => [r.id, inScope(owners, r.owner_id) ? { label: r.name } : { label: null, restricted: true }]))
  },
  // Nový odkaz z vlastního pole jen na aktivní nesloučenou firmu (ADR-172, ADR-198).
  async active(db, ids) {
    return new Set((await db.selectFrom('core.accounts').select('id').where('id', 'in', ids).where('status', '=', 'active').where('merged_into_id', 'is', null).execute()).map((r) => r.id))
  },
}

// Jméno kontaktu je osobní údaj. Po výmazu nese příjmení značku a anonymized true, klient zobrazí přeložený popisek (ADR-107).
export const contactLookup: ReportLookup = {
  kind: 'contact',
  permission: 'crm:contacts:read',
  async labels(db, ids, owners) {
    const rows = await db.selectFrom('core.contacts').select(['id', 'first_name', 'last_name', 'owner_id', 'anonymized_at']).where('id', 'in', ids).execute()
    return new Map(
      rows.map((r): [string, LookupLabel] => {
        if (!inScope(owners, r.owner_id)) return [r.id, { label: null, restricted: true }]
        if (r.anonymized_at) return [r.id, { label: null, anonymized: true }]
        return [r.id, { label: [r.first_name, r.last_name].filter(Boolean).join(' ') }]
      }),
    )
  },
  // Nový odkaz jen na aktivní kontakt, ne sloučený, anonymizovaný ani zamčený výmazem (ADR-98, ADR-170, ADR-172, ADR-198).
  async active(db, ids) {
    const rows = await db.selectFrom('core.contacts').select('id').where('id', 'in', ids).where('status', '=', 'active').where('merged_into_id', 'is', null).where('anonymized_at', 'is', null).where('erasure_pending', '=', false).execute()
    return new Set(rows.map((r) => r.id))
  },
}

export const legalEntityLookup: ReportLookup = {
  kind: 'legal_entity',
  permission: null,
  async labels(db, ids) {
    const rows = await db.selectFrom('core.legal_entities').select(['id', 'name']).where('id', 'in', ids).execute()
    return new Map(rows.map((r) => [r.id, { label: r.name }]))
  },
}

// Měny právních subjektů pro cílovou měnu reportu (ADR-176, ADR-186). Subjektů je málo, čtou se vždy všechny.
export async function legalEntityCurrencies(db: Db | Tx): Promise<Map<string, string>> {
  const rows = await db.selectFrom('core.legal_entities').select(['id', 'currency']).execute()
  return new Map(rows.map((r) => [r.id, r.currency]))
}
