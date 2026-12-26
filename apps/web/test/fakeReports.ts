import type { Report, ReportCatalog, ReportCell, ReportColumn, ReportCreate, ReportDefinition, ReportFilter, ReportPreviewRequest, ReportResult, ReportRunRequest, ReportUpdate } from '../src/api/types'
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

type CatalogFieldDef = { type: string; ref?: string; label?: string; values?: string[]; permission: string; personal: boolean; groupable: boolean; filter_through?: boolean }
type CatalogEntityDef = { module: string; permission: string; scope: string; fields: Record<string, CatalogFieldDef> }
const CATALOG = catalog.reports as unknown as { types: Record<string, { operators: string[]; aggregations: string[]; periods?: string[] }>; entities: Record<string, CatalogEntityDef> }

export type ReportRecord = Record<string, unknown> & { __currency?: string; __status?: string }
type Label = { label: string | null; label_translations?: Record<string, string>; anonymized?: boolean; restricted?: boolean }
type Converted = { amount: string; provisional: boolean; rateDate: string } | 'missing'

export type FakeReportsDeps = {
  me: string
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
const dayOf = (v: unknown, type: string, tz: string) => (type === 'date' ? String(v) : zonedInput(new Date(String(v)), tz).slice(0, 10))
function periodStart(day: string, unit: string): string {
  const d = new Date(`${day}T00:00:00Z`)
  if (unit === 'day') return day
  if (unit === 'week') return addDays(day, -((d.getUTCDay() + 6) % 7))
  if (unit === 'month') return `${day.slice(0, 7)}-01`
  if (unit === 'quarter') return `${day.slice(0, 4)}-${String(Math.floor(d.getUTCMonth() / 3) * 3 + 1).padStart(2, '0')}-01`
  return `${day.slice(0, 4)}-01-01`
}

export function fakeReports(deps: FakeReportsDeps) {
  const reports: Report[] = []
  let seq = 0
  const now = () => new Date().toISOString()

  const available = (entity: string) => {
    const e = CATALOG.entities[entity]
    return !!e && deps.can(e.permission) && deps.enabled(e.module)
  }

  function catalogFor(): ReportCatalog {
    const entities = Object.entries(CATALOG.entities)
      .filter(([entity]) => available(entity))
      .map(([entity, e]) => ({
        entity: entity as ReportCatalog['entities'][number]['entity'],
        fields: Object.entries(e.fields)
          .filter(([, f]) => deps.can(f.permission))
          .map(([key, f]) => {
            const t = CATALOG.types[f.type]!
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
            } as ReportCatalog['entities'][number]['fields'][number]
          }),
      }))
    return { entities, time_zone: deps.policy<string>('company_timezone'), limits: { max_rows: deps.policy<number>('report_max_rows'), statement_timeout_ms: deps.policy<number>('report_statement_timeout_ms') } }
  }

  // Ověření definice jako checkDefinition v API: 403 se seznamem oprávnění, 422 s cestou pole.
  function check(def: ReportDefinition, extra: ReportFilter[], saved: boolean) {
    const entity = CATALOG.entities[def.entity]!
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
      if (f && !CATALOG.types[f.type]!.aggregations.includes(a.function)) errors.push({ field: `definition.aggregates.${i}.function`, key: 'api.reports.agregace_nepovolena', params: { function: a.function } })
    })
    // Filtr přes odkaz jako v API: odkaz s filter_through, oprávnění entity odkazu a pole, osobní údaj jen prázdný nebo vyplněný.
    const target = (flt: ReportFilter, path: string) => {
      const via = field(flt.field, `${path}.field`)
      if (!via) return undefined
      if (!via.filter_through) return void errors.push({ field: `${path}.ref_field`, key: 'api.reports.filtr_pres_odkaz_nepovolen', params: { field: flt.field } })
      const te = CATALOG.entities[via.ref!]!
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
      if (!CATALOG.types[f.type]!.operators.includes(flt.operator)) return void errors.push({ field: `${path}.operator`, key: 'api.reports.operator_nepovolen', params: { operator: flt.operator } })
      if (NO_VALUE.includes(flt.operator)) return void (flt.value !== undefined && errors.push({ field: `${path}.value`, key: 'api.reports.hodnota_navic' }))
      if (flt.value === undefined) return void errors.push({ field: `${path}.value`, key: 'api.reports.hodnota_chybi' })
      if (f.type === 'enum' && !(Array.isArray(flt.value) ? flt.value : [flt.value]).every((v) => f.values!.includes(String(v)))) return void errors.push({ field: `${path}.value`, key: 'api.reports.hodnota_neplatna' })
      if ((f.type === 'user' || flt.operator === 'in_team') && !(Array.isArray(flt.value) ? flt.value : [flt.value]).every((v) => UUID.test(String(v)))) return void errors.push({ field: `${path}.value`, key: 'api.reports.hodnota_neplatna' })
      if (keepPersonal && f.personal) errors.push({ field: `${path}.value`, key: 'api.reports.osobni_udaj_ve_filtru' })
    }
    for (const [i, flt] of (def.filters ?? []).entries()) checkFilter(flt, `definition.filters.${i}`, saved)
    extra.forEach((flt, i) => checkFilter(flt, `filters.${i}`, false))
    if (missing.size) throw forbidden(...[...missing].sort())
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
        const p = v as { unit: string; offset: number }
        const r = periodRange(deps.today(), p.unit, p.offset)
        const day = dayOf(raw, type, deps.policy<string>('company_timezone'))
        return day >= r.from && day < r.to
      }
      default:
        return false
    }
  }

  function evaluate(def: ReportDefinition, extra: ReportFilter[], limit: number | undefined): ReportResult {
    const entity = CATALOG.entities[def.entity]!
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
      const te = CATALOG.entities[kind]!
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

  const visible = (r: Report) => r.visibility === 'company' || (r.visibility === 'private' ? r.created_by === deps.me : deps.can('crm:settings:admin') || r.team_id === deps.myTeam())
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
    if (r.visibility === 'team' && !deps.can('crm:settings:admin') && !(r.created_by === deps.me && deps.can('crm:reports:share'))) throw forbidden('crm:reports:share')
  }

  return {
    reports,
    get(path: string, query?: Query): unknown {
      if (path === '/v1/reports/catalog') {
        guard(['crm:reports:read'])
        return catalogFor()
      }
      if (path === '/v1/reports') {
        guard(['crm:reports:read'])
        const items = reports.filter((r) => r.status === 'active' && visible(r) && (!query?.entity || r.definition.entity === query.entity) && (!query?.visibility || r.visibility === query.visibility))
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
        const r: Report = { id: `a2000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`, name: b.name, name_translations: b.name_translations ?? {}, description: b.description ?? null, visibility: b.visibility, team_id: b.visibility === 'team' ? (b.team_id ?? null) : null, definition: b.definition, created_by: deps.me, status: 'active', version: 1, created_at: now(), updated_at: now() }
        reports.push(r)
        return r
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
