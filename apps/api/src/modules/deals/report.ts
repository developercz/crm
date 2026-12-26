import { sql } from 'kysely'
import type { ReportLookup, ReportSource } from '../../platform/reports.js'

// Zdroj reportu obchodů a popisky obchodů, fází a pipeline (ADR-183). Stav se odvozuje jen z příznaku fáze (ADR-45),
// proto zdroj spojuje obchod s fází ve vlastním schématu.
export const dealReport: ReportSource = {
  entity: 'deal',
  from: (db) => db.selectFrom('deals.deals as d').innerJoin('deals.stages as s', 's.id', 'd.stage_id'),
  fields: {
    id: sql.ref('d.id'),
    name: sql.ref('d.name'),
    account_id: sql.ref('d.account_id'),
    primary_contact_id: sql.ref('d.primary_contact_id'),
    pipeline_id: sql.ref('d.pipeline_id'),
    stage_id: sql.ref('d.stage_id'),
    status: sql`(case when s.is_won then 'won' when s.is_lost then 'lost' else 'open' end)`,
    forecast_category: sql.ref('d.forecast_category'),
    currency: sql.ref('d.currency'),
    amount: sql.ref('d.amount'),
    list_amount: sql.ref('d.list_amount'),
    actual_amount: sql.ref('d.actual_amount'),
    probability: sql.ref('d.probability'),
    expected_close_date: sql.ref('d.expected_close_date'),
    closed_at: sql.ref('d.closed_at'),
    owner_id: sql.ref('d.owner_id'),
    legal_entity_id: sql.ref('d.legal_entity_id'),
    loss_reason_code: sql.ref('d.loss_reason_code'),
    on_hold: sql.ref('d.on_hold'),
    on_hold_until: sql.ref('d.on_hold_until'),
    has_line_items: sql.ref('d.has_line_items'),
    reopened_count: sql.ref('d.reopened_count'),
    created_at: sql.ref('d.created_at'),
  },
  scope: async ({ owners }) => (owners === null ? sql<boolean>`true` : sql<boolean>`d.owner_id = any(${owners}::uuid[])`),
  // Datum přepočtu podle conversionDate z ADR-177 bod 5: uzavřený obchod k datu uzavření, otevřený k dnešku v pásmu firmy.
  money: {
    currency: sql<string>`d.currency`,
    conversionDate: (today) => sql<string>`(case when (s.is_won or s.is_lost) and d.closed_at is not null then d.closed_at else ${today}::date end)`,
  },
  legalEntityField: 'legal_entity_id',
  custom: sql.ref('d.custom'),
}

export const dealLookup: ReportLookup = {
  kind: 'deal',
  permission: 'crm:deals:read',
  async labels(db, ids, owners) {
    const rows = await db.selectFrom('deals.deals').select(['id', 'name', 'owner_id']).where('id', 'in', ids).execute()
    return new Map(rows.map((r) => [r.id, owners === null || owners.includes(r.owner_id) ? { label: r.name } : { label: null, restricted: true }]))
  },
  // Obchod se nearchivuje ani neslučuje, odkaz smí mířit i na uzavřený (ADR-198).
  async active(db, ids) {
    return new Set((await db.selectFrom('deals.deals').select('id').where('id', 'in', ids).execute()).map((r) => r.id))
  },
}

export const stageLookup: ReportLookup = {
  kind: 'stage',
  permission: null,
  async labels(db, ids) {
    const rows = await db.selectFrom('deals.stages').select(['id', 'name', 'name_translations']).where('id', 'in', ids).execute()
    return new Map(rows.map((r) => [r.id, { label: r.name, translations: (r.name_translations ?? {}) as Record<string, string> }]))
  },
}

export const pipelineLookup: ReportLookup = {
  kind: 'pipeline',
  permission: null,
  async labels(db, ids) {
    const rows = await db.selectFrom('deals.pipelines').select(['id', 'name', 'name_translations']).where('id', 'in', ids).execute()
    return new Map(rows.map((r) => [r.id, { label: r.name, translations: (r.name_translations ?? {}) as Record<string, string> }]))
  },
}
