import type { CustomField, CustomFieldEntity, ImportCustomFieldMapping, ImportLeadStageMapping, ImportLocaleMapping, ImportMapping, ImportMappingWrite, ImportObject, ImportRun, ImportRunCreate, ImportRunScope, ImportSourceCatalog, Pipeline } from '../../api/types'

// Pravidla obrazovek importu (ADR-143, ADR-146, ADR-147). Úplnost mapování počítá stejně jako kontrola před během v API,
// aby UI upozornilo na nemapované položky dřív, než je ohlásí zkušební běh nebo než zastaví ostrý běh.

export const IMPORT_OBJECTS: ImportObject[] = ['accounts', 'contacts', 'leads', 'deals', 'activities', 'tasks']
export type LeadStatus = ImportLeadStageMapping['status']
export const LEAD_STATUSES: LeadStatus[] = ['new', 'contacted', 'qualified', 'disqualified']

// Klíč položky zdroje: pipeline a fáze. Fáze se stejným id může být ve více pipeline.
export const sourceKey = (pipelineId: string, stageId: string) => `${pipelineId}\u0000${stageId}`

// Mapování vlastností zdroje na vlastní pole (ADR-204). valueMap je hodnota zdroje na kód volby číselníku.
export type CustomObject = ImportCustomFieldMapping['object']
export const CUSTOM_OBJECTS: CustomObject[] = ['accounts', 'contacts', 'leads', 'deals']
export const CUSTOM_OBJECT_ENTITY: Record<CustomObject, CustomFieldEntity> = { accounts: 'account', contacts: 'contact', leads: 'lead', deals: 'deal' }
export type CustomMappingDraft = { object: CustomObject; property: string; field: string; valueMap: Record<string, string> }

// Jazyk komunikace kontaktů a leadů (ADR-253). Prázdná vlastnost znamená nemapovat, valueMap převádí hodnoty zdroje na kód.
export const LOCALE_OBJECTS = ['contacts', 'leads'] as const
export type LocaleObject = (typeof LOCALE_OBJECTS)[number]
export type LocaleMappingDraft = { property: string; valueMap: { source: string; locale: string }[] }
export const LOCALE_PATTERN = /^[a-z]{2,3}(-[A-Z]{2})?$/
export const PROPERTY_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,99}$/

export type MappingDraft = {
  deals: Record<string, string>
  leads: Record<string, { status: LeadStatus; reason: string | null }>
  owners: Record<string, string>
  ico: string
  custom: CustomMappingDraft[]
  locale: Record<LocaleObject, LocaleMappingDraft>
}

const localeDraft = (m: ImportLocaleMapping | undefined): LocaleMappingDraft => ({ property: m?.source_property ?? '', valueMap: (m?.value_map ?? []).map((v) => ({ source: v.source_value, locale: v.locale })) })

export function toDraft(m: ImportMapping): MappingDraft {
  return {
    deals: Object.fromEntries(m.deal_stages.map((x) => [sourceKey(x.source_pipeline_id, x.source_stage_id), x.stage_id])),
    leads: Object.fromEntries(m.lead_stages.map((x) => [sourceKey(x.source_pipeline_id, x.source_stage_id), { status: x.status, reason: x.disqualification_reason_code ?? null }])),
    owners: Object.fromEntries(m.owners.map((x) => [x.source_owner_id, x.user_id])),
    ico: m.ico_property ?? '',
    custom: (m.custom_fields ?? []).map((c) => ({ object: c.object, property: c.source_property, field: c.field_key, valueMap: Object.fromEntries((c.value_map ?? []).map((v) => [v.source_value, v.code])) })),
    locale: { contacts: localeDraft(m.preferred_locale?.contacts), leads: localeDraft(m.preferred_locale?.leads) },
  }
}

// Mapování jazyka se ukládá vždy výslovně, prázdná vlastnost je null (nemapovat). Neúplné řádky mapy hodnot se neukládají.
function localeWrite(d: LocaleMappingDraft): ImportLocaleMapping {
  const property = d.property.trim()
  if (!property) return null
  const valueMap = d.valueMap.filter((v) => v.source.trim() && v.locale.trim()).map((v) => ({ source_value: v.source.trim(), locale: v.locale.trim() }))
  return { source_property: property, ...(valueMap.length ? { value_map: valueMap } : {}) }
}

// Chyby mapování jazyka se stejnými cestami jako API (ADR-253): platný název vlastnosti, kód jazyka BCP 47 a hodnota zdroje nejvýš jednou.
export function localeMappingErrors(d: MappingDraft): Map<string, string> {
  const errors = new Map<string, string>()
  for (const object of LOCALE_OBJECTS) {
    const m = d.locale[object]
    const at = `preferred_locale.${object}`
    if (m.property.trim() && !PROPERTY_PATTERN.test(m.property.trim())) errors.set(`${at}.source_property`, 'import.locale_property_invalid')
    const seen = new Set<string>()
    m.valueMap.forEach((v, i) => {
      if (!v.source.trim() || !v.locale.trim()) return
      if (!LOCALE_PATTERN.test(v.locale.trim())) errors.set(`${at}.value_map[${i}].locale`, 'import.locale_code_invalid')
      if (seen.has(v.source.trim())) errors.set(`${at}.value_map[${i}].source_value`, 'import.locale_value_twice')
      seen.add(v.source.trim())
    })
  }
  return errors
}

const split = (k: string) => {
  const [p, s] = k.split('\u0000') as [string, string]
  return { source_pipeline_id: p, source_stage_id: s }
}

// Celé mapování k uložení. Položky, které ve zdroji už nejsou, zůstávají, aby uložení nic neztratilo.
export function toWrite(d: MappingDraft): ImportMappingWrite {
  return {
    deal_stages: Object.entries(d.deals).map(([k, stage_id]) => ({ ...split(k), stage_id })),
    lead_stages: Object.entries(d.leads).map(([k, v]) => ({ ...split(k), status: v.status, ...(v.status === 'disqualified' ? { disqualification_reason_code: v.reason } : {}) })),
    owners: Object.entries(d.owners).map(([source_owner_id, user_id]) => ({ source_owner_id, user_id })),
    ico_property: d.ico.trim() || null,
    custom_fields: d.custom
      .filter((c) => c.property && c.field)
      .map((c) => {
        const valueMap = Object.entries(c.valueMap).filter(([, code]) => code).map(([source_value, code]) => ({ source_value, code }))
        return { object: c.object, source_property: c.property, field_key: c.field, ...(valueMap.length ? { value_map: valueMap } : {}) }
      }),
    preferred_locale: { contacts: localeWrite(d.locale.contacts), leads: localeWrite(d.locale.leads) },
  }
}

// Chyby mapování vlastních polí se stejnými cestami jako API (ADR-204): cílové pole musí existovat a být aktivní, každé
// cílové pole má nejvýš jeden zdroj a mapa hodnot je jen u číselníku s aktivními volbami. Rozpracovaný řádek bez vlastnosti
// nebo pole se neukládá, proto chybu nemá.
export function customMappingErrors(d: MappingDraft, fields: Partial<Record<CustomFieldEntity, CustomField[]>>): Map<string, string> {
  const errors = new Map<string, string>()
  const seen = new Set<string>()
  d.custom.forEach((c, i) => {
    if (!c.property || !c.field) return
    const entity = CUSTOM_OBJECT_ENTITY[c.object]
    const f = fields[entity]?.find((x) => x.key === c.field)
    const at = `custom_fields[${i}]`
    if (!f || f.status !== 'active') return void errors.set(`${at}.field_key`, 'import.custom_field_unknown')
    if (seen.has(`${entity}:${c.field}`)) errors.set(`${at}.field_key`, 'import.custom_field_twice')
    seen.add(`${entity}:${c.field}`)
    const codes = Object.values(c.valueMap).filter(Boolean)
    if (codes.length && f.type !== 'picklist' && f.type !== 'multi_picklist') errors.set(`${at}.value_map`, 'import.custom_value_map_picklist')
    else if (codes.some((code) => !f.options.some((o) => o.code === code && o.active))) errors.set(`${at}.value_map`, 'import.custom_value_map_inactive')
  })
  return errors
}

export const sameDraft = (a: MappingDraft, b: MappingDraft) => JSON.stringify(toWrite(a)) === JSON.stringify(toWrite(b))

// Otevřené nearchivované fáze CRM, do kterých smí import založit obchod. Fáze s branou je povolená (ADR-147).
export function targetStages(pipelines: Pipeline[]) {
  return pipelines.flatMap((p) => p.stages.filter((s) => !s.is_won && !s.is_lost && !s.archived).sort((a, b) => a.order - b.order).map((s) => ({ pipeline: p, stage: s })))
}

// Nemapované položky, které by ostrý běh zastavily: otevřené fáze obchodů a fáze leadů v nearchivovaných pipeline
// (kontrola před během v API) a vlastníci zdroje bez uživatele. Nemapovaný vlastník zastaví běh jen bez výchozího vlastníka.
export function unmapped(catalog: ImportSourceCatalog, d: MappingDraft) {
  const deals = catalog.deal_pipelines
    .filter((p) => !p.archived)
    .flatMap((p) => p.stages.filter((s) => !s.archived && s.closed !== true && !d.deals[sourceKey(p.id, s.id)]))
  const leads = catalog.lead_pipelines.filter((p) => !p.archived).flatMap((p) => p.stages.filter((s) => !s.archived && !d.leads[sourceKey(p.id, s.id)]))
  const owners = catalog.owners.filter((o) => !d.owners[o.id])
  return { deals: deals.length, leads: leads.length, owners: owners.length }
}

// Diskvalifikace z importu potřebuje kód důvodu (ADR-47). Bez něj by uložení vrátilo 422.
export const missingReasons = (d: MappingDraft) => Object.values(d.leads).filter((v) => v.status === 'disqualified' && !v.reason).length

// Výchozí začátek aktivit podle ADR-146: dnešek před 24 měsíci, stejně jako v API. Den, který v měsíci chybí, se zkrátí.
export function activitiesDefault(today: string): string {
  const [y, m, d] = today.split('-').map(Number) as [number, number, number]
  const last = new Date(Date.UTC(y - 2, m, 0)).getUTCDate()
  return new Date(Date.UTC(y - 2, m - 1, Math.min(d, last))).toISOString().slice(0, 10)
}

// Tělo createImportRun. Generované typy berou pole s výchozí hodnotou v kontraktu jako povinná, v požadavku ale
// povinná nejsou a výchozí hodnotu doplní API (ImportRunCreate, ImportRunScope).
export type ImportRunRequest = Omit<ImportRunCreate, 'scope' | 'default_phone_prefix'> & { scope?: Partial<ImportRunScope>; default_phone_prefix?: string }

export type DryRunForm = { objects: ImportObject[]; since: string; defaultSince: string; ownerId: string | null; prefix: string }

// Zkušební běh posílá jen to, co se liší od výchozího rozsahu, výchozí hodnoty doplní API (ADR-146).
export function dryRunBody(source: ImportRunCreate['source'], f: DryRunForm): ImportRunRequest {
  const objects = IMPORT_OBJECTS.filter((o) => f.objects.includes(o))
  const scope: Partial<ImportRunScope> = {
    ...(objects.length < IMPORT_OBJECTS.length ? { objects } : {}),
    ...(f.since !== f.defaultSince ? { activities_since: f.since } : {}),
  }
  return {
    source,
    mode: 'dry_run',
    ...(Object.keys(scope).length ? { scope } : {}),
    ...(f.ownerId ? { default_owner_id: f.ownerId } : {}),
    ...(f.prefix !== '+420' ? { default_phone_prefix: f.prefix } : {}),
  }
}

export const isActive = (run: Pick<ImportRun, 'status'>) => run.status === 'queued' || run.status === 'running'

// Dotazování na stav běhu: první půlminutu po sekundě, pak řidčeji až po 10 sekundách. Ukončený běh se nedotazuje.
// React Query dotazování zastaví při opuštění obrazovky a ve skryté kartě prohlížeče.
export function pollInterval(run: Pick<ImportRun, 'status'> | undefined, updates: number): number | false {
  if (!run || !isActive(run)) return false
  if (updates < 30) return 1000
  if (updates < 60) return 3000
  return 10_000
}
