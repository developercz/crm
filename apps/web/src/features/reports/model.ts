import type { ReportCatalog, ReportCatalogField, ReportDefinition, ReportDisplay, ReportEntity, ReportFilter } from '../../api/types'

// Rozepsaná definice reportu v editoru (R3) a její převod na ReportDefinition z kontraktu (ADR-183, ADR-184, ADR-187).
// Editor hlídá stejná pravidla jako API, aby uživatel chybu viděl hned u pole. O platnosti ale rozhoduje API a jeho
// odpověď 422 se zobrazí u stejných polí, protože cesty chyb (definition.filters.0.value) jsou společné.

export type Kind = ReportDefinition['kind']
export type Period = 'day' | 'week' | 'month' | 'quarter' | 'year'
export type Fn = 'count' | 'sum' | 'avg' | 'min' | 'max'
export type Operator = ReportFilter['operator']
export type CatalogEntity = ReportCatalog['entities'][number]

// Filtr v editoru. value je hodnota ve tvaru API, text je rozepsaný vstup čísla nebo částky, který se čte až podle jazyka.
export type FilterDraft = { field: string; refField: string | null; operator: Operator | null; value: unknown; text?: string | [string, string] }
export type SortDraft = { by: { field: string } | { aggregate: number }; direction: 'asc' | 'desc' }
// Období je filtr in_period nad polem data, relativní (unit, offset), nebo pevné od a do (range, ADR-195). V definici je
// to poslední filtr, editor ho ukazuje zvlášť.
export type PeriodDraft = { field: string; unit: Period; offset: number; range?: { from: string; to: string } | null }
export type Draft = {
  entity: ReportEntity | null
  kind: Kind
  columns: string[]
  groupings: { field: string; period: Period | null }[]
  aggregates: { function: Fn; field: string | null }[]
  filters: FilterDraft[]
  period: PeriodDraft | null
  sort: SortDraft[]
  limit: number | null
  currencyMode: 'legal_entity' | 'group'
  // Zobrazení výsledku (ADR-189), null je tabulka.
  display: ReportDisplay | null
}

export const MAX_GROUPINGS = 2
export const MAX_AGGREGATES = 10
export const MAX_FILTERS = 20
export const MAX_COLUMNS = 30
export const MAX_SORT = 3
export const PERSONAL_OPERATORS: Operator[] = ['is_empty', 'is_not_empty']
export const NO_VALUE: Operator[] = ['is_empty', 'is_not_empty', 'is_current_user']
const LIST: Operator[] = ['in', 'not_in']
// Firmu, kontakt, lead a obchod jde ve filtru vybrat hledáním (ADR-192), definice uloží jen id. Aktivity a úkoly hledání
// nemají, filtrují se jako prázdné a vyplněné, nebo přes odkaz.
export const PICKABLE_REFS = ['account', 'contact', 'lead', 'deal'] as const
export type PickableRef = (typeof PICKABLE_REFS)[number]
const UNPICKABLE_REFS = ['activity', 'task']
const RECORD_OPERATORS: Operator[] = ['eq', 'ne', 'in', 'not_in', 'is_empty', 'is_not_empty']
export const isPickable = (f: Pick<ReportCatalogField, 'type' | 'ref'> | undefined): boolean => f?.type === 'ref' && (PICKABLE_REFS as readonly string[]).includes(f.ref ?? '')

export const emptyDraft = (): Draft => ({ entity: null, kind: 'summary', columns: [], groupings: [], aggregates: [{ function: 'count', field: null }], filters: [], period: null, sort: [], limit: null, currencyMode: 'legal_entity', display: null })

export const isDated = (f: Pick<ReportCatalogField, 'type'> | undefined) => f?.type === 'date' || f?.type === 'datetime'
export const entityOf = (catalog: ReportCatalog | undefined, entity: string | null) => catalog?.entities.find((e) => e.entity === entity)
export const fieldOf = (e: CatalogEntity | undefined, key: string | null | undefined) => e?.fields.find((f) => f.key === key)

// Pole, ke kterému se filtr vztahuje: přímo pole entity, nebo pole odkazované entity přes odkaz.
export function filterField(catalog: ReportCatalog | undefined, entity: CatalogEntity | undefined, f: Pick<FilterDraft, 'field' | 'refField'>): ReportCatalogField | undefined {
  const via = fieldOf(entity, f.field)
  if (!f.refField) return via
  if (!via?.filter_through || !via.ref) return undefined
  return fieldOf(entityOf(catalog, via.ref), f.refField)
}

// Operátory, které editor u pole nabídne. Osobní údaj přes odkaz jen prázdný a vyplněný (ADR-187), odkaz na záznam
// bez výběru záznamu také jen prázdný a vyplněný.
export function operatorsFor(field: ReportCatalogField | undefined, viaRef: boolean): Operator[] {
  if (!field) return []
  const ops = field.operators as Operator[]
  if (viaRef && field.personal) return ops.filter((o) => PERSONAL_OPERATORS.includes(o))
  if (field.type === 'ref' && UNPICKABLE_REFS.includes(field.ref ?? '')) return ops.filter((o) => PERSONAL_OPERATORS.includes(o))
  if (isPickable(field)) return ops.filter((o) => RECORD_OPERATORS.includes(o))
  return ops
}

// Odkazy, přes které jde filtrovat (filter_through v katalogu), s polem odkazované entity, které nabídnout. id odkazované
// entity se nenabízí, protože podmínka nad ním je totéž jako podmínka nad odkazem.
export function refOptions(catalog: ReportCatalog | undefined, entity: CatalogEntity | undefined) {
  return (entity?.fields ?? [])
    .filter((f) => f.filter_through && f.ref)
    .map((via) => {
      const target = entityOf(catalog, via.ref!)
      return { via, target: via.ref as ReportEntity, fields: (target?.fields ?? []).filter((f) => f.key !== 'id' && operatorsFor(f, true).length) }
    })
    .filter((o) => o.fields.length)
}

export type Parse = (input: string) => string | null

// Hodnota filtru ve tvaru API, nebo undefined, když chybí nebo je neplatná.
export function filterValue(field: ReportCatalogField | undefined, f: FilterDraft, parse: Parse): unknown {
  if (!field || !f.operator || NO_VALUE.includes(f.operator)) return undefined
  if (field.type === 'number' || field.type === 'money') {
    if (f.operator === 'between') {
      const [a, b] = Array.isArray(f.text) ? f.text : ['', '']
      const pa = parse(a)
      const pb = parse(b)
      return pa !== null && pb !== null ? [pa, pb] : undefined
    }
    return typeof f.text === 'string' ? (parse(f.text) ?? undefined) : undefined
  }
  const v = f.value
  if (v === undefined || v === null || v === '') return undefined
  if (LIST.includes(f.operator)) return Array.isArray(v) && v.length ? v : undefined
  if (f.operator === 'between') return Array.isArray(v) && v.length === 2 && v[0] && v[1] ? v : undefined
  return v
}

export function toDefinition(d: Draft, catalog: ReportCatalog | undefined, parse: Parse): ReportDefinition {
  const entity = entityOf(catalog, d.entity)
  const filters: ReportFilter[] = d.filters.map((f) => {
    const field = filterField(catalog, entity, f)
    const value = filterValue(field, f, parse)
    return { field: f.field, ...(f.refField ? { ref_field: f.refField } : {}), operator: (f.operator ?? 'eq') as Operator, ...(value !== undefined ? { value: value as ReportFilter['value'] } : {}) }
  })
  if (d.period) filters.push({ field: d.period.field, operator: 'in_period', value: d.period.range ? { from: d.period.range.from, to: d.period.range.to } : { unit: d.period.unit, offset: d.period.offset } })
  const tabular = d.kind === 'tabular'
  return {
    entity: d.entity!,
    kind: d.kind,
    ...(tabular ? { columns: d.columns } : {}),
    ...(filters.length ? { filters } : {}),
    ...(!tabular && d.groupings.length ? { groupings: d.groupings.map((g) => ({ field: g.field, ...(g.period ? { period: g.period } : {}) })) } : {}),
    ...(d.aggregates.length ? { aggregates: d.aggregates.map((a) => ({ function: a.function, ...(a.function !== 'count' && a.field ? { field: a.field } : {}) })) } : {}),
    ...(d.sort.length ? { sort: d.sort.map((s) => ({ ...('field' in s.by ? { field: s.by.field } : { aggregate: s.by.aggregate }), direction: s.direction })) } : {}),
    ...(d.limit ? { limit: d.limit } : {}),
    currency_mode: d.currencyMode,
    ...(d.display && d.display.type !== 'table' ? { display: d.display } : {}),
  }
}

export function fromDefinition(def: ReportDefinition, catalog: ReportCatalog | undefined, decimalInput: (v: string) => string): Draft {
  const all = def.filters ?? []
  const entity = entityOf(catalog, def.entity)
  const numeric = (f: ReportFilter) => {
    const t = filterField(catalog, entity, { field: f.field, refField: f.ref_field ?? null })?.type
    return t === 'number' || t === 'money'
  }
  // Poslední relativní období nad polem entity je Období editoru, ostatní filtry zůstávají v seznamu.
  const pi = all.map((f, i) => (f.operator === 'in_period' && !f.ref_field ? i : -1)).filter((i) => i >= 0).at(-1)
  const period = pi === undefined ? null : (() => {
    const p = all[pi]!
    const v = p.value as { unit: Period; offset: number } | { from: string; to: string }
    if ('from' in v) return { field: p.field, unit: 'month' as Period, offset: 0, range: { from: v.from, to: v.to } }
    return { field: p.field, unit: v.unit, offset: v.offset }
  })()
  const text = (v: unknown): FilterDraft['text'] => (Array.isArray(v) && v.length === 2 ? [decimalInput(String(v[0])), decimalInput(String(v[1]))] : v === undefined ? '' : decimalInput(String(v)))
  return {
    entity: def.entity,
    kind: def.kind,
    columns: def.columns ?? [],
    groupings: (def.groupings ?? []).map((g) => ({ field: g.field, period: (g.period ?? null) as Period | null })),
    aggregates: (def.aggregates ?? []).map((a) => ({ function: a.function as Fn, field: a.field ?? null })),
    filters: all
      .filter((_, i) => i !== pi)
      .map((f) => ({ field: f.field, refField: f.ref_field ?? null, operator: f.operator, value: f.value, ...(numeric(f) && f.value !== undefined ? { text: text(f.value) } : {}) })),
    period,
    sort: (def.sort ?? []).map((s) => ({ by: s.field !== undefined ? { field: s.field } : { aggregate: s.aggregate! }, direction: s.direction })),
    limit: def.limit ?? null,
    currencyMode: def.currency_mode ?? 'legal_entity',
    display: def.display && def.display.type !== 'table' ? def.display : null,
  }
}

// Chyby editoru jako klíče textů podle cesty v definici, stejné cesty vrací API v errors[].field.
export type DraftErrors = Record<string, { key: string; params?: Record<string, string | number> }>

export function validateDraft(d: Draft, catalog: ReportCatalog | undefined, parse: Parse, opts: { saved: boolean; maxRows: number }): DraftErrors {
  const errors: DraftErrors = {}
  const add = (path: string, key: string, params?: Record<string, string | number>) => {
    if (!(path in errors)) errors[path] = { key, ...(params ? { params } : {}) }
  }
  const entity = entityOf(catalog, d.entity)
  if (!entity) {
    add('definition.entity', 'reports.error_entity')
    return errors
  }
  if (d.kind === 'tabular' && !d.columns.length) add('definition.columns', 'api.reports.tabulka_bez_sloupcu')
  if (d.kind === 'summary' && !d.aggregates.length) add('definition.aggregates', 'api.reports.souhrn_bez_agregace')
  if (d.kind === 'summary') {
    const seen = new Set<string>()
    d.groupings.forEach((g, i) => {
      const f = fieldOf(entity, g.field)
      if (!f) return add(`definition.groupings.${i}.field`, 'reports.error_field')
      if (isDated(f) && !g.period) add(`definition.groupings.${i}.period`, 'api.reports.obdobi_povinne')
      const k = `${g.field}:${g.period ?? ''}`
      if (seen.has(k)) add(`definition.groupings.${i}`, 'api.reports.seskupeni_dvakrat')
      seen.add(k)
    })
  }
  d.aggregates.forEach((a, i) => {
    if (a.function === 'count') return
    const f = fieldOf(entity, a.field)
    if (!f) return add(`definition.aggregates.${i}.field`, 'api.reports.agregace_potrebuje_pole')
    if (!(f.aggregations as string[]).includes(a.function)) add(`definition.aggregates.${i}.function`, 'api.reports.agregace_nepovolena', { function: a.function })
  })
  d.filters.forEach((flt, i) => {
    const path = `definition.filters.${i}`
    const f = filterField(catalog, entity, flt)
    if (!f) return add(`${path}.field`, 'reports.error_field')
    if (!flt.operator || !operatorsFor(f, !!flt.refField).includes(flt.operator)) return add(`${path}.operator`, 'reports.error_operator')
    if (NO_VALUE.includes(flt.operator)) return
    if (filterValue(f, flt, parse) === undefined) return add(`${path}.value`, f.type === 'number' || f.type === 'money' ? 'reports.error_number' : 'api.reports.hodnota_chybi')
    if (flt.operator === 'between') {
      const v = filterValue(f, flt, parse) as [string, string]
      const bad = f.type === 'number' || f.type === 'money' ? Number(v[0]) > Number(v[1]) : v[0] > v[1]
      if (bad) add(`${path}.value`, 'reports.error_between')
    }
    if (opts.saved && f.personal && !flt.refField) add(`${path}.value`, 'api.reports.osobni_udaj_ve_filtru')
  })
  if (d.period && !isDated(fieldOf(entity, d.period.field))) add(`definition.filters.${d.filters.length}.field`, 'reports.error_field')
  if (d.period?.range) {
    const r = d.period.range
    const day = /^\d{4}-\d{2}-\d{2}$/
    if (!day.test(r.from) || !day.test(r.to)) add(`definition.filters.${d.filters.length}.value`, 'api.reports.hodnota_neplatna')
    else if (r.from > r.to) add(`definition.filters.${d.filters.length}.value`, 'api.reports.obdobi_od_do')
  }
  d.sort.forEach((s, i) => {
    const path = `definition.sort.${i}`
    if ('aggregate' in s.by) {
      if (d.kind === 'tabular' || s.by.aggregate >= d.aggregates.length) add(`${path}.aggregate`, 'api.reports.razeni_neznama_agregace')
    } else if (d.kind === 'summary' && !d.groupings.some((g) => 'field' in s.by && g.field === s.by.field)) add(`${path}.field`, 'api.reports.razeni_mimo_seskupeni')
    else if (!fieldOf(entity, s.by.field)) add(`${path}.field`, 'reports.error_field')
  })
  if (d.limit !== null && (!Number.isInteger(d.limit) || d.limit < 1 || d.limit > opts.maxRows)) add('definition.limit', 'reports.error_limit', { max: opts.maxRows })
  for (const [path, key] of Object.entries(displayErrors(d))) add(path, key)
  return errors
}

// Zobrazení podle tvaru souhrnu, stejná pravidla jako API (ADR-189). Vrací cestu chyby a klíč textu.
export function displayErrors(d: Pick<Draft, 'kind' | 'groupings' | 'aggregates' | 'display'>): Record<string, string> {
  const out: Record<string, string> = {}
  const v = d.display
  if (!v || v.type === 'table') return out
  const n = d.groupings.length
  const path = 'definition.display.type'
  if (d.kind !== 'summary') out[path] = 'api.reports.graf_jen_u_souhrnu'
  else if ((v.type === 'bar' || v.type === 'line') && (n < 1 || n > 2)) out[path] = 'api.reports.graf_jedna_nebo_dve_urovne'
  else if ((v.type === 'pie' || v.type === 'donut') && n !== 1) out[path] = 'api.reports.graf_jedna_uroven'
  else if (v.type === 'metric' && n !== 0) out[path] = 'api.reports.graf_cislo_bez_seskupeni'
  else if (v.type === 'line' && !d.groupings[0]!.period) out[path] = 'api.reports.graf_casova_rada'
  if ((v.aggregate ?? 0) >= Math.max(1, d.aggregates.length)) out['definition.display.aggregate'] = 'api.reports.graf_neznamy_vypocet'
  if (v.stacked && !(v.type === 'bar' && n === 2)) out['definition.display.stacked'] = 'api.reports.graf_skladany'
  return out
}

// Zobrazení, která dávají smysl pro aktuální tvar definice. Editor nabídne jen je.
export function displayOptions(d: Pick<Draft, 'kind' | 'groupings'>): ReportDisplay['type'][] {
  if (d.kind !== 'summary') return ['table']
  const n = d.groupings.length
  if (n === 0) return ['table', 'metric']
  const line = d.groupings[0]!.period ? (['line'] as const) : []
  if (n === 1) return ['table', 'bar', ...line, 'pie', 'donut']
  return ['table', 'bar', ...line]
}

// Definice potřebuje přepočet měn, když některý výpočet sčítá nebo průměruje částku.
export const usesMoney = (d: Draft, entity: CatalogEntity | undefined) => d.aggregates.some((a) => a.function !== 'count' && fieldOf(entity, a.field)?.type === 'money')

// Při změně entity nebo typu se vyčistí, co k nové volbě nepatří.
export function withKind(d: Draft, kind: Kind, catalog: ReportCatalog | undefined): Draft {
  const first = entityOf(catalog, d.entity)?.fields.find((f) => f.key !== 'id')?.key
  return { ...d, kind, sort: [], display: null, ...(kind === 'tabular' ? { groupings: [], aggregates: [], columns: d.columns.length ? d.columns : first ? [first] : [] } : { columns: [], aggregates: d.aggregates.length ? d.aggregates : [{ function: 'count', field: null }] }) }
}
export function withEntity(d: Draft, entity: ReportEntity, catalog: ReportCatalog | undefined): Draft {
  const e = entityOf(catalog, entity)
  // Nová tabulka začne prvním polem, které není id, aby náhled hned něco ukázal.
  const first = e?.fields.find((f) => f.key !== 'id')?.key
  return { ...emptyDraft(), entity, kind: d.kind, ...(d.kind === 'tabular' ? { columns: first ? [first] : [], aggregates: [] } : {}) }
}

// Chyby zobrazené u polí editoru: chyby editoru jako klíče textů, chyby z odpovědi 422 jako přeložené texty API.
export type ShownErrors = Record<string, { key: string; params?: Record<string, string | number> } | string>
