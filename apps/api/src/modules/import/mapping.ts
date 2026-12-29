import type { Db, Tx } from '../../platform/db.js'
import type { RequestContext } from '../../platform/modules.js'
import { msg, ProblemError, problems, type FieldError } from '../../platform/problem.js'
import { requireActiveUsers } from '../../platform/users.js'
import { etag, requireVersion } from '../../platform/http.js'
import { writeAudit } from '../../platform/audit.js'
import { stageTargets } from '../deals/index.js'
import { isActiveReasonCode } from '../settings/index.js'
import { loadCustomFields, type CustomEntity } from '../../platform/custom-fields.js'

export type LeadStatusTarget = 'new' | 'contacted' | 'qualified' | 'disqualified'
// Druh záznamu zdroje s vlastními poli a cílová entita (ADR-204).
export type CustomObject = 'accounts' | 'contacts' | 'leads' | 'deals'
export const CUSTOM_OBJECTS: readonly CustomObject[] = ['accounts', 'contacts', 'leads', 'deals']
export const CUSTOM_TARGET: Record<CustomObject, CustomEntity> = { accounts: 'account', contacts: 'contact', leads: 'lead', deals: 'deal' }
export type CustomFieldMapping = { object: CustomObject; source_property: string; field_key: string; value_map?: { source_value: string; code: string }[] }
// Vlastnost zdroje s jazykem komunikace pro preferred_locale kontaktu a leadu a volitelná mapa hodnot na kód (ADR-253).
export type LocaleMapping = { source_property: string; value_map?: { source_value: string; locale: string }[] } | null
export type LocaleMappings = { contacts: LocaleMapping; leads: LocaleMapping }
// HubSpot má standardní vlastnost kontaktu hs_language a leady z HubSpotu jsou kontakty (ADR-160). Contact ani Lead
// v Salesforce standardní pole jazyka nemají, jazyk je ve vlastním poli organizace, proto bez výchozí hodnoty.
export function defaultLocaleMappings(source: string): LocaleMappings {
  if (source === 'hubspot') return { contacts: { source_property: 'hs_language' }, leads: { source_property: 'hs_language' } }
  return { contacts: null, leads: null }
}

export type MappingDocument = {
  deal_stages: { source_pipeline_id: string; source_stage_id: string; stage_id: string }[]
  lead_stages: { source_pipeline_id: string; source_stage_id: string; status: LeadStatusTarget; disqualification_reason_code: string | null }[]
  owners: { source_owner_id: string; user_id: string }[]
  ico_property: string | null
  custom_fields: CustomFieldMapping[]
  preferred_locale: LocaleMappings
}
export type StoredMapping = { version: number; document: MappingDocument; changedBy: string | null; changedAt: Date | null }

export const emptyMapping = (source: string): MappingDocument => ({ deal_stages: [], lead_stages: [], owners: [], ico_property: null, custom_fields: [], preferred_locale: defaultLocaleMappings(source) })

// Dokument uložený před mapováním vlastních polí je nemá (ADR-204), dokument před mapováním jazyka nemá jazyk (ADR-253).
export const withDefaults = (d: Partial<MappingDocument>, source: string): MappingDocument => ({
  ...emptyMapping(source),
  ...d,
  custom_fields: d.custom_fields ?? [],
  preferred_locale: d.preferred_locale ?? defaultLocaleMappings(source),
})

export async function loadMapping(db: Db | Tx, source: string, forUpdate = false): Promise<StoredMapping> {
  let q = db.selectFrom('import.mappings').selectAll().where('source', '=', source)
  if (forUpdate) q = q.forUpdate()
  const row = await q.executeTakeFirst()
  if (!row) return { version: 0, document: emptyMapping(source), changedBy: null, changedAt: null }
  return { version: row.version, document: withDefaults(row.document as Partial<MappingDocument>, source), changedBy: row.changed_by, changedAt: new Date(row.changed_at) }
}

export function toMapping(source: string, m: StoredMapping) {
  return { source, version: m.version, ...m.document, changed_by: m.changedBy, changed_at: m.changedAt ? m.changedAt.toISOString() : null }
}

// Mapování podle ADR-143. Cílová fáze existuje, není archivovaná ani uzavřená, fáze s branou je povolená (ADR-147).
// Fáze a vlastník zdroje smí být v mapování jen jednou. Cílový uživatel je známý a aktivní (ADR-138) a diskvalifikace
// má aktivní kód důvodu (ADR-47). Úplnost proti zdroji ověří běh, protože mapování se ukládá bez volání zdroje.
async function validate(db: Db | Tx, d: MappingDocument): Promise<FieldError[]> {
  const errors: FieldError[] = []
  const twice = (keys: string[], field: (i: number) => string) => {
    const seen = new Set<string>()
    keys.forEach((k, i) => {
      if (seen.has(k)) errors.push({ field: field(i), message: msg('api.import.mapovani_zdvojene') })
      seen.add(k)
    })
  }
  twice(d.deal_stages.map((m) => `${m.source_pipeline_id}\u0000${m.source_stage_id}`), (i) => `deal_stages[${i}].source_stage_id`)
  twice(d.lead_stages.map((m) => `${m.source_pipeline_id}\u0000${m.source_stage_id}`), (i) => `lead_stages[${i}].source_stage_id`)
  twice(d.owners.map((m) => m.source_owner_id), (i) => `owners[${i}].source_owner_id`)
  const targets = await stageTargets(db, [...new Set(d.deal_stages.map((m) => m.stage_id))])
  d.deal_stages.forEach((m, i) => {
    const t = targets.get(m.stage_id)
    if (!t || t.archived) errors.push({ field: `deal_stages[${i}].stage_id`, message: msg('api.import.cilova_faze_neexistuje') })
    else if (!t.open) errors.push({ field: `deal_stages[${i}].stage_id`, message: msg('api.import.cilova_faze_neni_otevrena') })
  })
  for (const [i, m] of d.lead_stages.entries()) {
    const field = `lead_stages[${i}].disqualification_reason_code`
    if (m.status === 'disqualified') {
      if (!m.disqualification_reason_code || !(await isActiveReasonCode(db, 'lead_disqualification', m.disqualification_reason_code))) errors.push({ field, message: msg('api.leads.neznamy_nebo_neaktivni_kod') })
    } else if (m.disqualification_reason_code) errors.push({ field, message: msg('api.import.duvod_jen_u_diskvalifikace') })
  }
  errors.push(...(await customFieldErrors(db, d.custom_fields)))
  for (const object of ['contacts', 'leads'] as const) {
    twice((d.preferred_locale[object]?.value_map ?? []).map((v) => v.source_value), (i) => `preferred_locale.${object}.value_map[${i}].source_value`)
  }
  try {
    await requireActiveUsers(db, d.owners.map((m, i) => ({ field: `owners[${i}].user_id`, id: m.user_id })))
  } catch (e) {
    if (!(e instanceof ProblemError) || !e.errors) throw e
    errors.push(...e.errors)
  }
  return errors
}

// Mapování vlastních polí (ADR-204). Cílové pole existuje a je aktivní, každé cílové pole má nejvýš jeden zdroj, value_map
// jen u číselníků s kódy aktivních voleb a hodnotou zdroje nejvýš jednou.
async function customFieldErrors(db: Db | Tx, items: CustomFieldMapping[]): Promise<FieldError[]> {
  const errors: FieldError[] = []
  const defs = await loadCustomFields(db)
  const seen = new Set<string>()
  items.forEach((m, i) => {
    const at = `custom_fields[${i}]`
    const entity = CUSTOM_TARGET[m.object]
    const d = defs.find((x) => x.entity === entity && x.key === m.field_key)
    if (!d || d.status !== 'active') return void errors.push({ field: `${at}.field_key`, message: msg('api.import.cilove_pole_neexistuje') })
    const target = `${entity}\u0000${m.field_key}`
    if (seen.has(target)) errors.push({ field: `${at}.field_key`, message: msg('api.import.mapovani_zdvojene') })
    seen.add(target)
    const picklist = d.type === 'picklist' || d.type === 'multi_picklist'
    if (m.value_map?.length && !picklist) return void errors.push({ field: `${at}.value_map`, message: msg('api.import.mapa_hodnot_jen_u_ciselniku') })
    const values = new Set<string>()
    for (const [j, v] of (m.value_map ?? []).entries()) {
      if (values.has(v.source_value)) errors.push({ field: `${at}.value_map[${j}].source_value`, message: msg('api.import.mapovani_zdvojene') })
      values.add(v.source_value)
      if (!d.options.some((o) => o.code === v.code && o.active)) errors.push({ field: `${at}.value_map[${j}].code`, message: msg('api.custom_fields.volba_neni_aktivni', { codes: [v.code] }) })
    }
  })
  return errors
}

function localeMappings(b: Partial<LocaleMappings> | undefined, source: string): LocaleMappings {
  const def = defaultLocaleMappings(source)
  const one = (m: LocaleMapping | undefined, fallback: LocaleMapping): LocaleMapping => {
    if (m === undefined) return fallback
    if (m === null) return null
    return { source_property: m.source_property, ...(m.value_map?.length ? { value_map: m.value_map.map((v) => ({ source_value: v.source_value, locale: v.locale })) } : {}) }
  }
  return b === undefined ? def : { contacts: one(b.contacts, def.contacts), leads: one(b.leads, def.leads) }
}

// JSON se seřazenými klíči. jsonb pořadí klíčů objektu nezachovává, porovnání podle JSON.stringify by hlásilo změnu i bez ní.
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(',')}}`
  return JSON.stringify(v)
}

export async function replaceMapping(ctx: RequestContext, source: string) {
  const tx = ctx.db as Tx
  const current = await loadMapping(tx, source, true)
  if (current.version > 0) {
    if (ctx.ifMatch === null) throw problems.preconditionRequired()
    requireVersion(ctx.ifMatch, current.version)
  }
  const b = ctx.body as MappingDocument
  const document: MappingDocument = {
    deal_stages: b.deal_stages.map((m) => ({ source_pipeline_id: m.source_pipeline_id, source_stage_id: m.source_stage_id, stage_id: m.stage_id })),
    lead_stages: b.lead_stages.map((m) => ({ source_pipeline_id: m.source_pipeline_id, source_stage_id: m.source_stage_id, status: m.status, disqualification_reason_code: m.disqualification_reason_code ?? null })),
    owners: b.owners.map((m) => ({ source_owner_id: m.source_owner_id, user_id: m.user_id })),
    ico_property: b.ico_property,
    custom_fields: (b.custom_fields ?? []).map((m) => ({ object: m.object, source_property: m.source_property, field_key: m.field_key, ...(m.value_map?.length ? { value_map: m.value_map.map((v) => ({ source_value: v.source_value, code: v.code })) } : {}) })),
    // Neuvedené mapování jazyka je výchozí hodnota zdroje a uloží se výslovně, pozdější změna výchozí hodnoty uložené nemění.
    preferred_locale: localeMappings(b.preferred_locale, source),
  }
  const errors = await validate(tx, document)
  if (errors.length) throw problems.validation(errors)
  const version = current.version + 1
  const now = new Date()
  await tx
    .insertInto('import.mappings')
    .values({ source, version, document: JSON.stringify(document), changed_by: ctx.principal.id, changed_at: now })
    .onConflict((oc) => oc.column('source').doUpdateSet({ version, document: JSON.stringify(document), changed_by: ctx.principal.id, changed_at: now }))
    .execute()
  const changed = (Object.keys(document) as (keyof MappingDocument)[]).filter((k) => canonical(document[k]) !== canonical(current.document[k]))
  // Audit nese jen názvy změněných částí mapování a verzi, ne hodnoty (ADR-143).
  await writeAudit(tx, { actorType: 'user', actorId: ctx.principal.id, action: 'import.mapping_replaced', entityType: 'import_mapping', entityId: source, changedFields: changed, reason: `version:${version}`, correlationId: ctx.correlationId })
  const stored: StoredMapping = { version, document, changedBy: ctx.principal.id, changedAt: now }
  return { status: 200, body: toMapping(source, stored), headers: { ETag: etag(version) } }
}
