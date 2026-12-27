import { randomUUID } from 'node:crypto'
import type { Selectable } from 'kysely'
import { implement, replayById, type Gauge, type ModuleDefinition } from '../../platform/modules.js'
import type { Database, Db, Tx } from '../../platform/db.js'
import type { FxConfig } from '../../platform/config.js'
import { OutboundDeferred, type OutboundGateway } from '../../platform/outbound.js'
import type { OwnTransactionJob } from '../../platform/scheduler.js'
import { msg, ProblemError, problems } from '../../platform/problem.js'
import { etag } from '../../platform/http.js'
import { writeAudit } from '../../platform/audit.js'
import { fromCents, toCents } from '../../platform/money.js'
import { addDays, localDate, localMinutes, workingDaysBetween, zonedToUtc, type CalendarSpec } from '../../platform/business-time.js'
import { calendarSpec, CZECH_CALENDAR_ID } from '../core/index.js'
import { cnbClient, CnbError, type CnbClient, type CnbList } from './cnb.js'
import { confirmDays, conversionFactors, convertMoney, lastConfirmedDay, latestListCurrencies, latestListDate, listFor, normalizeRate, ratesOf, seriesOf, storeList } from './rates.js'
import { currencyCatalogPort } from '../settings/ports.js'
import { currencyConversionPort } from '../../platform/reports.js'

export { convertMoney, conversionDate, convertCents, crossRate, type Conversion, type ConversionFailure } from './rates.js'

// Modul fx (ADR-177). Konektor na kurzovní lístek ČNB: denní úloha stáhne lístek přes bránu odchozích volání (ADR-163)
// a uloží ho s datem vyhlášení, admin si vyžádá doplnění historie za období a ostatní moduly přepočítávají částky přes
// CZK k datu. Kill switch modul zastaví bez nasazení (ADR-137), přepočet pak vrací 503 module-disabled.

// ČNB vyhlašuje kurzy v pracovní dny kolem 14:30 pražského času. Jsou to fakta o zdroji, ne pravidla firmy.
export const CNB_TIME_ZONE = 'Europe/Prague'
const PUBLISHED_AT = 14 * 60 + 30
// Do této doby se dnešní lístek ještě nepovažuje za chybějící, ČNB vyhlášení občas o desítky minut posune. Od této doby
// se také potvrdí dnešek bez vyhlášení (ADR-179), takže ukazatel alertu i potvrzení dne rozhodují ve stejný okamžik.
const EXPECTED_BY = 15 * 60 + 30
// Nejvíc lístků za jeden běh denní úlohy. Delší výpadek doplní admin přes /v1/settings/exchange-rates/fetches.
const MAX_DAILY_REQUESTS = 40
// Nejdelší období jednoho doplnění, roční soubory ČNB sahají do roku 1991.
const MAX_FETCH_DAYS = 3660
const FIRST_YEAR = 1991
const MISSING_CAP = 30
// Jak dlouho se uchovávají běhy denní úlohy (ADR-179). Stejně dlouho jako zpracované události (ADR-61).
const RUN_RETENTION_DAYS = 30

type FetchRow = Selectable<Database['fx.fetches']>
type RunRow = Selectable<Database['fx.daily_runs']>
type RunResult = 'completed' | 'up_to_date' | 'deferred' | 'failed'

// Běh denní úlohy pro API. Kód chyby vidí jen správce, ostatním vrací null (ADR-179).
function toRun(r: RunRow, admin: boolean) {
  return {
    id: r.id,
    started_at: new Date(r.started_at).toISOString(),
    finished_at: new Date(r.finished_at).toISOString(),
    result: r.result,
    rate_date: r.rate_date,
    currencies: r.currencies,
    lists_stored: r.lists_stored,
    days_confirmed: r.days_confirmed,
    error_code: admin ? r.error_code : null,
  }
}

function toFetch(r: FetchRow) {
  return {
    id: r.id,
    from: r.date_from,
    to: r.date_to,
    status: r.status,
    lists_stored: r.lists_stored,
    rates_inserted: r.rates_inserted,
    rates_updated: r.rates_updated,
    days_confirmed: r.days_confirmed,
    error_code: r.error_code,
    requested_by: r.requested_by,
    created_at: new Date(r.created_at).toISOString(),
    finished_at: r.finished_at ? new Date(r.finished_at).toISOString() : null,
    version: r.version,
  }
}

const missingRates = () => new ProblemError(404, 'exchange-rate-missing', msg('api.fx.kurz_k_datu_chybi'))

// Kalendář dnů vyhlášení ČNB (ADR-179). ČNB vyhlašuje podle českých pracovních dnů bez ohledu na právní subjekt, proto je
// to vždy kalendář CZ z jádra, ne kalendář subjektu. Čte ho denní úloha, ruční stažení i ukazatel alertu, aby měly jeden
// zdroj pravdy o svátcích.
export const publicationCalendar = (db: Db | Tx): Promise<CalendarSpec> => calendarSpec(db, CZECH_CALENDAR_ID)

// Počet českých pracovních dnů po posledním lístku lastList a po posledním potvrzeném dni lastConfirmed, za které už měl
// být vyhlášený nový lístek: dnešek se počítá od 15:30, jinak jen dny do včerejška. Potvrzený den je rozhodnutý, takže
// pozdější změna kalendáře CZ ho znovu nevyhodnotí. Bez lístku strop. Z této hodnoty vychází ukazatel alertu
// i potvrzení dneška bez vyhlášení.
export function missingWorkingDays(spec: CalendarSpec, lastList: string | null, lastConfirmed: string | null, at: number): number {
  if (!lastList) return MISSING_CAP
  const today = localDate(at, CNB_TIME_ZONE)
  const expected = localMinutes(at, CNB_TIME_ZONE) >= EXPECTED_BY ? today : addDays(today, -1)
  const from = lastConfirmed && lastConfirmed > lastList ? lastConfirmed : lastList
  return workingDaysBetween(spec, from, expected, MISSING_CAP)
}

// Poslední den, který lze potvrdit lístkem lastList (ADR-177, ADR-179). Dnešek s dnešním lístkem, nebo od 15:30 bez
// vyhlášení, když od lístku nechybí žádný český pracovní den (dnešek je víkend nebo svátek). Jinak včerejšek, protože
// ČNB dnešní lístek může ještě vyhlásit.
export function confirmableUntil(spec: CalendarSpec, lastList: string | undefined, lastConfirmed: string | null, at: number): string {
  const today = localDate(at, CNB_TIME_ZONE)
  if (lastList === today) return today
  if (lastList && localMinutes(at, CNB_TIME_ZONE) >= EXPECTED_BY && missingWorkingDays(spec, lastList, lastConfirmed, at) === 0) return today
  return addDays(today, -1)
}

// Potvrdí dny from až to lístkem listDate. Dnešek potvrzený bez vyhlášení dostane verzi kalendáře CZ, podle které se
// rozhodl, ostatní dny null.
async function confirmThrough(tx: Tx, listDate: string, from: string, to: string, today: string, spec: CalendarSpec): Promise<number> {
  if (to < today || listDate === today) return confirmDays(tx, listDate, from, to)
  return (await confirmDays(tx, listDate, from, addDays(today, -1))) + (from <= today ? await confirmDays(tx, listDate, today, today, spec.version) : 0)
}

type DailyRun = { lists: number; days: number; rateDate: string | null; currencies: number | null }

// Denní úloha (ADR-177): od dnešního dne zpět po poslední potvrzený den stáhne lístky, které chybí. Jeden požadavek
// na den D vrátí lístek L <= D a potvrdí všechny dny L až D, takže víkend a svátek stojí jediný požadavek. Před 14:30
// se dnešek nestahuje. Prázdná databáze začne jen posledním lístkem, historii doplní admin. Dnešek bez vyhlášení
// potvrdí od 15:30 podle kalendáře CZ (ADR-179).
async function fetchDaily(client: CnbClient, ctx: Parameters<OwnTransactionJob['run']>[0], at: number, run: DailyRun): Promise<RunResult> {
  const today = localDate(at, CNB_TIME_ZONE)
  const last = await lastConfirmedDay(ctx.db)
  let upper = localMinutes(at, CNB_TIME_ZONE) < PUBLISHED_AT ? addDays(today, -1) : today
  const deadline = Date.now() + 300_000
  for (let i = 0; i < MAX_DAILY_REQUESTS && !(last && upper <= last); i++) {
    let list: CnbList
    try {
      list = await client.daily(upper, { pool: 'bulk', signal: ctx.signal, deadline })
    } catch (e) {
      if (e instanceof OutboundDeferred) return 'deferred'
      throw e
    }
    if (list.date > upper) throw new CnbError('invalid_response')
    if (run.rateDate === null) Object.assign(run, { rateDate: list.date, currencies: list.rates.length })
    const day = upper
    await ctx.transaction(async (jc) => {
      await storeList(jc.tx, list)
      // Kalendář se čte ve stejné transakci jako potvrzení, takže potvrzený den odpovídá jedné verzi kalendáře.
      const spec = await publicationCalendar(jc.tx)
      const until = day === today ? confirmableUntil(spec, list.date, last, at) : day
      run.days += await confirmThrough(jc.tx, list.date, list.date, until, today, spec)
    })
    run.lists++
    if (!last) break
    upper = addDays(list.date, -1)
  }
  return run.lists ? 'completed' : 'up_to_date'
}

// Úloha zapíše každý dokončený běh do fx.daily_runs pro obrazovku Kurzy měn (ADR-179): výsledek, den a počet měn lístku
// a kód chyby bez textu odpovědi. Chybu po zápisu znovu vyhodí, aby ji plánovač zalogoval a provoz ji našel podle
// postupu v docs/provoz/kurzy.md. Běh přerušený ukončením podu se nezapisuje, dokončí ho další běh. Starší běhy maže.
export function cnbDailyJob(client: CnbClient | null, now: () => number = Date.now): OwnTransactionJob {
  return {
    name: 'fx.cnb_daily',
    intervalSeconds: 1800,
    transactions: 'own',
    leaseSeconds: 600,
    async run(ctx) {
      if (!client) throw new Error('Konektor kurzů nemá bránu odchozích volání')
      const at = now()
      const run: DailyRun = { lists: 0, days: 0, rateDate: null, currencies: null }
      let result: RunResult
      let errorCode: string | null = null
      let failure: unknown = null
      try {
        result = await fetchDaily(client, ctx, at, run)
      } catch (e) {
        if (ctx.signal.aborted) throw e
        failure = e
        result = 'failed'
        errorCode = e instanceof CnbError ? e.code : 'internal'
      }
      try {
        await ctx.transaction(async (jc) => {
          await jc.tx.insertInto('fx.daily_runs').values({ id: randomUUID(), started_at: new Date(at), finished_at: new Date(now()), result, rate_date: run.rateDate, currencies: run.currencies, lists_stored: run.lists, days_confirmed: run.days, error_code: errorCode }).execute()
          await jc.tx.deleteFrom('fx.daily_runs').where('started_at', '<', new Date(at - RUN_RETENTION_DAYS * 86_400_000)).execute()
        })
      } catch (e) {
        // Zápis běhu, který sám selhal (například ztrátou lease), nesmí zakrýt původní chybu.
        if (!failure) throw e
      }
      if (failure) throw failure
      return run.lists
    },
  }
}

// Doplnění za období z ročních souborů ČNB (ADR-177). Rok před začátkem období se stáhne kvůli lístku platnému k prvním
// dnům období (1. ledna je vždy svátek). Každý rok se ukládá ve vlastní transakci, opakování nic nezdvojí.
async function processFetch(client: CnbClient, ctx: Parameters<OwnTransactionJob['run']>[0], f: FetchRow, at: number): Promise<void> {
  const today = localDate(at, CNB_TIME_ZONE)
  const spec = await publicationCalendar(ctx.db)
  const lastConfirmed = await lastConfirmedDay(ctx.db)
  const fromYear = Number(f.date_from.slice(0, 4))
  const toYear = Number(f.date_to.slice(0, 4))
  const totals = { lists_stored: 0, rates_inserted: 0, rates_updated: 0, days_confirmed: 0 }
  let previous: CnbList | undefined
  const stored = new Set<string>()
  const deadline = Date.now() + 240_000
  const call = { pool: 'bulk' as const, signal: ctx.signal, deadline }
  if (fromYear > FIRST_YEAR) previous = (await client.year(fromYear - 1, call)).at(-1)
  for (let year = fromYear; year <= toYear; year++) {
    const lists = await client.year(year, call)
    // Dnešek potvrdí stejné pravidlo jako denní úloha: dnešní lístek, nebo od 15:30 den bez vyhlášení podle kalendáře CZ.
    const lastList = [...(previous ? [previous] : []), ...lists].filter((l) => l.date <= today).at(-1)?.date
    const until = [f.date_to, `${year}-12-31`, confirmableUntil(spec, lastList, lastConfirmed, at)].sort()[0]!
    const start = [f.date_from, `${year}-01-01`].sort()[1]!
    await ctx.transaction(async (jc) => {
      const all = previous ? [previous, ...lists] : lists
      // Lístky, které platí pro některý den období: poslední před začátkem a všechny do konce období.
      const firstNeeded = [...all].reverse().find((l) => l.date <= start)?.date ?? all[0]?.date
      for (const l of all) {
        if (!firstNeeded || l.date < firstNeeded || l.date > until || stored.has(l.date)) continue
        const r = await storeList(jc.tx, l)
        stored.add(l.date)
        totals.lists_stored++
        totals.rates_inserted += r.inserted
        totals.rates_updated += r.updated
      }
      // Každý den období potvrdí lístek, který k němu platí.
      for (let i = 0; i < all.length; i++) {
        const l = all[i]!
        const next = all[i + 1]
        const from = [l.date, start].sort()[1]!
        const to = [next ? addDays(next.date, -1) : until, until].sort()[0]!
        totals.days_confirmed += await confirmThrough(jc.tx, l.date, from, to, today, spec)
      }
    })
    previous = lists.at(-1) ?? previous
  }
  await ctx.transaction(async (jc) => {
    await jc.tx.updateTable('fx.fetches').set({ ...totals, status: 'completed', finished_at: new Date(), version: f.version + 1 }).where('id', '=', f.id).execute()
    await jc.audit('fx.fetch_completed', 'exchange_rate_fetch', f.id, [], `lists=${totals.lists_stored}`)
  })
}

// Úloha ručních stažení: zpracuje nejstarší čekající nebo přerušené stažení. Chyba zdroje ho ukončí jako failed s kódem.
export function fetchesJob(client: CnbClient | null, now: () => number = Date.now): OwnTransactionJob {
  return {
    name: 'fx.fetches',
    intervalSeconds: 15,
    transactions: 'own',
    leaseSeconds: 600,
    async run(ctx) {
      const f = await ctx.db.selectFrom('fx.fetches').selectAll().where('status', 'in', ['queued', 'running']).orderBy('created_at').limit(1).executeTakeFirst()
      if (!f) return 0
      if (!client) throw new Error('Konektor kurzů nemá bránu odchozích volání')
      if (f.status === 'queued') await ctx.transaction((jc) => jc.tx.updateTable('fx.fetches').set({ status: 'running', version: f.version + 1 }).where('id', '=', f.id).execute())
      const running = { ...f, status: 'running', version: f.status === 'queued' ? f.version + 1 : f.version }
      try {
        await processFetch(client, ctx, running, now())
      } catch (e) {
        if (e instanceof OutboundDeferred || ctx.signal.aborted) return 0
        if (!(e instanceof CnbError)) throw e
        await ctx.transaction(async (jc) => {
          await jc.tx.updateTable('fx.fetches').set({ status: 'failed', error_code: e.code, finished_at: new Date(), version: running.version + 1 }).where('id', '=', f.id).execute()
          await jc.audit('fx.fetch_failed', 'exchange_rate_fetch', f.id, [], e.code)
        })
      }
      return 1
    },
  }
}

// Počet českých pracovních dnů, za které chybí lístek (ADR-177). Dnešek se počítá až po 15:30 pražského času. Svátky
// a víkendy bere z kalendáře CZ stejnou funkcí jako potvrzení dneška (ADR-179), takže po víkendu nebo svátku ukazatel
// nevzroste a nula po 15:30 znamená, že úloha dnešek potvrdila nebo potvrdí. Bez lístků vrací strop 30.
export function missingWorkingDaysGauge(now: () => number = Date.now): Gauge {
  return {
    name: 'crm_fx_rates_missing_working_days',
    help: 'Počet českých pracovních dnů od posledního uloženého kurzovního lístku ČNB, za které lístek chybí',
    async read(db: Db) {
      const at = now()
      return missingWorkingDays(await publicationCalendar(db), await latestListDate(db), await lastConfirmedDay(db), at)
    },
  }
}

export function lastRateAgeGauge(now: () => number = Date.now): Gauge {
  return {
    name: 'crm_fx_last_rate_age_seconds',
    help: 'Stáří posledního uloženého kurzovního lístku ČNB od jeho vyhlášení ve 14:30 v sekundách, bez lístku 0',
    async read(db: Db) {
      const last = await latestListDate(db)
      return last ? Math.max(0, Math.round((now() - zonedToUtc(last, PUBLISHED_AT, CNB_TIME_ZONE)) / 1000)) : 0
    },
  }
}

export type FxDeps = { config?: FxConfig; outbound?: OutboundGateway; now?: () => number }

export function createFxModule(deps: FxDeps = {}): ModuleDefinition {
  const client = deps.config && deps.outbound ? cnbClient(deps.config, deps.outbound) : null
  const now = deps.now ?? Date.now
  return {
    id: 'fx',
    category: 'connector',
    dependsOn: ['platform', 'core', 'settings'],
    migrations: 'fx',
    // Přepočet pro reporty přes volitelný port platformy (ADR-162, ADR-186).
    implements: [implement(currencyCatalogPort, latestListCurrencies), implement(currencyConversionPort, conversionFactors)],
    personalData: false,
    erasurePhase: null,
    // Klasifikace sloupců pro anonymizaci kopie databáze v sandboxu (ADR-213).
    anonymization: {
      personal: {},
      safe: [
        'fx.rates.currency',
        'fx.daily_runs.error_code',
        'fx.daily_runs.result',
        'fx.fetches.error_code',
        'fx.fetches.status',
        'fx.lists.source',
      ],
    },
    jobs: [cnbDailyJob(client, now), fetchesJob(client, now)],
    gauges: [missingWorkingDaysGauge(now), lastRateAgeGauge(now)],
    replays: { createExchangeRateFetch: replayById('getExchangeRateFetch') },
    operations: {
      // Kurzy platné k datu, bez data k dnešku v pásmu firmy.
      async listExchangeRates(ctx) {
        const date: string = ctx.query.date ?? (await ctx.policies.today())
        const list = await listFor(ctx.db, date)
        if (!list) throw missingRates()
        const rates = await ratesOf(ctx.db, list.listDate)
        const items = [...rates].sort(([a], [b]) => (a < b ? -1 : 1)).map(([currency, r]) => ({ currency, amount: r.amount, rate: r.rate }))
        return { status: 200, body: { date, rate_date: list.listDate, provisional: list.provisional, source: 'cnb', base_currency: 'CZK', items } }
      },

      // Kurzy jedné měny ve dnech vyhlášení za období, nejvýš rok.
      async getExchangeRateSeries(ctx) {
        const { from, to } = ctx.query as { from: string; to: string }
        if (from > to) throw problems.validation([{ field: 'to', message: msg('api.fx.konec_pred_zacatkem') }])
        if (addDays(from, 366) < to) throw problems.validation([{ field: 'to', message: msg('api.fx.obdobi_nejvys_rok') }])
        const rows = await seriesOf(ctx.db, ctx.params.currency, from, to)
        return { status: 200, body: { currency: ctx.params.currency, from, to, source: 'cnb', items: rows.map((r) => ({ rate_date: r.list_date, amount: r.amount, rate: normalizeRate(r.rate) })) } }
      },

      // Přepočet částky k datu přes CZK. Bez cílové měny do měny skupiny z politiky group_currency, bez data k dnešku.
      async convertCurrency(ctx) {
        const q = ctx.query as { amount: string; from: string; to?: string; date?: string }
        const target = q.to ?? (await ctx.policies.get<string>('group_currency'))
        const date = q.date ?? (await ctx.policies.today())
        const r = await convertMoney(ctx.db, { amount: q.amount, currency: q.from }, target, date)
        if (r === 'no_rates') throw missingRates()
        if (r === 'unknown_from' || r === 'unknown_to') throw problems.validation([{ field: r === 'unknown_from' ? 'from' : 'to', message: msg('api.fx.mena_neni_v_listku') }])
        return { status: 200, body: { amount: { amount: fromCents(toCents(q.amount)), currency: q.from }, result: { amount: r.amount, currency: r.currency }, rate: r.rate, date, rate_date: r.rate_date, provisional: r.provisional, source: 'cnb' } }
      },

      // Poslední běhy denní úlohy (ADR-179). Výsledek a čas vidí každý přihlášený, kód chyby jen správce.
      async listExchangeRateRuns(ctx) {
        const admin = ctx.principal.has('crm:settings:admin')
        const rows = await ctx.db.selectFrom('fx.daily_runs').selectAll().orderBy('started_at', 'desc').orderBy('id', 'desc').limit(20).execute()
        return { status: 200, body: { items: rows.map((r) => toRun(r, admin)) } }
      },

      async listExchangeRateFetches(ctx) {
        const rows = await ctx.db.selectFrom('fx.fetches').selectAll().orderBy('created_at', 'desc').orderBy('id', 'desc').limit(20).execute()
        return { status: 200, body: { items: rows.map(toFetch) } }
      },

      async getExchangeRateFetch(ctx) {
        const row = await ctx.db.selectFrom('fx.fetches').selectAll().where('id', '=', ctx.params.id).executeTakeFirst()
        if (!row) throw problems.notFound()
        return { status: 200, body: toFetch(row), headers: { ETag: etag(row.version) } }
      },

      // Ruční stažení nebo doplnění za období (ADR-177). Zpracuje ho úloha fx.fetches mimo transakci požadavku, protože
      // síťová volání by držela transakci. Konec období nejpozději dnes v pásmu ČNB.
      async createExchangeRateFetch(ctx) {
        const tx = ctx.db as Tx
        const b = ctx.body as { from: string; to: string }
        const today = localDate(now(), CNB_TIME_ZONE)
        const errors = []
        if (b.from > b.to) errors.push({ field: 'to', message: msg('api.fx.konec_pred_zacatkem') })
        if (b.to > today) errors.push({ field: 'to', message: msg('api.fx.konec_v_budoucnu') })
        if (b.from < `${FIRST_YEAR}-01-01`) errors.push({ field: 'from', message: msg('api.fx.zacatek_pred_1991') })
        if (addDays(b.from, MAX_FETCH_DAYS) < b.to) errors.push({ field: 'to', message: msg('api.fx.obdobi_nejvys_deset_let') })
        if (errors.length) throw problems.validation(errors)
        const row = await tx.insertInto('fx.fetches').values({ id: randomUUID(), date_from: b.from, date_to: b.to, status: 'queued', error_code: null, requested_by: ctx.principal.id, finished_at: null }).returningAll().executeTakeFirstOrThrow()
        await writeAudit(tx, { actorType: 'user', actorId: ctx.principal.id, action: 'fx.fetch_requested', entityType: 'exchange_rate_fetch', entityId: row.id, changedFields: ['from', 'to'], reason: `${b.from}..${b.to}`, correlationId: ctx.correlationId })
        return { status: 202, body: toFetch(row), headers: { ETag: etag(row.version) } }
      },
    },
  }
}

