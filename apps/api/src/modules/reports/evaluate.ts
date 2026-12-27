import { sql, type RawBuilder, type SelectQueryBuilder } from 'kysely'
import type { Db, Tx } from '../../platform/db.js'
import type { HandlerResult, PortResolver, RequestContext } from '../../platform/modules.js'
import { msg, ProblemError, problems } from '../../platform/problem.js'
import { writeAudit } from '../../platform/audit.js'
import { folded } from '../../platform/search.js'
import { collationFor } from '../../platform/sort.js'
import { userDisplayNames } from '../../platform/users.js'
import { currencyConversionPort, factorKey, fieldConversionDate, fieldCurrencyExpr, fieldExpr, referenceIds, type CatalogField, type ConversionFactor, type ConversionPair, type LookupLabel, type ReportLookup, type ReportPeriodUnit, type ReportSource } from '../../platform/reports.js'
import { legalEntityCurrencies } from '../core/index.js'
import { teamMemberIds } from '../org/index.js'
import type { CheckedDefinition, ReportFilter } from './definition.js'

// Vyhodnocení definice (ADR-185). Rozsah dat je podmínka v dotazu, ne filtr výsledku, takže se do součtů, skupin ani
// popisků nedostane záznam mimo rozsah. Dotazy běží v jedné transakci jen pro čtení se snímkem repeatable read
// (řádky, mezisoučty a celkový součet se shodují) a se statement_timeout z politiky. Výjimka řešitele (ADR-99) se nepoužije.

export type EvalSources = { sources: Map<string, { module: string; source: ReportSource }>; lookups: Map<string, ReportLookup>; ports: PortResolver }
type Cell = null | string | number | boolean | string[] | { amount: string; currency: string } | RefCell
type RefCell = { id: string; label: string | null; label_translations?: Record<string, string>; anonymized?: boolean; restricted?: boolean }
type Column = { key: string; role: 'field' | 'group' | 'aggregate'; field: string | null; function: string | null; period: string | null; type: string; ref: string | null; personal: boolean }
type Q = SelectQueryBuilder<any, any, any>

const TIMEOUT_CODE = '57014'

// Chybějící kurz nalezený uvnitř transakce čtení. Převede se na odpověď 409 s auditem.
class MissingRate extends Error {
  constructor(readonly pair: ConversionPair) {
    super('missing rate')
  }
}

// Přepočet potřebuje konektor kurzů, který je vypnutý (ADR-162). Převede se na odpověď 409 s auditem.
class ConversionUnavailable extends Error {}

// ---------- kalendářní období v pásmu firmy ----------

const toDate = (s: string) => new Date(`${s}T00:00:00Z`)
const iso = (d: Date) => d.toISOString().slice(0, 10)
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86_400_000)
const addMonths = (d: Date, n: number) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1))

// Začátek a konec (bez konce) období vůči dnešku. Týden začíná pondělím (ISO 8601).
export function periodRange(today: string, unit: ReportPeriodUnit, offset: number): { from: string; to: string } {
  const t = toDate(today)
  switch (unit) {
    case 'day':
      return { from: iso(addDays(t, offset)), to: iso(addDays(t, offset + 1)) }
    case 'week': {
      const monday = addDays(t, -((t.getUTCDay() + 6) % 7) + 7 * offset)
      return { from: iso(monday), to: iso(addDays(monday, 7)) }
    }
    case 'month': {
      const first = addMonths(t, offset)
      return { from: iso(first), to: iso(addMonths(first, 1)) }
    }
    case 'quarter': {
      const first = new Date(Date.UTC(t.getUTCFullYear(), Math.floor(t.getUTCMonth() / 3) * 3 + 3 * offset, 1))
      return { from: iso(first), to: iso(addMonths(first, 3)) }
    }
    case 'year': {
      const first = new Date(Date.UTC(t.getUTCFullYear() + offset, 0, 1))
      return { from: iso(first), to: iso(new Date(Date.UTC(first.getUTCFullYear() + 1, 0, 1))) }
    }
  }
}

// Relativní období vůči dnešku, nebo pevné období od a do včetně (ADR-195). Pevné období je stejně jako relativní
// kalendářní den v pásmu firmy, do je včetně, proto konec bez konce je den po něm.
export type PeriodValue = { unit: ReportPeriodUnit; offset: number } | { from: string; to: string }
export const isDateRange = (v: PeriodValue): v is { from: string; to: string } => 'from' in v
export function periodOf(today: string, v: PeriodValue): { from: string; to: string } {
  if (isDateRange(v)) return { from: v.from, to: iso(addDays(toDate(v.to), 1)) }
  return periodRange(today, v.unit, v.offset)
}

// Předchozí období pro číslo s trendem (ADR-189, ADR-195): relativní se posune o jedno, pevné je stejně dlouhé a končí
// dnem před začátkem.
export function previousPeriod(v: PeriodValue): PeriodValue {
  if (!isDateRange(v)) return { unit: v.unit, offset: v.offset - 1 }
  const days = Math.round((toDate(v.to).getTime() - toDate(v.from).getTime()) / 86_400_000)
  const to = addDays(toDate(v.from), -1)
  return { from: iso(addDays(to, -days)), to: iso(to) }
}

// ---------- výrazy ----------

const isUuidRef = (f: CatalogField) => (f.type === 'ref' || f.type === 'user') && !f.ref!.startsWith('reason:')

function cast(f: CatalogField, v: unknown): RawBuilder<unknown> {
  switch (f.type) {
    case 'number':
    case 'money':
      return sql`${String(v)}::numeric`
    case 'date':
      return sql`${v}::date`
    case 'datetime':
      return sql`${v}::timestamptz`
    case 'boolean':
      return sql`${v}::boolean`
    default:
      return isUuidRef(f) ? sql`${v}::uuid` : sql`${v}::text`
  }
}

function castList(f: CatalogField, v: unknown[]): RawBuilder<unknown> {
  const values = v.map(String)
  switch (f.type) {
    case 'number':
    case 'money':
      return sql`${values}::numeric[]`
    case 'date':
      return sql`${values}::date[]`
    default:
      return isUuidRef(f) ? sql`${values}::uuid[]` : sql`${values}::text[]`
  }
}

type FilterContext = { principalId: string; today: string; timeZone: string; teams: Map<string, string[]> }

function filterExpr(f: CatalogField, e: RawBuilder<unknown>, flt: ReportFilter, c: FilterContext): RawBuilder<boolean> {
  const v = flt.value
  // Vícenásobný číselník je pole kódů v JSONB: in obsahuje aspoň jeden kód, not_in žádný (ADR-206).
  if (f.type === 'multi_enum') {
    const codes = ((v as unknown[] | undefined) ?? []).map(String)
    if (flt.operator === 'in') return sql<boolean>`(${e} ?| ${codes}::text[])`
    if (flt.operator === 'not_in') return sql<boolean>`(${e} is null or not (${e} ?| ${codes}::text[]))`
    if (flt.operator === 'is_empty') return sql<boolean>`${e} is null`
    return sql<boolean>`${e} is not null`
  }
  const text = f.type === 'string'
  switch (flt.operator) {
    case 'eq':
      return text ? sql<boolean>`${folded(e)} = ${folded(sql`${v}::text`)}` : sql<boolean>`${e} = ${cast(f, v)}`
    case 'ne':
      return text ? sql<boolean>`${folded(e)} is distinct from ${folded(sql`${v}::text`)}` : sql<boolean>`${e} is distinct from ${cast(f, v)}`
    case 'in':
      return sql<boolean>`${e} = any(${castList(f, v as unknown[])})`
    case 'not_in':
      return sql<boolean>`(${e} is null or not (${e} = any(${castList(f, v as unknown[])})))`
    case 'gt':
      return sql<boolean>`${e} > ${cast(f, v)}`
    case 'gte':
      return sql<boolean>`${e} >= ${cast(f, v)}`
    case 'lt':
      return sql<boolean>`${e} < ${cast(f, v)}`
    case 'lte':
      return sql<boolean>`${e} <= ${cast(f, v)}`
    case 'between': {
      const [a, b] = v as unknown[]
      return sql<boolean>`(${e} >= ${cast(f, a)} and ${e} <= ${cast(f, b)})`
    }
    case 'contains':
      return sql<boolean>`strpos(${folded(e)}, ${folded(sql`${v}::text`)}) > 0`
    case 'starts_with':
      return sql<boolean>`starts_with(${folded(e)}, ${folded(sql`${v}::text`)})`
    case 'is_empty':
      return text ? sql<boolean>`(${e} is null or ${e} = '')` : sql<boolean>`${e} is null`
    case 'is_not_empty':
      return text ? sql<boolean>`(${e} is not null and ${e} <> '')` : sql<boolean>`${e} is not null`
    case 'is_current_user':
      return sql<boolean>`${e} = ${c.principalId}::uuid`
    case 'in_team':
      return sql<boolean>`${e} = any(${c.teams.get(String(v)) ?? []}::uuid[])`
    case 'in_period': {
      const r = periodOf(c.today, v as PeriodValue)
      if (f.type === 'date') return sql<boolean>`(${e} >= ${r.from}::date and ${e} < ${r.to}::date)`
      return sql<boolean>`(${e} >= (${r.from}::timestamp at time zone ${c.timeZone}) and ${e} < (${r.to}::timestamp at time zone ${c.timeZone}))`
    }
  }
}

function groupExpr(f: CatalogField, e: RawBuilder<unknown>, period: string | undefined, timeZone: string): RawBuilder<unknown> {
  if (!period) return e
  if (f.type === 'date') return sql`to_char(date_trunc(${period}, ${e}::timestamp), 'YYYY-MM-DD')`
  return sql`to_char(date_trunc(${period}, ${e} at time zone ${timeZone}), 'YYYY-MM-DD')`
}

// Částka v cílové měně. Jiná měna se přepočte činitelem z fx a zaokrouhlí na setiny matematicky (polovina od nuly)
// stejně jako convertCents, tedy každý záznam zvlášť před sečtením (ADR-177 bod 5, ADR-186).
// Každé peněžní pole má vlastní spojení s činiteli (alias), protože vlastní pole typu money nese měnu v hodnotě (ADR-206).
function converted(e: RawBuilder<unknown>, money: Money | null): RawBuilder<unknown> {
  if (!money?.alias) return e
  const num = sql.ref(`${money.alias}.num`)
  const den = sql.ref(`${money.alias}.den`)
  return sql`(case when ${money.currency} = ${money.target} then ${e}
    else (sign(${e}) * div(abs(${e}) * 100 * ${num} * 2 + ${den}, 2 * ${den}) / 100)::numeric(20, 2) end)`
}

type Money = { target: string; currency: RawBuilder<string>; alias: string | null }

function aggregateExpr(fn: string, f: CatalogField | null, e: RawBuilder<unknown> | null, money: Money | null): RawBuilder<unknown> {
  if (fn === 'count') return sql`count(*)`
  const value = f!.type === 'money' ? converted(e!, money) : e!
  if (fn === 'sum') return sql`sum(${value})`
  if (fn === 'avg') return f!.type === 'money' ? sql`round(avg(${value}), 2)` : sql`round(avg(${value}), 4)`
  const agg = fn === 'min' ? sql`min(${value})` : sql`max(${value})`
  return f!.type === 'date' ? sql`to_char(${agg}, 'YYYY-MM-DD')` : agg
}

// Desetinné číslo bez nadbytečných nul, například 0.5000 na 0.5.
const decimal = (v: unknown): string | null => {
  if (v === null || v === undefined) return null
  const s = String(v)
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s
}

// ---------- vyhodnocení ----------

// maxRows nahradí strop report_max_rows, například strop exportu report_export_max_rows (ADR-193). audit nahradí záznam
// report.run, export tak zapíše jediný záznam report.exported s formátem a počtem řádků (rowCount null při chybě).
export type EvalAudit = { action: string; fields(rowCount: number | null): string[] }
// overflow: výsledek nad strop maxRows se odmítne touto chybou místo zkráceného výsledku, export tak nikdy nevydá neúplná data.
export type EvalRequest = { checked: CheckedDefinition; limit: number | undefined; reportId: string | null; maxRows?: number; audit?: EvalAudit; overflow?: () => ProblemError }

export async function evaluate(ctx: RequestContext, deps: EvalSources, req: EvalRequest): Promise<HandlerResult> {
  const { checked, reportId } = req
  const { def, entity } = checked
  const found = deps.sources.get(def.entity)!
  if (!(await ctx.features.moduleEnabled(found.module))) throw problems.moduleDisabled(found.module)
  const source = found.source
  const started = Date.now()
  const today = await ctx.policies.today()
  const timeZone = await ctx.policies.get<string>('company_timezone')
  const maxRows = req.maxRows ?? (await ctx.policies.get<number>('report_max_rows'))
  const timeoutMs = await ctx.policies.get<number>('report_statement_timeout_ms')
  const rowLimit = Math.min(maxRows, def.limit ?? maxRows, req.limit ?? maxRows)
  const owners = await ctx.visibleOwners()
  const scopeInput = { db: ctx.db, principal: ctx.principal, owners, today }
  const scope = await source.scope(scopeInput)
  // Zdroje odkazovaných entit pro filtry přes odkaz (ADR-187) s jejich filtrem rozsahu dat pro spouštějícího. Vypnutý modul
  // odkazované entity vrací 503 stejně jako vypnutý modul zdroje (ADR-155).
  const targets = new Map<string, { source: ReportSource; scope: RawBuilder<boolean> }>()
  for (const flt of checked.filters) {
    if (flt.ref_field === undefined) continue
    const kind = entity.fields.get(flt.field)!.ref!
    if (targets.has(kind)) continue
    const t = deps.sources.get(kind)!
    if (!(await ctx.features.moduleEnabled(t.module))) throw problems.moduleDisabled(t.module)
    targets.set(kind, { source: t.source, scope: await t.source.scope(scopeInput) })
  }
  const teams = new Map<string, string[]>()
  for (const flt of checked.filters) if (flt.operator === 'in_team' && !teams.has(String(flt.value))) teams.set(String(flt.value), await teamMemberIds(ctx.db, String(flt.value), today))
  const fc: FilterContext = { principalId: ctx.principal.id, today, timeZone, teams }
  const field = (key: string) => entity.fields.get(key)!
  const expr = (key: string) => fieldExpr(source, field(key))
  // Podmínky filtrů. Filtr přes odkaz je poddotaz IN nad zdrojem odkazované entity s jejím rozsahem dat (ADR-187).
  const whereFor = (db: Db | Tx, filters: ReportFilter[]) =>
    filters.map((flt) => {
      if (flt.ref_field === undefined) return filterExpr(field(flt.field), expr(flt.field), flt, fc)
      const via = field(flt.field)
      const t = targets.get(via.ref!)!
      const tf = ctx.reportCatalog.entities.get(via.ref!)!.fields.get(flt.ref_field)!
      return sql<boolean>`${expr(flt.field)} in (${referenceIds(t.source, db, t.scope, filterExpr(tf, fieldExpr(t.source, tf), flt, fc))})`
    })
  const aggregates = def.aggregates ?? []
  const needsMoney = aggregates.some((a) => a.field && field(a.field).type === 'money')
  const target = needsMoney ? await targetCurrency(ctx, source, checked) : null
  const fxEnabled = needsMoney && (await ctx.features.moduleEnabled(deps.ports.implementer(currencyConversionPort)))
  const collation = await collationFor(ctx.db as Db, await ctx.policies.get<string>('default_locale'))
  const collate = (f: CatalogField, e: RawBuilder<unknown>) => (f.type === 'string' && collation ? sql`${e} collate ${sql.id(collation)}` : e)
  // Řazení skupiny: text kolací jazyka firmy podle výrazu pole (bez parametrů), ostatní podle aliasu výstupu. Výraz
  // s parametry (období v pásmu) by se v ORDER BY a GROUP BY lišil číslem parametru a Postgres by ho nespároval.
  const groupOrder = (f: CatalogField, e: RawBuilder<unknown>, alias: string, period: string | undefined) =>
    f.type === 'string' && !period ? collate(f, e) : sql.ref(alias)
  const used = checked.fieldNames

  const audit = (outcome: 'success' | 'failed', rowCount: number | null = null) =>
    writeAudit(ctx.db, {
      actorType: 'user',
      actorId: ctx.principal.id,
      action: req.audit?.action ?? 'report.run',
      outcome,
      entityType: 'report',
      entityId: reportId,
      changedFields: [`entity:${def.entity}`, ...(req.audit?.fields(rowCount) ?? []), ...used],
      correlationId: ctx.correlationId,
    })

  let result: Awaited<ReturnType<typeof run>>
  try {
    result = await ctx.analytics.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute((rtx) => run(rtx))
  } catch (err) {
    if ((err as { code?: string }).code === TIMEOUT_CODE) {
      await audit('failed')
      return { status: 422, body: new ProblemError(422, 'report-timeout', msg('api.reports.cas_dotazu_vyprsel', { seconds: Math.round(timeoutMs / 100) / 10 })) }
    }
    if (err instanceof ConversionUnavailable) {
      await audit('failed')
      return { status: 409, body: new ProblemError(409, 'conflict', msg('api.reports.prepocet_nedostupny', { module: deps.ports.implementer(currencyConversionPort) })) }
    }
    if (err instanceof MissingRate) {
      await audit('failed')
      return { status: 409, body: new ProblemError(409, 'exchange-rate-missing', msg('api.reports.kurz_chybi', { currency: err.pair.currency, date: err.pair.date })) }
    }
    throw err
  }
  // Zkrácení limitem definice nebo spuštění je záměr (prvních N), odmítá se jen zkrácení stropem maxRows.
  if (req.overflow && result.truncated && Math.min(def.limit ?? Infinity, req.limit ?? Infinity) > maxRows) {
    await audit('failed')
    return { status: 422, body: req.overflow() }
  }
  await audit('success', result.rows.length)
  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    body: {
      entity: def.entity,
      kind: def.kind,
      columns: result.columns,
      rows: result.rows,
      subtotals: result.subtotals,
      total: result.total,
      row_count: result.rows.length,
      truncated: result.truncated,
      row_limit: rowLimit,
      currency: result.currency,
      time_zone: timeZone,
      today,
      source: ctx.analytics.replica ? 'replica' : 'primary',
      generated_at: new Date(started).toISOString(),
      comparison: result.comparison,
    },
  }

  async function run(rtx: Tx) {
    await sql`select set_config('statement_timeout', ${String(timeoutMs)}, true)`.execute(rtx)
    const baseFor =
      (filters: ReportFilter[]) =>
      (): Q => {
        let q: Q = source.from(rtx).where(scope)
        for (const w of whereFor(rtx, filters)) q = q.where(w)
        return q
      }
    // Přepočet: dvojice měna a datum přepočtu mimo cílovou měnu, jejich činitele z fx a spojení v dotazu. Pro srovnání
    // s předchozím obdobím se připraví zvlášť, protože jiné záznamy mají jiná data přepočtu.
    const prepare = async (filters: ReportFilter[]) => {
      const base = baseFor(filters)
      const moneyByField = new Map<string, Money>()
      let factors: ConversionFactor[] = []
      let withMoney = base
      if (target) {
        const date = fieldConversionDate(source, today)
        const keys = [...new Set(aggregates.filter((a) => a.field && field(a.field).type === 'money').map((a) => a.field!))]
        const joins: ((q: Q) => Q)[] = []
        for (const [i, key] of keys.entries()) {
          const currency = fieldCurrencyExpr(source, field(key))!
          const pairs = await base()
            .select([sql<string>`${currency}`.as('currency'), sql<string>`to_char(${date}, 'YYYY-MM-DD')`.as('day')])
            .where(sql<boolean>`${currency} <> ${target}`)
            .groupBy([sql`1`, sql`2`])
            .execute()
          const wanted = pairs.map((p) => ({ currency: p.currency as string, date: p.day as string }))
          if (wanted.length && !fxEnabled) throw new ConversionUnavailable()
          const found = wanted.length ? await deps.ports.get(currencyConversionPort)(rtx, wanted, target) : { factors: new Map<string, ConversionFactor>(), missing: [] }
          if (found.missing.length) throw new MissingRate(found.missing.sort((a, b) => (a.date < b.date ? -1 : 1))[0]!)
          const fieldFactors = wanted.map((p) => found.factors.get(factorKey(p))!)
          factors = [...factors, ...fieldFactors]
          const alias = wanted.length ? `fxr${i}` : null
          moneyByField.set(key, { target, currency, alias })
          if (alias) {
            const table = sql`(select * from unnest(${wanted.map((p) => p.currency)}::text[], ${wanted.map((p) => p.date)}::date[], ${fieldFactors.map((f) => f.num)}::numeric[], ${fieldFactors.map((f) => f.den)}::numeric[]) as u(currency, day, num, den))`
            joins.push((q) => q.leftJoin(table.as(alias), (join) => join.on(sql<boolean>`${sql.ref(`${alias}.currency`)} = ${currency} and ${sql.ref(`${alias}.day`)} = ${date}`)))
          }
        }
        if (joins.length) withMoney = () => joins.reduce((q, j) => j(q), base())
      }
      const aggColumns = aggregates.map((a, i) => ({ alias: `a${i}`, expr: aggregateExpr(a.function, a.field ? field(a.field) : null, a.field ? expr(a.field) : null, a.field ? (moneyByField.get(a.field) ?? null) : null) }))
      const totalRow = async () => {
        if (!aggregates.length) return null
        const row = await withMoney().select(aggColumns.map((a) => a.expr.as(a.alias))).executeTakeFirstOrThrow()
        return aggregates.map((a, i) => aggregateCell(a.function, a.field ? field(a.field) : null, row[`a${i}`], target))
      }
      return { base, withMoney, factors, aggColumns, totalRow }
    }
    const current = await prepare(checked.filters)
    const { base, withMoney, aggColumns, totalRow } = current
    const factors = [...current.factors]

    const columns: Column[] = []
    let rawRows: Record<string, unknown>[]
    let subtotalRaw: Record<string, unknown>[] = []
    const groupings = def.groupings ?? []
    if (def.kind === 'tabular') {
      const cols = def.columns!
      cols.forEach((key) => {
        const f = field(key)
        columns.push({ key, role: 'field', field: key, function: null, period: null, type: f.type, ref: f.ref, personal: f.personal })
      })
      let q = base().select([...cols.map((key, i) => expr(key).as(`c${i}`)), expr('id').as('__id')])
      // Měna každého peněžního sloupce, u vlastního pole z hodnoty (ADR-206).
      cols.forEach((key, i) => {
        const currency = fieldCurrencyExpr(source, field(key))
        if (currency) q = q.select(sql`${currency}`.as(`k${i}`))
      })
      for (const s of def.sort ?? []) q = q.orderBy(sql`${collate(field(s.field!), expr(s.field!))} ${sql.raw(s.direction)} nulls last`)
      q = q.orderBy(sql`${expr('id')} asc`)
      rawRows = await q.limit(rowLimit + 1).execute()
    } else {
      const groups = groupings.map((g, i) => ({ alias: `g${i}`, f: field(g.field), expr: groupExpr(field(g.field), expr(g.field), g.period, timeZone), order: groupOrder(field(g.field), expr(g.field), `g${i}`, g.period) }))
      groups.forEach((g, i) => {
        const period = groupings[i]!.period ?? null
        columns.push({ key: `group_${i + 1}`, role: 'group', field: g.f.key, function: null, period, type: period ? 'period' : g.f.type, ref: g.f.ref, personal: g.f.personal })
      })
      if (groups.length) {
        let q = withMoney()
          .select([...groups.map((g) => g.expr.as(g.alias)), ...aggColumns.map((a) => a.expr.as(a.alias))])
          .groupBy(groups.map((_, i) => sql.raw(String(i + 1))))
        const sorted = new Set<number>()
        for (const s of def.sort ?? []) {
          if (s.aggregate !== undefined) q = q.orderBy(sql`${sql.ref(`a${s.aggregate}`)} ${sql.raw(s.direction)} nulls last`)
          else {
            const gi = groupings.findIndex((g) => g.field === s.field)
            sorted.add(gi)
            q = q.orderBy(sql`${groups[gi]!.order} ${sql.raw(s.direction)} nulls last`)
          }
        }
        groups.forEach((g, gi) => {
          if (!sorted.has(gi)) q = q.orderBy(sql`${g.order} asc nulls last`)
        })
        rawRows = await q.limit(rowLimit + 1).execute()
        if (groups.length === 2) {
          const shown = rawRows.slice(0, rowLimit).map((r) => r.g0)
          const keys = [...new Set(shown.filter((v) => v !== null && v !== undefined).map(String))]
          const withNull = shown.some((v) => v === null || v === undefined)
          const g0 = groups[0]!
          subtotalRaw = await withMoney()
            .select([g0.expr.as('g0'), ...aggColumns.map((a) => a.expr.as(a.alias))])
            .where(sql<boolean>`(${g0.expr}::text = any(${keys}::text[]) or (${g0.expr} is null and ${withNull}))`)
            .groupBy(sql`1`)
            .orderBy(sql`${g0.order} asc nulls last`)
            .execute()
        }
      } else {
        rawRows = []
      }
    }
    aggregates.forEach((a, i) => {
      const f = a.field ? field(a.field) : null
      columns.push({ key: `agg_${i + 1}`, role: 'aggregate', field: a.field ?? null, function: a.function, period: null, type: a.function === 'count' ? 'count' : f!.type, ref: null, personal: false })
    })
    const truncated = rawRows.length > rowLimit
    const page = rawRows.slice(0, rowLimit)
    const total = await totalRow()

    // Řádky s hodnotami. Odkazy dostanou popisky až po dotazu, z modulu, který odkazovaný záznam vlastní.
    const refs = new Map<string, Set<string>>()
    const want = (f: CatalogField, v: unknown) => {
      if (v === null || v === undefined || !f.ref) return
      const set = refs.get(f.ref) ?? new Set<string>()
      set.add(String(v))
      refs.set(f.ref, set)
    }
    const cellOf = (f: CatalogField, v: unknown, currency: unknown): Cell => {
      if (v === null || v === undefined) return null
      switch (f.type) {
        case 'ref':
        case 'user':
          want(f, v)
          return { id: String(v), label: null }
        case 'money':
          return { amount: String(v), currency: String(currency) }
        case 'multi_enum':
          return Array.isArray(v) ? v.map(String) : null
        case 'number':
          return decimal(v)
        case 'datetime':
          return v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString()
        case 'boolean':
          return v === true
        default:
          return String(v)
      }
    }
    const rows: { cells: Cell[] }[] = []
    if (def.kind === 'tabular') {
      for (const r of page) rows.push({ cells: [...def.columns!.map((key, i) => cellOf(field(key), r[`c${i}`], r[`k${i}`])), ...aggregates.map(() => null)] })
    } else {
      for (const r of page) {
        rows.push({
          cells: [
            ...groupings.map((g, i) => (g.period ? (r[`g${i}`] as string | null) : cellOf(field(g.field), r[`g${i}`], null))),
            ...aggregates.map((a, i) => aggregateCell(a.function, a.field ? field(a.field) : null, r[`a${i}`], target)),
          ],
        })
      }
    }
    const subtotals = subtotalRaw.map((r) => ({
      cells: [
        groupings[0]!.period ? (r.g0 as string | null) : cellOf(field(groupings[0]!.field), r.g0, null),
        null,
        ...aggregates.map((a, i) => aggregateCell(a.function, a.field ? field(a.field) : null, r[`a${i}`], target)),
      ],
    }))
    const totalCells = total ? { cells: [...(def.kind === 'tabular' ? def.columns!.map(() => null) : groupings.map(() => null)), ...total] } : null

    const labels = await resolveLabels(rtx, ctx, deps.lookups, refs, owners)
    const contextKinds = new Set([...entity.fields.values()].filter((f) => f.label === 'context').map((f) => f.ref))
    const contextLabels = contextKinds.size ? await resolveLabels(rtx, ctx, deps.lookups, new Map([...refs].filter(([k]) => contextKinds.has(k))), null, true) : new Map()
    const fill = (cells: Cell[]) =>
      cells.map((c, i) => {
        const col = columns[i]!
        if (!c || typeof c !== 'object' || !('id' in c) || !col.ref) return c
        const f = entity.fields.get(col.field!)!
        const l = (f.label === 'context' ? contextLabels : labels).get(`${col.ref}|${c.id}`) as LookupLabel | undefined
        return refCell(c.id, col.ref, l)
      })
    for (const r of [...rows, ...subtotals]) r.cells = fill(r.cells)

    const wantsComparison = def.display?.type === 'metric' && def.display.compare === 'previous_period'
    const comparison = wantsComparison
      ? await compare(async (filters) => {
          const prev = await prepare(filters)
          factors.push(...prev.factors)
          return prev.totalRow()
        })
      : null

    const currency = target
      ? {
          mode: def.currency_mode ?? 'legal_entity',
          target,
          converted: factors.length > 0,
          provisional: factors.some((f) => f.provisional),
          rate_date_from: factors.length ? factors.map((f) => f.rateDate).sort()[0]! : null,
          rate_date_to: factors.length ? factors.map((f) => f.rateDate).sort().at(-1)! : null,
        }
      : null
    return { columns, rows, subtotals, total: totalCells, truncated, currency, comparison }
  }

  // Číslo s trendem (ADR-189): stejný výpočet za předchozí období jediného relativního filtru in_period. Víc období
  // by srovnání nejednoznačně posunulo, proto ho výsledek odmítne stavem ambiguous_period.
  async function compare(run: (filters: ReportFilter[]) => Promise<Cell[] | null>) {
    const periods = checked.filters.filter((f) => f.operator === 'in_period' && f.ref_field === undefined)
    if (periods.length !== 1) return { status: periods.length ? 'ambiguous_period' : 'no_period', total: null, current_from: null, current_to: null, previous_from: null, previous_to: null }
    const p = periods[0]!
    const v = p.value as PeriodValue
    const previous = { ...p, value: previousPeriod(v) }
    const cells = await run(checked.filters.map((f) => (f === p ? previous : f)))
    const cur = periodOf(today, v)
    const prev = periodOf(today, previous.value)
    const last = (to: string) => iso(addDays(toDate(to), -1))
    return { status: 'ok', total: cells ? { cells } : null, current_from: cur.from, current_to: last(cur.to), previous_from: prev.from, previous_to: last(prev.to) }
  }
}

function aggregateCell(fn: string, f: CatalogField | null, v: unknown, target: string | null): Cell {
  if (fn === 'count') return Number(v ?? 0)
  if (v === null || v === undefined) return null
  if (f!.type === 'money') return { amount: String(v), currency: target! }
  if (f!.type === 'number') return decimal(v)
  if (f!.type === 'datetime') return v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString()
  return String(v)
}

function refCell(id: string, kind: string, l: LookupLabel | undefined): RefCell {
  if (kind === 'activity' || kind === 'task') return { id, label: null }
  if (!l) return { id, label: null, restricted: true }
  return {
    id,
    label: l.label,
    ...(l.translations && Object.keys(l.translations).length ? { label_translations: l.translations } : {}),
    ...(l.anonymized ? { anonymized: true } : {}),
    ...(l.restricted ? { restricted: true } : {}),
  }
}

// Nejvíc id v jednom dotazu na popisky. Postgres přijme nejvýš 65 535 parametrů dotazu.
const LABEL_BATCH = 10_000

// Popisky odkazů podle druhu. Popisek záznamu vyžaduje oprávnění ke čtení jeho entity a záznam v rozsahu dat,
// popisek v kontextu záznamu podle ADR-113 ne (context).
export async function resolveLabels(db: Db | Tx, ctx: RequestContext, lookups: Map<string, ReportLookup>, refs: Map<string, Set<string>>, owners: string[] | null, context = false) {
  const out = new Map<string, LookupLabel>()
  for (const [kind, set] of refs) {
    const ids = [...set]
    if (kind === 'user') {
      const names = new Map<string, string>()
      for (let i = 0; i < ids.length; i += LABEL_BATCH) for (const [k, v] of await userDisplayNames(db, ids.slice(i, i + LABEL_BATCH))) names.set(k, v)
      for (const id of ids) out.set(`user|${id}`, names.has(id) ? { label: names.get(id)! } : { label: null })
      continue
    }
    const lookup = lookups.get(kind)
    if (!lookup) continue
    if (!context && lookup.permission && !ctx.principal.has(lookup.permission)) {
      for (const id of ids) out.set(`${kind}|${id}`, { label: null, restricted: true })
      continue
    }
    // Po dávkách, protože export může nést desítky tisíc odkazů a jeden dotaz by překročil počet parametrů Postgresu.
    for (let i = 0; i < ids.length; i += LABEL_BATCH) {
      const batch = ids.slice(i, i + LABEL_BATCH)
      const labels = await lookup.labels(db, batch, owners)
      for (const id of batch) out.set(`${kind}|${id}`, labels.get(id) ?? { label: null, restricted: true })
    }
  }
  return out
}

// Cílová měna peněžních agregací (ADR-186). group je vždy group_currency. legal_entity je společná měna subjektů,
// které report zahrnuje: všech subjektů, nebo jen subjektů z filtru eq a in nad polem právního subjektu. Bez společné
// měny group_currency. Měna se neodvozuje z dat, aby se report nepřepínal mezi měnami podle toho, co právě obsahuje.
async function targetCurrency(ctx: RequestContext, source: ReportSource, checked: CheckedDefinition): Promise<string> {
  const group = await ctx.policies.get<string>('group_currency')
  if ((checked.def.currency_mode ?? 'legal_entity') === 'group') return group
  const currencies = await legalEntityCurrencies(ctx.db)
  let ids = [...currencies.keys()]
  for (const flt of checked.filters) {
    // Subjekt přes odkaz cílovou měnu neurčuje, jen přímý filtr (ADR-187 bod 6).
    if (flt.field !== source.legalEntityField || flt.ref_field !== undefined) continue
    if (flt.operator === 'eq') ids = ids.filter((id) => id === flt.value)
    if (flt.operator === 'in') ids = ids.filter((id) => (flt.value as string[]).includes(id))
  }
  const distinct = new Set(ids.map((id) => currencies.get(id)!))
  return distinct.size === 1 ? [...distinct][0]! : group
}
