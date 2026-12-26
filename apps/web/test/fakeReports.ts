import type { Dashboard, DashboardComponent, DashboardComponentResult, DashboardCreate, DashboardFilter, DashboardUpdate, Report, ReportCatalog, ReportCell, ReportColumn, ReportCreate, ReportDefinition, ReportFilter, ReportPreviewRequest, ReportResult, ReportRunRequest, ReportUpdate, ReportExportRequest, ReportCopy, OwnershipTransfer, CustomField } from '../src/api/types'
import type { Query } from '../src/api/client'
import catalog from '../src/api/contract-catalog.json'
import { apiProblem, forbidden, moduleDisabled, type FieldText } from './problem'
import { addDays, zonedInput } from '../src/i18n/format'

// Reporty v paměti pro ukázku a testy webu (ADR-183 až ADR-186). Katalog je výpis x-report-catalog z kontraktu
// (contract-catalog.json z gen:api), vyhodnocení drží pravidla API (apps/api/src/modules/reports): pole a operátory
// podle katalogu, rozsah dat přihlášeného (vlastní záznamy a leady bez vlastníka), období v pásmu company_timezone,
// peněžní agregace v cílové měně s přepočtem každého záznamu kurzem ukázky ČNB k datu přepočtu (uzavřený obchod
// k datu uzavření, otevřený k dnešku), strop řádků a celkový součet přes všechny záznamy v rozsahu. Tvar odpovědí
// odpovídá kontraktu, aby R3 mohl stavět obrazovky nad ukázkou. Filtr přes odkaz (ADR-187) hledá odkazované záznamy
// jen v rozsahu dat přihlášeného, záznam s odkazem mimo rozsah podmínku nesplní nikdy, stejně jako poddotaz v API.

type CatalogFieldDef = { custom?: { key: string; label: string; label_translations: Record<string, string>; archived: boolean; options: CustomField['options'] }; type: string; ref?: string; label?: string; values?: string[]; permission: string; personal: boolean; groupable: boolean; filter_through?: boolean }
type CatalogEntityDef = { module: string; permission: string; scope: string; dashboard_filters?: Record<string, string>; fields: Record<string, CatalogFieldDef> }
const BASE_CATALOG = catalog.reports as unknown as { types: Record<string, { operators: string[]; aggregations: string[]; periods?: string[] }>; entities: Record<string, CatalogEntityDef> }

export type ReportRecord = Record<string, unknown> & { __currency?: string; __status?: string }
type Label = { label: string | null; label_translations?: Record<string, string>; anonymized?: boolean; restricted?: boolean }
type Converted = { amount: string; provisional: boolean; rateDate: string } | 'missing'

export type FakeReportsDeps = {
  me: string
  // Vlastní pole, která katalog doplní pod klíčem cf_<klíč> jako API (ADR-199).
  customFields?(): CustomField[]
  can(permission: string): boolean
  enabled(module: string): boolean
  records(entity: string): ReportRecord[]
  // Vlastník záznamu pro rozsah dat (sales: vlastní, lead bez vlastníka je v rozsahu každého).
  inScope(entity: string, r: ReportRecord): boolean
  label(kind: string, id: string): Label | undefined
  convert(amount: string, currency: string, target: string, date: string): Converted
  policy<T>(key: string): T
  today(): string
  teamMembers(teamId: string): string[]
  myTeam(): string | null
  // Neaktivní uživatelé podle Keycloaku a oprávnění uživatele z rolí posledního přihlášení (ADR-138, ADR-194).
  inactive?(userId: string): boolean
  userCan?(userId: string, permission: string): boolean
  userTeam?(userId: string): string | null
}

// Částka jako řetězec s dvěma desetinnými místy, výpočet v haléřích přes BigInt jako apps/api/src/platform/money.ts.
const toCents = (amount: string) => {
  const m = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(amount.trim())
  if (!m) throw new Error(`Neplatná částka ${amount}`)
  const cents = BigInt(m[2]!) * 100n + BigInt((m[3] ?? '').padEnd(2, '0'))
  return m[1] ? -cents : cents
}
const fromCents = (c: bigint) => `${c < 0n ? '-' : ''}${(c < 0n ? -c : c) / 100n}.${((c < 0n ? -c : c) % 100n).toString().padStart(2, '0')}`

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const NO_VALUE = ['is_empty', 'is_not_empty', 'is_current_user']
const fold = (s: unknown) => String(s ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()

// Začátek a konec (bez konce) období vůči dnešku, týden od pondělí, stejně jako periodRange v API.
export function periodRange(today: string, unit: string, offset: number): { from: string; to: string } {
  const t = new Date(`${today}T00:00:00Z`)
  const ymd = (d: Date) => d.toISOString().slice(0, 10)
  const month = (y: number, m: number) => new Date(Date.UTC(y, m, 1))
  if (unit === 'day') return { from: addDays(today, offset), to: addDays(today, offset + 1) }
  if (unit === 'week') {
    const monday = addDays(today, -((t.getUTCDay() + 6) % 7) + 7 * offset)
    return { from: monday, to: addDays(monday, 7) }
  }
  if (unit === 'month') return { from: ymd(month(t.getUTCFullYear(), t.getUTCMonth() + offset)), to: ymd(month(t.getUTCFullYear(), t.getUTCMonth() + offset + 1)) }
  if (unit === 'quarter') {
    const q = Math.floor(t.getUTCMonth() / 3) * 3 + 3 * offset
    return { from: ymd(month(t.getUTCFullYear(), q)), to: ymd(month(t.getUTCFullYear(), q + 3)) }
  }
  return { from: `${t.getUTCFullYear() + offset}-01-01`, to: `${t.getUTCFullYear() + offset + 1}-01-01` }
}

// Kalendářní den okamžiku v pásmu firmy a první den období.
// Relativní období, nebo pevné období od a do včetně jako v API (ADR-195).
type PeriodValue = { unit: string; offset: number } | { from: string; to: string }
const shiftDay = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)
function periodOf(today: string, v: PeriodValue): { from: string; to: string } {
  if ('from' in v) return { from: v.from, to: shiftDay(v.to, 1) }
  return periodRange(today, v.unit, v.offset)
}
function previousPeriod(v: PeriodValue): PeriodValue {
  if (!('from' in v)) return { unit: v.unit, offset: v.offset - 1 }
  const days = Math.round((Date.parse(v.to) - Date.parse(v.from)) / 86_400_000)
  const to = shiftDay(v.from, -1)
  return { from: shiftDay(to, -days), to }
}

const dayOf = (v: unknown, type: string, tz: string) => (type === 'date' ? String(v) : zonedInput(new Date(String(v)), tz).slice(0, 10))
function periodStart(day: string, unit: string): string {
  const d = new Date(`${day}T00:00:00Z`)
  if (unit === 'day') return day
  if (unit === 'week') return addDays(day, -((d.getUTCDay() + 6) % 7))
  if (unit === 'month') return `${day.slice(0, 7)}-01`
  if (unit === 'quarter') return `${day.slice(0, 4)}-${String(Math.floor(d.getUTCMonth() / 3) * 3 + 1).padStart(2, '0')}-01`
  return `${day.slice(0, 4)}-01-01`
}

// Katalog doplněný o vlastní pole typů, které reporty umí, jako withCustomFields v API (ADR-199).
const CUSTOM_TYPES: Partial<Record<CustomField['type'], string>> = { text: 'string', number: 'number', date: 'date', datetime: 'datetime', boolean: 'boolean', picklist: 'enum', user: 'user', record: 'ref' }
function withCustom(base: typeof BASE_CATALOG, fields: CustomField[]): typeof BASE_CATALOG {
  const entities = { ...base.entities }
  for (const f of fields) {
    const type = CUSTOM_TYPES[f.type]
    const e = entities[f.entity]
    if (!type || !e) continue
    entities[f.entity] = {
      ...e,
      fields: {
        ...e.fields,
        [`cf_${f.key}`]: {
          type,
          ...(type === 'user' ? { ref: 'user' } : type === 'ref' ? { ref: f.ref_entity!, filter_through: true } : {}),
          ...(type === 'enum' ? { values: f.options.map((o) => o.code) } : {}),
          permission: e.permission,
          personal: f.personal,
          groupable: !f.personal,
          custom: { key: f.key, label: f.label, label_translations: f.label_translations, archived: f.status === 'archived', options: f.options },
        },
      },
    }
  }
  return { ...base, entities }
}

export function fakeReports(deps: FakeReportsDeps) {
  const cat = () => withCustom(BASE_CATALOG, deps.customFields?.() ?? [])

  const reports: Report[] = []
  let seq = 0
  const now = () => new Date().toISOString()

  const available = (entity: string) => {
    const e = cat().entities[entity]
    return !!e && deps.can(e.permission) && deps.enabled(e.module)
  }

  function catalogFor(): ReportCatalog {
    const entities = Object.entries(cat().entities)
      .filter(([entity]) => available(entity))
      .map(([entity, e]) => ({
        entity: entity as ReportCatalog['entities'][number]['entity'],
        fields: Object.entries(e.fields)
          .filter(([, f]) => deps.can(f.permission))
          .map(([key, f]) => {
            const t = cat().types[f.type]!
            return {
              key,
              type: f.type,
              ref: f.ref ?? null,
              ...(f.values ? { values: f.values } : {}),
              personal: f.personal,
              groupable: f.groupable,
              filter_through: f.filter_through === true && available(f.ref!),
              operators: t.operators,
              aggregations: t.aggregations,
              ...(t.periods ? { periods: t.periods } : {}),
              ...(f.custom ? { custom: f.custom } : {}),
            } as ReportCatalog['entities'][number]['fields'][number]
          }),
        dashboard_filters: Object.fromEntries(Object.entries(e.dashboard_filters ?? {}).filter(([, key]) => deps.can(e.fields[key]!.permission))),
      }))
    return { entities, time_zone: deps.policy<string>('company_timezone'), limits: { max_rows: deps.policy<number>('report_max_rows'), statement_timeout_ms: deps.policy<number>('report_statement_timeout_ms') } }
  }

  // Ověření definice jako checkDefinition v API: 403 se seznamem oprávnění, 422 s cestou pole.
  function check(def: ReportDefinition, extra: ReportFilter[], saved: boolean) {
    const entity = cat().entities[def.entity]!
    const missing = new Set<string>()
    const errors: FieldText[] = []
    if (!deps.can(entity.permission)) missing.add(entity.permission)
    const field = (key: string, path: string) => {
      const f = entity.fields[key]
      if (!f) errors.push({ field: path, key: 'api.reports.pole_neexistuje', params: { field: key } })
      else if (!deps.can(f.permission)) missing.add(f.permission)
      return f
    }
    const columns = def.columns ?? []
    const groupings = def.groupings ?? []
    const aggregates = def.aggregates ?? []
    if (def.kind === 'tabular' && !columns.length) errors.push({ field: 'definition.columns', key: 'api.reports.tabulka_bez_sloupcu' })
    if (def.kind === 'tabular' && groupings.length) errors.push({ field: 'definition.groupings', key: 'api.reports.seskupeni_jen_u_souhrnu' })
    if (def.kind === 'summary' && columns.length) errors.push({ field: 'definition.columns', key: 'api.reports.sloupce_jen_u_tabulky' })
    if (def.kind === 'summary' && !aggregates.length) errors.push({ field: 'definition.aggregates', key: 'api.reports.souhrn_bez_agregace' })
    columns.forEach((c, i) => field(c, `definition.columns.${i}`))
    groupings.forEach((g, i) => {
      const f = field(g.field, `definition.groupings.${i}.field`)
      if (!f) return
      if (!f.groupable) errors.push({ field: `definition.groupings.${i}.field`, key: 'api.reports.pole_nejde_seskupit', params: { field: g.field } })
      const dated = f.type === 'date' || f.type === 'datetime'
      if (dated && !g.period) errors.push({ field: `definition.groupings.${i}.period`, key: 'api.reports.obdobi_povinne' })
      if (!dated && g.period) errors.push({ field: `definition.groupings.${i}.period`, key: 'api.reports.obdobi_jen_u_data' })
    })
    aggregates.forEach((a, i) => {
      if (a.function === 'count') return
      if (!a.field) return void errors.push({ field: `definition.aggregates.${i}.field`, key: 'api.reports.agregace_potrebuje_pole' })
      const f = field(a.field, `definition.aggregates.${i}.field`)
      if (f && !cat().types[f.type]!.aggregations.includes(a.function)) errors.push({ field: `definition.aggregates.${i}.function`, key: 'api.reports.agregace_nepovolena', params: { function: a.function } })
    })
    // Filtr přes odkaz jako v API: odkaz s filter_through, oprávnění entity odkazu a pole, osobní údaj jen prázdný nebo vyplněný.
    const target = (flt: ReportFilter, path: string) => {
      const via = field(flt.field, `${path}.field`)
      if (!via) return undefined
      if (!via.filter_through) return void errors.push({ field: `${path}.ref_field`, key: 'api.reports.filtr_pres_odkaz_nepovolen', params: { field: flt.field } })
      const te = cat().entities[via.ref!]!
      if (!deps.can(te.permission)) missing.add(te.permission)
      const tf = te.fields[flt.ref_field!]
      if (!tf) return void errors.push({ field: `${path}.ref_field`, key: 'api.reports.pole_neexistuje', params: { field: `${flt.field}.${flt.ref_field}` } })
      if (!deps.can(tf.permission)) missing.add(tf.permission)
      return tf
    }
    const checkFilter = (flt: ReportFilter, path: string, keepPersonal: boolean) => {
      const f = flt.ref_field === undefined ? field(flt.field, `${path}.field`) : target(flt, path)
      if (!f) return
      if (flt.ref_field !== undefined && f.personal && !['is_empty', 'is_not_empty'].includes(flt.operator)) return void errors.push({ field: `${path}.operator`, key: 'api.reports.osobni_udaj_pres_odkaz' })
      if (!cat().types[f.type]!.operators.includes(flt.operator)) return void errors.push({ field: `${path}.operator`, key: 'api.reports.operator_nepovolen', params: { operator: flt.operator } })
      if (NO_VALUE.includes(flt.operator)) return void (flt.value !== undefined && errors.push({ field: `${path}.value`, key: 'api.reports.hodnota_navic' }))
      if (flt.value === undefined) return void errors.push({ field: `${path}.value`, key: 'api.reports.hodnota_chybi' })
      if (f.type === 'enum' && !(Array.isArray(flt.value) ? flt.value : [flt.value]).every((v) => f.values!.includes(String(v)))) return void errors.push({ field: `${path}.value`, key: 'api.reports.hodnota_neplatna' })
      if ((f.type === 'user' || flt.operator === 'in_team') && !(Array.isArray(flt.value) ? flt.value : [flt.value]).every((v) => UUID.test(String(v)))) return void errors.push({ field: `${path}.value`, key: 'api.reports.hodnota_neplatna' })
      if (keepPersonal && f.personal) errors.push({ field: `${path}.value`, key: 'api.reports.osobni_udaj_ve_filtru' })
    }
    for (const [i, flt] of (def.filters ?? []).entries()) checkFilter(flt, `definition.filters.${i}`, saved)
    extra.forEach((flt, i) => checkFilter(flt, `filters.${i}`, false))
    // Zobrazení podle tvaru souhrnu jako displayErrors v API (ADR-189).
    const d = def.display
    if (d && d.type !== 'table') {
      const n = groupings.length
      const path = 'definition.display.type'
      if (def.kind !== 'summary') errors.push({ field: path, key: 'api.reports.graf_jen_u_souhrnu' })
      else if ((d.type === 'bar' || d.type === 'line') && (n < 1 || n > 2)) errors.push({ field: path, key: 'api.reports.graf_jedna_nebo_dve_urovne' })
      else if ((d.type === 'pie' || d.type === 'donut') && n !== 1) errors.push({ field: path, key: 'api.reports.graf_jedna_uroven' })
      else if (d.type === 'metric' && n !== 0) errors.push({ field: path, key: 'api.reports.graf_cislo_bez_seskupeni' })
      else if (d.type === 'line' && !groupings[0]!.period) errors.push({ field: path, key: 'api.reports.graf_casova_rada' })
      if ((d.aggregate ?? 0) >= Math.max(1, aggregates.length)) errors.push({ field: 'definition.display.aggregate', key: 'api.reports.graf_neznamy_vypocet' })
    }
    if (d?.stacked && !(d.type === 'bar' && groupings.length === 2)) errors.push({ field: 'definition.display.stacked', key: 'api.reports.graf_skladany' })
    if (d?.compare && d.type !== 'metric') errors.push({ field: 'definition.display.compare', key: 'api.reports.graf_srovnani' })
    // Seznam chybějících oprávnění nese chyba i pro komponentu dashboardu, která ho vrací v missing_permissions.
    if (missing.size) throw Object.assign(forbidden(...[...missing].sort()), { missing: [...missing].sort() })
    if (errors.length) throw apiProblem(422, 'validation', undefined, errors)
    return entity
  }

  function matches(type: string, raw: unknown, flt: ReportFilter): boolean {
    const v = flt.value as never
    const num = (x: unknown) => Number(x)
    const cmp = (a: unknown, b: unknown) => (type === 'number' || type === 'money' ? num(a) - num(b) : type === 'datetime' ? Date.parse(String(a)) - Date.parse(String(b)) : String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0)
    const empty = raw === null || raw === undefined || raw === ''
    switch (flt.operator) {
      case 'eq':
        return type === 'string' ? fold(raw) === fold(v) : !empty && cmp(raw, v) === 0
      case 'ne':
        return type === 'string' ? fold(raw) !== fold(v) : empty || cmp(raw, v) !== 0
      case 'in':
        return (v as unknown[]).map(String).includes(String(raw))
      case 'not_in':
        return empty || !(v as unknown[]).map(String).includes(String(raw))
      case 'gt':
        return !empty && cmp(raw, v) > 0
      case 'gte':
        return !empty && cmp(raw, v) >= 0
      case 'lt':
        return !empty && cmp(raw, v) < 0
      case 'lte':
        return !empty && cmp(raw, v) <= 0
      case 'between':
        return !empty && cmp(raw, (v as unknown[])[0]) >= 0 && cmp(raw, (v as unknown[])[1]) <= 0
      case 'contains':
        return fold(raw).includes(fold(v))
      case 'starts_with':
        return fold(raw).startsWith(fold(v))
      case 'is_empty':
        return empty
      case 'is_not_empty':
        return !empty
      case 'is_current_user':
        return raw === deps.me
      case 'in_team':
        return deps.teamMembers(String(v)).includes(String(raw))
      case 'in_period': {
        if (empty) return false
        const r = periodOf(deps.today(), v as PeriodValue)
        const day = dayOf(raw, type, deps.policy<string>('company_timezone'))
        return day >= r.from && day < r.to
      }
      default:
        return false
    }
  }

  // Číslo s trendem: stejný výpočet za předchozí období jediného filtru in_period (ADR-189).
  function evaluate(def: ReportDefinition, extra: ReportFilter[], limit: number | undefined): ReportResult {
    const result = evaluateOnce(def, extra, limit)
    if (def.display?.type !== 'metric' || def.display.compare !== 'previous_period') return { ...result, comparison: null }
    const all = [...(def.filters ?? []), ...extra]
    const periods = all.filter((f) => f.operator === 'in_period' && f.ref_field === undefined)
    if (periods.length !== 1) return { ...result, comparison: { status: periods.length ? 'ambiguous_period' : 'no_period', total: null, current_from: null, current_to: null, previous_from: null, previous_to: null } }
    const p = periods[0]!
    const v = p.value as PeriodValue
    const previous = previousPeriod(v)
    const shift = (f: ReportFilter) => (f === p ? { ...f, value: previous } : f) as ReportFilter
    const prev = evaluateOnce({ ...def, filters: (def.filters ?? []).map(shift) }, extra.map(shift), limit)
    const cur = periodOf(deps.today(), v)
    const before = periodOf(deps.today(), previous)
    return { ...result, comparison: { status: 'ok', total: prev.total, current_from: cur.from, current_to: addDays(cur.to, -1), previous_from: before.from, previous_to: addDays(before.to, -1) } }
  }

  function evaluateOnce(def: ReportDefinition, extra: ReportFilter[], limit: number | undefined): ReportResult {
    const entity = cat().entities[def.entity]!
    if (!deps.enabled(entity.module)) throw moduleDisabled(entity.module)
    const tz = deps.policy<string>('company_timezone')
    const maxRows = deps.policy<number>('report_max_rows')
    const rowLimit = Math.min(maxRows, def.limit ?? maxRows, limit ?? maxRows)
    const filters = [...(def.filters ?? []), ...extra]
    // Filtr přes odkaz: id odkazovaných záznamů v rozsahu dat, které podmínku splňují (poddotaz IN v API).
    const refIds = new Map<ReportFilter, Set<string>>()
    for (const f of filters) {
      if (f.ref_field === undefined) continue
      const kind = entity.fields[f.field]!.ref!
      const te = cat().entities[kind]!
      if (!deps.enabled(te.module)) throw moduleDisabled(te.module)
      const type = te.fields[f.ref_field]!.type
      refIds.set(f, new Set(deps.records(kind).filter((r) => deps.inScope(kind, r) && matches(type, r[f.ref_field!], f)).map((r) => String(r.id))))
    }
    const passes = (r: ReportRecord, f: ReportFilter) => (f.ref_field === undefined ? matches(entity.fields[f.field]!.type, r[f.field], f) : r[f.field] !== null && r[f.field] !== undefined && refIds.get(f)!.has(String(r[f.field])))
    const records = deps.records(def.entity).filter((r) => deps.inScope(def.entity, r) && filters.every((f) => passes(r, f)))
    const aggregates = def.aggregates ?? []
    const today = deps.today()
    const needsMoney = aggregates.some((a) => a.field && entity.fields[a.field]!.type === 'money')
    const target = needsMoney ? (def.currency_mode === 'group' ? deps.policy<string>('group_currency') : 'CZK') : null
    const used: { provisional: boolean; rateDate: string }[] = []
    // Hodnota agregovaného pole v cílové měně. Chybějící kurz vrací 409 jako API.
    const valueOf = (r: ReportRecord, key: string, type: string) => {
      const v = r[key]
      if (v === null || v === undefined || type !== 'money') return v
      if (r.__currency === target) return v
      const date = r.__status !== 'open' && r.closed_at ? String(r.closed_at) : today
      const c = deps.convert(String(v), r.__currency!, target!, date)
      if (c === 'missing') throw apiProblem(409, 'exchange-rate-missing', { key: 'api.reports.kurz_chybi', params: { currency: r.__currency, date } })
      used.push(c)
      return c.amount
    }
    const aggregate = (rows: ReportRecord[]): ReportCell[] =>
      aggregates.map((a) => {
        if (a.function === 'count') return rows.length
        const f = entity.fields[a.field!]!
        const values = rows.map((r) => valueOf(r, a.field!, f.type)).filter((v) => v !== null && v !== undefined)
        if (!values.length) return null
        if (f.type === 'money') {
          const cents = values.map((v) => toCents(String(v)))
          const sum = cents.reduce((x, y) => x + y, 0n)
          const pick = a.function === 'sum' ? sum : a.function === 'avg' ? (sum * 2n + BigInt(cents.length)) / (2n * BigInt(cents.length)) : cents.reduce((x, y) => ((a.function === 'min' ? y < x : y > x) ? y : x))
          return { amount: fromCents(pick), currency: target! }
        }
        if (f.type === 'number') {
          const nums = values.map(Number)
          const n = a.function === 'sum' ? nums.reduce((x, y) => x + y, 0) : a.function === 'avg' ? Math.round((nums.reduce((x, y) => x + y, 0) / nums.length) * 10_000) / 10_000 : a.function === 'min' ? Math.min(...nums) : Math.max(...nums)
          return String(n)
        }
        const sorted = values.map(String).sort()
        const pick = a.function === 'min' ? sorted[0]! : sorted.at(-1)!
        return f.type === 'datetime' ? new Date(pick).toISOString() : pick
      })
    const cell = (key: string, v: unknown, r?: ReportRecord): ReportCell => {
      if (v === null || v === undefined) return null
      const f = entity.fields[key]!
      if (f.type === 'ref' || f.type === 'user') {
        const l = f.ref === 'activity' || f.ref === 'task' ? { label: null } : (deps.label(f.ref!, String(v)) ?? { label: null, restricted: true })
        return { id: String(v), ...l }
      }
      if (f.type === 'money') return { amount: String(v), currency: r?.__currency ?? 'CZK' }
      if (f.type === 'number') return String(v)
      if (f.type === 'boolean') return v === true
      return String(v) as ReportCell
    }
    const columns: ReportColumn[] = []
    let rows: { cells: ReportCell[] }[] = []
    let subtotals: { cells: ReportCell[] }[] = []
    const groupings = def.groupings ?? []
    const dir = (d: 'asc' | 'desc', x: number) => (d === 'asc' ? x : -x)
    const compareValues = (a: unknown, b: unknown) => (a === null || a === undefined ? 1 : b === null || b === undefined ? -1 : typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b), 'cs'))
    let truncated = false
    if (def.kind === 'tabular') {
      for (const key of def.columns!) {
        const f = entity.fields[key]!
        columns.push({ key, role: 'field', field: key, function: null, period: null, type: f.type as ReportColumn['type'], ref: f.ref ?? null, personal: f.personal })
      }
      const sorted = [...records].sort((a, b) => {
        for (const s of def.sort ?? []) {
          const x = s.field ? compareValues(a[s.field], b[s.field]) : 0
          if (x) return a[s.field!] === null || a[s.field!] === undefined || b[s.field!] === null || b[s.field!] === undefined ? x : dir(s.direction, x)
        }
        return String(a.id).localeCompare(String(b.id))
      })
      truncated = sorted.length > rowLimit
      rows = sorted.slice(0, rowLimit).map((r) => ({ cells: [...def.columns!.map((key) => cell(key, r[key], r)), ...aggregates.map(() => null)] }))
    } else {
      groupings.forEach((g, i) => {
        const f = entity.fields[g.field]!
        columns.push({ key: `group_${i + 1}`, role: 'group', field: g.field, function: null, period: g.period ?? null, type: (g.period ? 'period' : f.type) as ReportColumn['type'], ref: f.ref ?? null, personal: f.personal })
      })
      const keyOf = (r: ReportRecord, i: number) => {
        const g = groupings[i]!
        const v = r[g.field]
        if (v === null || v === undefined) return null
        return g.period ? periodStart(dayOf(v, entity.fields[g.field]!.type, tz), g.period) : v
      }
      const buckets = new Map<string, { keys: unknown[]; rows: ReportRecord[] }>()
      for (const r of records) {
        const keys = groupings.map((_, i) => keyOf(r, i))
        const k = JSON.stringify(keys)
        const b = buckets.get(k) ?? { keys, rows: [] }
        b.rows.push(r)
        buckets.set(k, b)
      }
      const groupRows = [...buckets.values()].map((b) => ({ keys: b.keys, aggs: aggregate(b.rows), rows: b.rows }))
      groupRows.sort((a, b) => {
        for (const s of def.sort ?? []) {
          const x = s.aggregate !== undefined ? compareValues((a.aggs[s.aggregate] as { amount?: string })?.amount ?? a.aggs[s.aggregate], (b.aggs[s.aggregate] as { amount?: string })?.amount ?? b.aggs[s.aggregate]) : compareValues(a.keys[groupings.findIndex((g) => g.field === s.field)], b.keys[groupings.findIndex((g) => g.field === s.field)])
          if (x) return dir(s.direction, x)
        }
        for (let i = 0; i < groupings.length; i++) {
          const x = compareValues(a.keys[i], b.keys[i])
          if (x) return x
        }
        return 0
      })
      if (groupings.length) {
        truncated = groupRows.length > rowLimit
        const page = groupRows.slice(0, rowLimit)
        rows = page.map((g) => ({ cells: [...g.keys.map((k, i) => (groupings[i]!.period ? (k as string | null) : cell(groupings[i]!.field, k))), ...g.aggs] }))
        if (groupings.length === 2) {
          const firsts = [...new Set(page.map((g) => JSON.stringify(g.keys[0])))]
          subtotals = firsts
            .map((k) => JSON.parse(k) as unknown)
            .sort(compareValues)
            .map((k) => ({ cells: [groupings[0]!.period ? (k as string | null) : cell(groupings[0]!.field, k), null, ...aggregate(records.filter((r) => JSON.stringify(keyOf(r, 0)) === JSON.stringify(k)))] }))
        }
      }
    }
    aggregates.forEach((a, i) => {
      const f = a.field ? entity.fields[a.field]! : null
      columns.push({ key: `agg_${i + 1}`, role: 'aggregate', field: a.field ?? null, function: a.function, period: null, type: (a.function === 'count' ? 'count' : f!.type) as ReportColumn['type'], ref: null, personal: false })
    })
    const total = aggregates.length ? { cells: [...(def.kind === 'tabular' ? def.columns!.map(() => null) : groupings.map(() => null)), ...aggregate(records)] } : null
    const dates = used.map((u) => u.rateDate).sort()
    return {
      entity: def.entity,
      kind: def.kind,
      columns,
      rows,
      subtotals,
      total,
      row_count: rows.length,
      truncated,
      row_limit: rowLimit,
      currency: target ? { mode: def.currency_mode ?? 'legal_entity', target, converted: used.length > 0, provisional: used.some((u) => u.provisional), rate_date_from: dates[0] ?? null, rate_date_to: dates.at(-1) ?? null } : null,
      time_zone: tz,
      today,
      source: 'primary',
      generated_at: now(),
    }
  }

  const visible = (r: Report) => r.visibility === 'company' || (r.visibility === 'private' ? r.owner_id === deps.me : deps.can('crm:settings:admin') || r.team_id === deps.myTeam())
  const find = (id: string) => {
    const r = reports.find((x) => x.id === id)
    if (!r || !visible(r)) throw apiProblem(404, 'not-found')
    return r
  }
  const guard = (permissions: string[]) => {
    if (!deps.enabled('reports')) throw moduleDisabled('reports')
    const missing = permissions.filter((p) => !deps.can(p))
    if (missing.length) throw forbidden(...missing)
  }
  const manage = (r: Report) => {
    if (r.visibility === 'company' && !deps.can('crm:settings:admin')) throw forbidden('crm:settings:admin')
    if (r.visibility === 'team' && !deps.can('crm:settings:admin') && !(r.owner_id === deps.me && deps.can('crm:reports:share'))) throw forbidden('crm:reports:share')
  }
  // Předání vlastnictví (ADR-194): soukromý záznam vlastník, správce jen u neaktivního vlastníka, jinak pravidla správy.
  // Nový vlastník aktivní s crm:reports:write, u záznamu týmu člen týmu se sdílením nebo správce.
  const transfer = <T extends Report | Dashboard>(r: T, ownerId: string, ifMatch: number | undefined, seen: (x: T) => boolean): T => {
    if (!seen(r)) {
      if (!(r.visibility === 'private' && deps.can('crm:settings:admin') && deps.inactive?.(r.owner_id))) throw apiProblem(404, 'not-found')
    } else manage(r as unknown as Report)
    if (ifMatch !== r.version) throw apiProblem(412, 'precondition-failed')
    if (r.status === 'archived') throw apiProblem(409, 'conflict', { key: 'api.reports.report_je_archivovany' })
    if (ownerId === r.owner_id) return r
    const invalid = (key: string) => apiProblem(422, 'validation', undefined, [{ field: 'owner_id', key }])
    if (deps.inactive?.(ownerId) || !deps.userCan) throw invalid('api.reports.vlastnik_neaktivni')
    if (!deps.userCan(ownerId, 'crm:reports:write')) throw invalid('api.reports.vlastnik_bez_opravneni')
    if (r.visibility === 'team' && !deps.userCan(ownerId, 'crm:settings:admin')) {
      if (!deps.userCan(ownerId, 'crm:reports:share')) throw invalid('api.reports.vlastnik_bez_sdileni')
      if (deps.userTeam?.(ownerId) !== r.team_id) throw invalid('api.reports.vlastnik_mimo_tym')
    }
    Object.assign(r, { owner_id: ownerId, version: r.version + 1, updated_at: now() })
    return r
  }
  // Seznam: co uživatel vidí, nebo správci s owner_inactive záznamy neaktivních vlastníků včetně soukromých.
  const listed = <T extends Report | Dashboard>(x: T, seen: (y: T) => boolean, query?: Query) => {
    if (query?.owner_inactive === true || query?.owner_inactive === 'true') {
      if (!deps.can('crm:settings:admin')) throw forbidden('crm:settings:admin')
      return !!deps.inactive?.(x.owner_id)
    }
    return seen(x)
  }
  // Export (ADR-193): oprávnění, osobní údaje jen s citlivým oprávněním, denní strop a strop řádků jako API. Ukázka
  // vrací CSV z výsledku s apostrofem před textem se znakem vzorce. XLSX v ukázce nese jen typ souboru, sešit sestavuje API.
  let exportsToday = 0
  function exportFile(r: Report, b: ReportExportRequest): { blob: Blob; filename: string } {
    guard(['crm:reports:read', 'crm:reports:export'])
    const entity = cat().entities[r.definition.entity]!
    const keys = [...(r.definition.columns ?? []), ...(r.definition.groupings ?? []).map((g) => g.field)]
    if (keys.some((k) => entity.fields[k]?.personal || ['contact', 'lead'].includes(entity.fields[k]?.ref ?? '')) && !deps.can('crm:reports:export_personal')) throw forbidden('crm:reports:export_personal')
    check(r.definition, b.filters ?? [], false)
    if (exportsToday >= deps.policy<number>('report_export_daily_limit_per_user')) throw apiProblem(429, 'rate-limited', { key: 'api.platform.limit_prekrocen', params: { seconds: 3600 } })
    exportsToday++
    const max = deps.policy<number>('report_export_max_rows')
    const result = evaluateOnce({ ...r.definition, limit: Math.min(r.definition.limit ?? max, max) }, b.filters ?? [], undefined)
    if (result.truncated && (r.definition.limit ?? Infinity) > max) throw apiProblem(422, 'export-row-limit', { key: 'api.reports.export_prilis_radku', params: { max } })
    const text = (v: unknown) => {
      const t = typeof v === 'object' && v !== null ? String((v as { label?: unknown; amount?: unknown }).label ?? (v as { amount?: unknown }).amount ?? '') : String(v ?? '')
      const safe = /^[=+\-@\t\r]/.test(t) ? `'${t}` : t
      return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe
    }
    const csv = '\ufeff' + [result.columns.map((c) => c.field ?? c.key).join(','), ...result.rows.map((row) => row.cells.map(text).join(','))].join('\r\n') + '\r\n'
    const filename = `${r.name}-${deps.today()}.${b.format}`
    return { blob: new Blob([b.format === 'csv' ? csv : ''], { type: b.format === 'csv' ? 'text/csv;charset=utf-8' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), filename }
  }

  // Dashboardy (ADR-190, ADR-191) se stejnými pravidly jako API: viditelnost jako reporty, mřížka 12 sloupců bez překryvu,
  // reporty pro publikum dashboardu a komponenta s oprávněními a rozsahem dat přihlášeného, nedostupná jako stav.
  const dashboards: Dashboard[] = []
  const dashVisible = (d: Dashboard) => d.visibility === 'company' || (d.visibility === 'private' ? d.owner_id === deps.me : deps.can('crm:settings:admin') || d.team_id === deps.myTeam())
  const reportVisible = (r: Report | undefined) => !!r && visible(r)
  const findDashboard = (id: string) => {
    const d = dashboards.find((x) => x.id === id)
    if (!d || !dashVisible(d)) throw apiProblem(404, 'not-found')
    return d
  }
  const view = (d: Dashboard): Dashboard => ({
    ...d,
    components: d.components.map((c) => {
      const r = reports.find((x) => x.id === c.report_id)
      const report = !r || !reportVisible(r) ? { available: false, reason: 'not_found' as const } : r.status === 'archived' ? { available: false, reason: 'archived' as const } : { available: true, reason: null, name: r.name, name_translations: r.name_translations ?? {}, entity: r.definition.entity, display: r.definition.display ?? { type: 'table' as const } }
      return { ...c, report }
    }),
  })
  function checkComponents(input: DashboardComponent[], audience: { visibility: Dashboard['visibility']; team_id: string | null }, previous: number | null) {
    const errors: FieldText[] = []
    const max = deps.policy<number>('dashboard_max_components')
    if (input.length > max && (previous === null || input.length > previous)) errors.push({ field: 'components', key: 'api.reports.prilis_mnoho_komponent', params: { max } })
    const out = input.map((c, i) => {
      if (c.x + c.w > 12) errors.push({ field: `components.${i}.w`, key: 'api.reports.komponenta_mimo_mrizku', params: { columns: 12 } })
      return { ...c, id: c.id ?? `a3000000-0000-4000-8000-${String(++seq).padStart(12, '0')}` }
    })
    out.forEach((a, i) => {
      if (out.slice(0, i).some((b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h)) errors.push({ field: `components.${i}`, key: 'api.reports.komponenty_se_prekryvaji' })
      const r = reports.find((x) => x.id === a.report_id)
      if (!r || !reportVisible(r)) return void errors.push({ field: `components.${i}.report_id`, key: 'api.reports.report_komponenty_neexistuje' })
      if (r.status === 'archived') return void errors.push({ field: `components.${i}.report_id`, key: 'api.reports.report_je_archivovany' })
      const fits = audience.visibility === 'private' || r.visibility === 'company' || (audience.visibility === 'team' && r.visibility === 'team' && r.team_id === audience.team_id)
      if (!fits) errors.push({ field: `components.${i}.report_id`, key: 'api.reports.report_neuvidi_publikum' })
    })
    if (errors.length) throw apiProblem(422, 'validation', undefined, errors)
    return out
  }
  // Filtr dashboardu jako dodatečné filtry spuštění podle dashboard_filters katalogu, jako dashboardFilters v API.
  function dashboardFilters(entity: string, filter: DashboardFilter, component: DashboardComponent) {
    const df = cat().entities[entity]!.dashboard_filters ?? {}
    const filters: ReportFilter[] = []
    const applied: DashboardComponentResult['applied_filters'] = []
    const ignored: DashboardComponentResult['ignored_filters'] = []
    const use = (part: DashboardComponentResult['applied_filters'][number], field: string | null | undefined, f: Omit<ReportFilter, 'field'>) => {
      if (!field) return void ignored.push(part)
      filters.push({ field, ...f } as ReportFilter)
      applied.push(part)
    }
    if (filter.period) use('period', component.period_field === undefined ? df.period : component.period_field, { operator: 'in_period', value: filter.period })
    if (filter.team_id) use('team', df.owner, { operator: 'in_team', value: filter.team_id })
    if (filter.owner) use('owner', df.owner, filter.owner === 'current_user' ? { operator: 'is_current_user' } : { operator: 'eq', value: filter.owner })
    if (filter.legal_entity_id) use('legal_entity', df.legal_entity, { operator: 'eq', value: filter.legal_entity_id })
    if (filter.record) use('record', df[filter.record.kind], { operator: 'eq', value: filter.record.id })
    return { filters, applied, ignored }
  }
  function runComponent(d: Dashboard, componentId: string, filter: DashboardFilter): DashboardComponentResult {
    const c = d.components.find((x) => x.id === componentId)
    if (!c) throw apiProblem(404, 'not-found')
    const unavailable = (reason: NonNullable<DashboardComponentResult['reason']>, missing: string[] = []): DashboardComponentResult => ({ component_id: c.id, status: 'unavailable', reason, missing_permissions: missing, applied_filters: [], ignored_filters: [], result: null })
    const r = reports.find((x) => x.id === c.report_id)
    if (!r || !reportVisible(r)) return unavailable('not_found')
    if (r.status === 'archived') return unavailable('archived')
    const parts = dashboardFilters(r.definition.entity, filter, c)
    try {
      check(r.definition, parts.filters, false)
      return { component_id: c.id, status: 'ok', reason: null, missing_permissions: [], applied_filters: parts.applied, ignored_filters: parts.ignored, result: evaluate(r.definition, parts.filters, undefined) }
    } catch (err) {
      const e = err as { status?: number; missing?: string[] }
      if (e.status === 403) return unavailable('forbidden', e.missing ?? [])
      if (e.status === 503) return unavailable('module_disabled')
      throw err
    }
  }

  return {
    reports,
    dashboards,
    exportFile(path: string, body: unknown): { blob: Blob; filename: string } | undefined {
      const m = /^\/v1\/reports\/([^/]+)\/export$/.exec(path)
      if (!m) return undefined
      guard(['crm:reports:read'])
      const r = find(m[1]!)
      if (r.status === 'archived') throw apiProblem(409, 'conflict', { key: 'api.reports.report_je_archivovany' })
      return exportFile(r, body as ReportExportRequest)
    },
    get(path: string, query?: Query): unknown {
      if (path === '/v1/reports/ref-labels') {
        guard(['crm:reports:read'])
        const kind = String(query?.kind)
        const entity = cat().entities[kind]
        const ids = String(query?.ids ?? '').split(',')
        if (!entity || !ids.every((id) => UUID.test(id))) throw apiProblem(422, 'validation', undefined, [{ field: 'ids', key: 'api.reports.hodnota_neplatna' }])
        return {
          items: ids.map((id) => {
            const rec = deps.records(kind).find((x) => x.id === id)
            if (!rec || !deps.can(entity.permission) || !deps.inScope(kind, rec)) return { id, label: null, restricted: true }
            const l = deps.label(kind, id)
            return l?.anonymized ? { id, label: null, anonymized: true } : { id, label: l?.label ?? null }
          }),
        }
      }
      if (path === '/v1/dashboards') {
        guard(['crm:reports:read'])
        return { items: dashboards.filter((d) => d.status === 'active' && listed(d, dashVisible, query) && (!query?.visibility || d.visibility === query.visibility)).sort((a, b) => a.name.localeCompare(b.name, 'cs')).map(view) }
      }
      const dm = /^\/v1\/dashboards\/([^/]+)$/.exec(path)
      if (dm) {
        guard(['crm:reports:read'])
        return view(findDashboard(dm[1]!))
      }
      if (path === '/v1/reports/catalog') {
        guard(['crm:reports:read'])
        return catalogFor()
      }
      if (path === '/v1/reports') {
        guard(['crm:reports:read'])
        const items = reports.filter((r) => r.status === 'active' && listed(r, visible, query) && (!query?.entity || r.definition.entity === query.entity) && (!query?.visibility || r.visibility === query.visibility))
        return { items: items.sort((a, b) => a.name.localeCompare(b.name, 'cs')) }
      }
      const m = /^\/v1\/reports\/([^/]+)$/.exec(path)
      if (m) {
        guard(['crm:reports:read'])
        return find(m[1]!)
      }
      return undefined
    },
    post(path: string, body: unknown, o?: { ifMatch?: number }): unknown {
      if (path === '/v1/dashboards') {
        guard(['crm:reports:read', 'crm:reports:write'])
        const b = body as DashboardCreate
        if (b.visibility === 'company' && !deps.can('crm:settings:admin')) throw forbidden('crm:settings:admin')
        if (b.visibility === 'team' && !deps.can('crm:reports:share')) throw forbidden('crm:reports:share')
        if (b.visibility === 'team' && b.team_id !== deps.myTeam() && !deps.can('crm:settings:admin')) throw apiProblem(422, 'validation', undefined, [{ field: 'team_id', key: 'api.reports.dashboard_tym_jen_vlastni' }])
        const team = b.visibility === 'team' ? (b.team_id ?? null) : null
        const components = checkComponents(b.components, { visibility: b.visibility, team_id: team }, null)
        const d: Dashboard = { id: `a4000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`, name: b.name, name_translations: b.name_translations ?? {}, description: b.description ?? null, visibility: b.visibility, team_id: team, filter: b.filter ?? {}, components: components as Dashboard['components'], created_by: deps.me, owner_id: deps.me, status: 'active', version: 1, created_at: now(), updated_at: now() }
        dashboards.push(d)
        return view(d)
      }
      const runComp = /^\/v1\/dashboards\/([^/]+)\/components\/([^/]+)\/run$/.exec(path)
      if (runComp) {
        guard(['crm:reports:read'])
        const d = findDashboard(runComp[1]!)
        if (d.status === 'archived') throw apiProblem(409, 'conflict', { key: 'api.reports.dashboard_je_archivovany' })
        return runComponent(d, runComp[2]!, ((body ?? {}) as { filter?: DashboardFilter }).filter ?? d.filter)
      }
      const archDash = /^\/v1\/dashboards\/([^/]+)\/archive$/.exec(path)
      if (archDash) {
        guard(['crm:reports:read', 'crm:reports:write'])
        const d = findDashboard(archDash[1]!)
        manage(d as unknown as Report)
        if (o?.ifMatch !== d.version) throw apiProblem(412, 'precondition-failed')
        if (d.status === 'archived') throw apiProblem(409, 'conflict', { key: 'api.reports.dashboard_je_archivovany' })
        Object.assign(d, { status: 'archived', version: d.version + 1, updated_at: now() })
        return view(d)
      }
      if (path === '/v1/reports/preview') {
        guard(['crm:reports:read', 'crm:reports:write'])
        const b = body as ReportPreviewRequest
        check(b.definition, b.filters ?? [], false)
        return evaluate(b.definition, b.filters ?? [], undefined)
      }
      if (path === '/v1/reports') {
        guard(['crm:reports:read', 'crm:reports:write'])
        const b = body as ReportCreate
        if (b.visibility === 'company' && !deps.can('crm:settings:admin')) throw forbidden('crm:settings:admin')
        if (b.visibility === 'team' && !deps.can('crm:reports:share')) throw forbidden('crm:reports:share')
        if (b.visibility === 'team' && b.team_id !== deps.myTeam() && !deps.can('crm:settings:admin')) throw apiProblem(422, 'validation', undefined, [{ field: 'team_id', key: 'api.reports.tym_jen_vlastni' }])
        check(b.definition, [], true)
        const r: Report = { id: `a2000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`, name: b.name, name_translations: b.name_translations ?? {}, description: b.description ?? null, visibility: b.visibility, team_id: b.visibility === 'team' ? (b.team_id ?? null) : null, definition: b.definition, created_by: deps.me, owner_id: deps.me, status: 'active', version: 1, created_at: now(), updated_at: now() }
        reports.push(r)
        return r
      }
      const copy = /^\/v1\/reports\/([^/]+)\/copy$/.exec(path)
      if (copy) {
        guard(['crm:reports:read', 'crm:reports:write'])
        const src = find(copy[1]!)
        check(src.definition, [], true)
        const b = (body ?? {}) as ReportCopy
        const r: Report = { ...structuredClone(src), id: `a2000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`, name: b.name ?? src.name, name_translations: b.name_translations ?? src.name_translations ?? {}, visibility: 'private', team_id: null, created_by: deps.me, owner_id: deps.me, status: 'active', version: 1, created_at: now(), updated_at: now() }
        reports.push(r)
        return r
      }
      const transferReport = /^\/v1\/reports\/([^/]+)\/transfer$/.exec(path)
      if (transferReport) {
        guard(['crm:reports:read', 'crm:reports:write'])
        const r = reports.find((x) => x.id === transferReport[1])
        if (!r) throw apiProblem(404, 'not-found')
        return transfer(r, (body as OwnershipTransfer).owner_id, o?.ifMatch, visible)
      }
      const transferDash = /^\/v1\/dashboards\/([^/]+)\/transfer$/.exec(path)
      if (transferDash) {
        guard(['crm:reports:read', 'crm:reports:write'])
        const d = dashboards.find((x) => x.id === transferDash[1])
        if (!d) throw apiProblem(404, 'not-found')
        return view(transfer(d, (body as OwnershipTransfer).owner_id, o?.ifMatch, dashVisible))
      }
      const run = /^\/v1\/reports\/([^/]+)\/run$/.exec(path)
      if (run) {
        guard(['crm:reports:read'])
        const r = find(run[1]!)
        if (r.status === 'archived') throw apiProblem(409, 'conflict', { key: 'api.reports.report_je_archivovany' })
        const b = (body ?? {}) as ReportRunRequest
        check(r.definition, b.filters ?? [], false)
        return evaluate(r.definition, b.filters ?? [], b.limit)
      }
      const archive = /^\/v1\/reports\/([^/]+)\/archive$/.exec(path)
      if (archive) {
        guard(['crm:reports:read', 'crm:reports:write'])
        const r = find(archive[1]!)
        manage(r)
        if (o?.ifMatch !== r.version) throw apiProblem(412, 'precondition-failed')
        if (r.status === 'archived') throw apiProblem(409, 'conflict', { key: 'api.reports.report_je_archivovany' })
        Object.assign(r, { status: 'archived', version: r.version + 1, updated_at: now() })
        return r
      }
      return undefined
    },
    patch(path: string, body: unknown, o?: { ifMatch?: number }): unknown {
      const dm = /^\/v1\/dashboards\/([^/]+)$/.exec(path)
      if (dm) {
        guard(['crm:reports:read', 'crm:reports:write'])
        const d = findDashboard(dm[1]!)
        manage(d as unknown as Report)
        if (o?.ifMatch !== d.version) throw apiProblem(412, 'precondition-failed')
        if (d.status === 'archived') throw apiProblem(409, 'conflict', { key: 'api.reports.dashboard_je_archivovany' })
        const b = body as DashboardUpdate
        const components = b.components ? checkComponents(b.components, d, d.components.length) : d.components
        Object.assign(d, { ...b, components, version: d.version + 1, updated_at: now() })
        return view(d)
      }
      const m = /^\/v1\/reports\/([^/]+)$/.exec(path)
      if (!m) return undefined
      guard(['crm:reports:read', 'crm:reports:write'])
      const r = find(m[1]!)
      manage(r)
      if (o?.ifMatch !== r.version) throw apiProblem(412, 'precondition-failed')
      if (r.status === 'archived') throw apiProblem(409, 'conflict', { key: 'api.reports.report_je_archivovany' })
      const b = body as ReportUpdate
      if (b.definition) {
        if (b.definition.entity !== r.definition.entity) throw apiProblem(422, 'validation', undefined, [{ field: 'definition.entity', key: 'api.reports.entita_se_nemeni' }])
        check(b.definition, [], true)
      }
      Object.assign(r, { ...b, version: r.version + 1, updated_at: now() })
      return r
    },
  }
}

// Vzorové firemní reporty a dashboard ukázky (R4): pipeline podle fáze s přepočtem do měny subjektu, vyhrané obchody
// podle měsíce, aktivity podle druhu a otevřené obchody s trendem proti předchozímu měsíci. Stejné definice zakládá seed
// lokálního prostředí (tools/local/src/seed.ts), aby ukázka i lokální průchod ukázaly totéž.
export const SAMPLE_DASHBOARD = 'a4000000-0000-4000-8000-000000000201'
export function sampleReports(owner: string): { reports: Report[]; dashboards: Dashboard[] } {
  const at = '2026-12-20T09:00:00Z'
  const report = (n: number, name: string, description: string, definition: ReportDefinition): Report => ({ id: `a2000000-0000-4000-8000-${String(n).padStart(12, '0')}`, name, name_translations: {}, description, visibility: 'company', team_id: null, definition, created_by: owner, owner_id: owner, status: 'active', version: 1, created_at: at, updated_at: at })
  const reports = [
    report(102, 'Pipeline podle fáze', 'Součet částek otevřených obchodů podle fáze, přepočteno do měny subjektu.', { entity: 'deal', kind: 'summary', filters: [{ field: 'status', operator: 'eq', value: 'open' }], groupings: [{ field: 'stage_id' }], aggregates: [{ function: 'count' }, { function: 'sum', field: 'amount' }], currency_mode: 'legal_entity', display: { type: 'bar', aggregate: 1 } }),
    report(103, 'Vyhrané obchody podle měsíce', 'Počet vyhraných obchodů podle měsíce uzavření.', { entity: 'deal', kind: 'summary', filters: [{ field: 'status', operator: 'eq', value: 'won' }], groupings: [{ field: 'closed_at', period: 'month' }], aggregates: [{ function: 'count' }], currency_mode: 'legal_entity', display: { type: 'line' } }),
    report(104, 'Aktivity podle druhu', 'Počet aktivit podle druhu.', { entity: 'activity', kind: 'summary', groupings: [{ field: 'kind' }], aggregates: [{ function: 'count' }], currency_mode: 'legal_entity', display: { type: 'donut' } }),
    report(105, 'Otevřené obchody za měsíc', 'Počet otevřených obchodů založených v tomto měsíci proti minulému.', { entity: 'deal', kind: 'summary', filters: [{ field: 'status', operator: 'eq', value: 'open' }, { field: 'created_at', operator: 'in_period', value: { unit: 'month', offset: 0 } }], aggregates: [{ function: 'count' }], currency_mode: 'legal_entity', display: { type: 'metric', compare: 'previous_period' } }),
  ]
  const c = (n: number, report: number, x: number, y: number, w: number, h: number, extra: Partial<DashboardComponent> = {}) => ({ id: `a5000000-0000-4000-8000-${String(n).padStart(12, '0')}`, report_id: `a2000000-0000-4000-8000-${String(report).padStart(12, '0')}`, x, y, w, h, ...extra })
  const dashboards: Dashboard[] = [
    {
      id: SAMPLE_DASHBOARD,
      name: 'Přehled obchodu',
      name_translations: {},
      description: 'Pipeline, vyhrané obchody a aktivity firmy, každý vidí jen svůj rozsah dat.',
      visibility: 'company',
      team_id: null,
      filter: {},
      components: [c(301, 105, 0, 0, 4, 1, { period_field: null }), c(302, 102, 4, 0, 8, 2), c(303, 103, 0, 1, 4, 2, { period_field: 'closed_at' }), c(304, 104, 0, 3, 6, 2), c(305, 101, 6, 2, 6, 2)] as Dashboard['components'],
      created_by: owner,
      owner_id: owner,
      status: 'active',
      version: 1,
      created_at: at,
      updated_at: at,
    },
  ]
  return { reports, dashboards }
}
