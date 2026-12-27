import type { RequestContext } from '../../platform/modules.js'
import { msg, problems, type FieldError } from '../../platform/problem.js'
import type { CatalogEntity, CatalogField, ReportCatalog, ReportOperator } from '../../platform/reports.js'

// Definice reportu jako data (ADR-183). Tvar hlídá schéma kontraktu, tento soubor hlídá význam: pole z katalogu,
// operátory a agregace podle typu, oprávnění polí a osobní údaje v uložené definici (ADR-186).

// ref_field: filtr přes odkaz, podmínka nad polem odkazované entity (ADR-187).
export type ReportFilter = { field: string; ref_field?: string; operator: ReportOperator; value?: unknown }
export type ReportGrouping = { field: string; period?: 'day' | 'week' | 'month' | 'quarter' | 'year' }
export type ReportAggregate = { function: 'count' | 'sum' | 'avg' | 'min' | 'max'; field?: string }
export type ReportSort = { field?: string; aggregate?: number; direction: 'asc' | 'desc' }
// Zobrazení výsledku jako součást definice (ADR-189). Definice bez display je tabulka.
export type ReportDisplay = { type: 'table' | 'bar' | 'line' | 'pie' | 'donut' | 'metric'; stacked?: boolean; aggregate?: number; compare?: 'previous_period' }
export type Definition = {
  entity: string
  kind: 'tabular' | 'summary'
  columns?: string[]
  filters?: ReportFilter[]
  groupings?: ReportGrouping[]
  aggregates?: ReportAggregate[]
  sort?: ReportSort[]
  limit?: number
  currency_mode?: 'legal_entity' | 'group'
  display?: ReportDisplay
}

// fieldNames jsou názvy použitých polí pro audit, pole přes odkaz ve tvaru odkaz.pole (ADR-185 bod 7, ADR-187).
export type CheckedDefinition = { entity: CatalogEntity; def: Definition; filters: ReportFilter[]; fields: CatalogField[]; fieldNames: string[] }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DATE = /^\d{4}-\d{2}-\d{2}$/
const CODE = /^[a-z0-9_]{1,50}$/
const NO_VALUE: ReportOperator[] = ['is_empty', 'is_not_empty', 'is_current_user']
const LIST: ReportOperator[] = ['in', 'not_in']

const validDate = (v: unknown) => typeof v === 'string' && DATE.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v)
const validDateTime = (v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v) && /(Z|[+-]\d{2}:\d{2})$/.test(v) && !Number.isNaN(Date.parse(v))
const validNumber = (v: unknown) => (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && /^-?\d{1,15}(\.\d{1,6})?$/.test(v))

// Jedna skalární hodnota podle typu pole.
function scalarValid(f: CatalogField, v: unknown): boolean {
  switch (f.type) {
    case 'string':
      return typeof v === 'string'
    case 'enum':
    case 'multi_enum':
      return typeof v === 'string' && f.values!.includes(v)
    case 'boolean':
      return typeof v === 'boolean'
    case 'number':
    case 'money':
      return validNumber(v)
    case 'date':
      return validDate(v)
    case 'datetime':
      return validDateTime(v)
    case 'ref':
    case 'user':
      return typeof v === 'string' && (f.ref!.startsWith('reason:') ? CODE.test(v) : UUID.test(v))
  }
}

function valueValid(f: CatalogField, op: ReportOperator, v: unknown): boolean {
  if (LIST.includes(op)) return Array.isArray(v) && v.length > 0 && v.every((x) => scalarValid(f, x))
  if (op === 'between') return Array.isArray(v) && v.length === 2 && v.every((x) => scalarValid(f, x)) && compare(f, v[0], v[1]) <= 0
  if (op === 'in_team') return typeof v === 'string' && UUID.test(v)
  if (op === 'in_period') return typeof v === 'object' && v !== null && !Array.isArray(v) && (('unit' in v && 'offset' in v) || dateRangeValid(v))
  if (op === 'contains' || op === 'starts_with') return typeof v === 'string' && v.length > 0
  return scalarValid(f, v)
}

// Pevné období od a do včetně (ADR-195): platné kalendářní dny a od nejvýš do.
export function dateRangeValid(v: object): boolean {
  const r = v as { from?: unknown; to?: unknown }
  return validDate(r.from) && validDate(r.to) && String(r.from) <= String(r.to)
}

function compare(f: CatalogField, a: unknown, b: unknown): number {
  if (f.type === 'number' || f.type === 'money') return Number(a) - Number(b)
  if (f.type === 'datetime') return Date.parse(String(a)) - Date.parse(String(b))
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0
}

// Ověří definici a dodatečné filtry spuštění. Chybějící oprávnění vrací 403 se seznamem, chyby významu 422 s cestou pole.
// saved true znamená ukládanou definici, která nesmí nést hodnotu osobního údaje ve filtru (ADR-186).
export function checkDefinition(ctx: Pick<RequestContext, 'principal'>, catalog: ReportCatalog, def: Definition, extra: ReportFilter[], opts: { saved: boolean; path: string; extraPath: string }): CheckedDefinition {
  const entity = catalog.entities.get(def.entity)!
  const errors: FieldError[] = []
  const missing = new Set<string>()
  if (!ctx.principal.has(entity.permission)) missing.add(entity.permission)
  const used: CatalogField[] = []
  const at = (p: string) => `${opts.path}.${p}`
  const field = (key: string, path: string): CatalogField | null => {
    const f = entity.fields.get(key)
    if (!f) {
      errors.push({ field: path, message: msg('api.reports.pole_neexistuje', { field: key }) })
      return null
    }
    if (!ctx.principal.has(f.permission)) missing.add(f.permission)
    if (!used.includes(f)) used.push(f)
    return f
  }

  const columns = def.columns ?? []
  const groupings = def.groupings ?? []
  const aggregates = def.aggregates ?? []
  if (def.kind === 'tabular') {
    if (!columns.length) errors.push({ field: at('columns'), message: msg('api.reports.tabulka_bez_sloupcu') })
    if (groupings.length) errors.push({ field: at('groupings'), message: msg('api.reports.seskupeni_jen_u_souhrnu') })
  } else {
    if (columns.length) errors.push({ field: at('columns'), message: msg('api.reports.sloupce_jen_u_tabulky') })
    if (!aggregates.length) errors.push({ field: at('aggregates'), message: msg('api.reports.souhrn_bez_agregace') })
  }
  columns.forEach((c, i) => field(c, at(`columns.${i}`)))

  const seen = new Set<string>()
  groupings.forEach((g, i) => {
    const f = field(g.field, at(`groupings.${i}.field`))
    if (!f) return
    if (!f.groupable) errors.push({ field: at(`groupings.${i}.field`), message: msg('api.reports.pole_nejde_seskupit', { field: g.field }) })
    const dated = f.type === 'date' || f.type === 'datetime'
    if (dated && !g.period) errors.push({ field: at(`groupings.${i}.period`), message: msg('api.reports.obdobi_povinne') })
    if (!dated && g.period) errors.push({ field: at(`groupings.${i}.period`), message: msg('api.reports.obdobi_jen_u_data') })
    const key = `${g.field}:${g.period ?? ''}`
    if (seen.has(key)) errors.push({ field: at(`groupings.${i}`), message: msg('api.reports.seskupeni_dvakrat') })
    seen.add(key)
  })

  aggregates.forEach((a, i) => {
    if (a.function === 'count') {
      if (a.field !== undefined) errors.push({ field: at(`aggregates.${i}.field`), message: msg('api.reports.pocet_bez_pole') })
      return
    }
    if (a.field === undefined) {
      errors.push({ field: at(`aggregates.${i}.field`), message: msg('api.reports.agregace_potrebuje_pole') })
      return
    }
    const f = field(a.field, at(`aggregates.${i}.field`))
    if (f && !catalog.types.get(f.type)!.aggregations.includes(a.function)) errors.push({ field: at(`aggregates.${i}.function`), message: msg('api.reports.agregace_nepovolena', { function: a.function }) })
  })

  const refNames: string[] = []
  // Filtr přes odkaz (ADR-187): odkaz s filter_through, oprávnění entity odkazu a pole ref_field, operátor a hodnota podle
  // typu ref_field. Osobní údaj přes odkaz jen jako prázdný nebo vyplněný, i v náhledu a ve filtrech spuštění.
  const target = (flt: ReportFilter, path: string): CatalogField | null => {
    const via = field(flt.field, `${path}.field`)
    if (!via) return null
    if (!via.filterThrough) {
      errors.push({ field: `${path}.ref_field`, message: msg('api.reports.filtr_pres_odkaz_nepovolen', { field: flt.field }) })
      return null
    }
    const te = catalog.entities.get(via.ref!)!
    if (!ctx.principal.has(te.permission)) missing.add(te.permission)
    const tf = te.fields.get(flt.ref_field!)
    if (!tf) {
      errors.push({ field: `${path}.ref_field`, message: msg('api.reports.pole_neexistuje', { field: `${flt.field}.${flt.ref_field}` }) })
      return null
    }
    if (!ctx.principal.has(tf.permission)) missing.add(tf.permission)
    const name = `${flt.field}.${tf.key}`
    if (!refNames.includes(name)) refNames.push(name)
    return tf
  }
  const checkFilter = (flt: ReportFilter, path: string, saved: boolean) => {
    const f = flt.ref_field === undefined ? field(flt.field, `${path}.field`) : target(flt, path)
    if (!f) return
    if (flt.ref_field !== undefined && f.personal && !['is_empty', 'is_not_empty'].includes(flt.operator)) {
      errors.push({ field: `${path}.operator`, message: msg('api.reports.osobni_udaj_pres_odkaz') })
      return
    }
    if (!catalog.types.get(f.type)!.operators.includes(flt.operator)) {
      errors.push({ field: `${path}.operator`, message: msg('api.reports.operator_nepovolen', { operator: flt.operator }) })
      return
    }
    if (NO_VALUE.includes(flt.operator)) {
      if (flt.value !== undefined) errors.push({ field: `${path}.value`, message: msg('api.reports.hodnota_navic') })
      return
    }
    if (flt.value === undefined) errors.push({ field: `${path}.value`, message: msg('api.reports.hodnota_chybi') })
    else if (!valueValid(f, flt.operator, flt.value)) errors.push({ field: `${path}.value`, message: msg('api.reports.hodnota_neplatna') })
    else if (saved && f.personal) errors.push({ field: `${path}.value`, message: msg('api.reports.osobni_udaj_ve_filtru') })
  }
  for (const [i, flt] of (def.filters ?? []).entries()) checkFilter(flt, at(`filters.${i}`), opts.saved)
  extra.forEach((flt, i) => checkFilter(flt, `${opts.extraPath}.${i}`, false))

  const sorts = def.sort ?? []
  sorts.forEach((s, i) => {
    const path = at(`sort.${i}`)
    if ((s.field === undefined) === (s.aggregate === undefined)) {
      errors.push({ field: path, message: msg('api.reports.razeni_jedno_z') })
      return
    }
    if (s.aggregate !== undefined) {
      if (s.aggregate >= aggregates.length) errors.push({ field: `${path}.aggregate`, message: msg('api.reports.razeni_neznama_agregace') })
      if (def.kind === 'tabular') errors.push({ field: `${path}.aggregate`, message: msg('api.reports.razeni_mimo_seskupeni') })
      return
    }
    const f = field(s.field!, `${path}.field`)
    if (f && def.kind === 'summary' && !groupings.some((g) => g.field === s.field)) errors.push({ field: `${path}.field`, message: msg('api.reports.razeni_mimo_seskupeni') })
  })

  errors.push(...displayErrors(def, at))

  if (missing.size) throw problems.forbidden([...missing].sort())
  if (errors.length) throw problems.validation(errors)
  return { entity, def, filters: [...(def.filters ?? []), ...extra], fields: used, fieldNames: [...used.map((f) => f.key), ...refNames].sort() }
}

// Zobrazení musí sedět na tvar výsledku (ADR-189): graf jen nad souhrnem, sloupcový a čárový graf s jednou nebo dvěma
// úrovněmi, čárový s obdobím u první úrovně, koláč a prstenec s jednou úrovní a číslo s trendem bez seskupení.
export function displayErrors(def: Definition, at: (p: string) => string): FieldError[] {
  const d = def.display
  if (!d) return []
  const errors: FieldError[] = []
  const groupings = def.groupings ?? []
  const n = groupings.length
  const type = d.type
  if (type !== 'table') {
    if (def.kind !== 'summary') errors.push({ field: at('display.type'), message: msg('api.reports.graf_jen_u_souhrnu') })
    else if ((type === 'bar' || type === 'line') && (n < 1 || n > 2)) errors.push({ field: at('display.type'), message: msg('api.reports.graf_jedna_nebo_dve_urovne') })
    else if ((type === 'pie' || type === 'donut') && n !== 1) errors.push({ field: at('display.type'), message: msg('api.reports.graf_jedna_uroven') })
    else if (type === 'metric' && n !== 0) errors.push({ field: at('display.type'), message: msg('api.reports.graf_cislo_bez_seskupeni') })
    else if (type === 'line' && !groupings[0]!.period) errors.push({ field: at('display.type'), message: msg('api.reports.graf_casova_rada') })
    if ((d.aggregate ?? 0) >= Math.max(1, (def.aggregates ?? []).length)) errors.push({ field: at('display.aggregate'), message: msg('api.reports.graf_neznamy_vypocet') })
  }
  if (d.stacked && !(type === 'bar' && n === 2)) errors.push({ field: at('display.stacked'), message: msg('api.reports.graf_skladany') })
  if (d.compare && type !== 'metric') errors.push({ field: at('display.compare'), message: msg('api.reports.graf_srovnani') })
  return errors
}
