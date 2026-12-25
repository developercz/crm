import type { CurrencyConversion, ExchangeRateFetch, ExchangeRateFetchCreate, ExchangeRateList, ExchangeRateRun, ExchangeRateSeries, WorkCalendar } from '../src/api/types'
import type { Query } from '../src/api/client'
import { apiProblem, forbidden, moduleDisabled } from './problem'
import { ruleDate } from './fakeCalendars'
import { addDays, zonedInput } from '../src/i18n/format'

// Kurzy ČNB v paměti pro testy obrazovek a ukázku (ADR-177). Tvar odpovídá kontraktu v1.42 a pravidla kurzu k datu
// pravidlům API (apps/api/src/modules/fx/rates.ts): potvrzený den má svůj lístek, víkend a svátek lístek posledního
// pracovního dne, den po posledním potvrzeném dni dostane poslední lístek s provisional a nepotvrzený den uvnitř nebo
// před historií vrací 404 exchange-rate-missing. Historie začíná sto dní před dneškem a končí včerejškem, dnešní
// lístek ještě není, takže kurz pro dnešek v pracovní den je předběžný. Dnešek bez vyhlášení (víkend, svátek podle
// živého kalendáře CZ ukázky) se od 15:30 potvrdí lístkem posledního pracovního dne jako v denní úloze API (ADR-179)
// a zapíše se běh. Potvrzený den pozdější změna kalendáře nezmění. Kurzy kolísají kolem hodnot podobných lístku ČNB
// z prosince 2026 včetně kurzů za 100 a 1000 jednotek. Pracovník ručních stažení je funkce advance, kterou test volá
// ručně a ukázka v intervalu.
const BASE: [string, number, number][] = [
  ['AUD', 1, 13.712], ['BRL', 1, 3.794], ['CAD', 1, 15.018], ['CHF', 1, 26.071], ['CNY', 1, 2.893], ['DKK', 1, 3.255],
  ['EUR', 1, 24.31], ['GBP', 1, 27.954], ['HKD', 1, 2.687], ['HUF', 100, 6.214], ['IDR', 1000, 1.262], ['ILS', 1, 6.312],
  ['INR', 100, 23.975], ['ISK', 100, 16.524], ['JPY', 100, 13.481], ['KRW', 100, 1.447], ['MXN', 1, 1.152], ['MYR', 1, 4.912],
  ['NOK', 1, 2.048], ['NZD', 1, 12.118], ['PHP', 100, 35.674], ['PLN', 1, 5.752], ['RON', 1, 4.781], ['SEK', 1, 2.214],
  ['SGD', 1, 16.087], ['THB', 100, 64.128], ['TRY', 100, 48.913], ['USD', 1, 20.895], ['XDR', 1, 28.512], ['ZAR', 1, 1.198],
]
const CNB_TIME_ZONE = 'Europe/Prague'
const FIRST_DATE = '1991-01-01'
const PUBLISHED_AT = 14 * 60 + 30
// Od této doby se dnešek bez vyhlášení potvrdí podle kalendáře CZ, stejně jako v API.
const EXPECTED_BY = 15 * 60 + 30

type Rate = { amount: number; rate: string }

// Den a minuta pražského času přes společné formátování (RRRR-MM-DDTHH:MM v pásmu ČNB).
const pragueNow = () => {
  const local = zonedInput(new Date(), CNB_TIME_ZONE)
  return { date: local.slice(0, 10), minutes: Number(local.slice(11, 13)) * 60 + Number(local.slice(14, 16)) }
}

// Pracovní den podle živého kalendáře CZ ukázky, stejně jako dny vyhlášení v API. Svátky roku se počítají pro každou
// verzi kalendáře zvlášť, takže úprava kalendáře na obrazovce kalendářů platí hned.
const holidays = new Map<string, Set<string>>()
function workingDay(cal: WorkCalendar, date: string): boolean {
  const iso = new Date(`${date}T00:00:00Z`).getUTCDay() || 7
  if (!cal.weekdays.includes(iso)) return false
  const year = Number(date.slice(0, 4))
  const key = `${cal.version}:${year}`
  if (!holidays.has(key)) holidays.set(key, new Set(cal.holidays.map((r) => ruleDate(r, year)).filter((d): d is string => !!d)))
  return !holidays.get(key)!.has(date)
}

// Kurz na tři desetinná místa bez nadbytečných nul jako normalizeRate v API. Tvar dat API, ne zobrazení.
const normalize = (n: number) => String(Math.round(n * 1000) / 1000)
function rateOn(currency: string, base: number, date: string): string {
  const i = Date.parse(`${date}T00:00:00Z`) / 86_400_000
  const h = [...currency].reduce((a, c) => a + c.charCodeAt(0), 0)
  return normalize(base * (1 + 0.012 * Math.sin(i / 9 + h) + 0.004 * Math.sin(i / 2.3 + h / 7)))
}
const listOf = (date: string) => new Map<string, Rate>(BASE.map(([c, amount, base]) => [c, { amount, rate: rateOn(c, base, date) }]))

// Přepočet přes CZK v celých číslech se zaokrouhlením polovina od nuly jako convertCents a crossRate v API.
const scaled = (rate: string) => {
  const [i, f = ''] = rate.split('.')
  return BigInt(i!) * 10_000n + BigInt(f.padEnd(4, '0').slice(0, 4))
}
function divRound(num: bigint, den: bigint): bigint {
  const negative = num < 0n !== den < 0n
  const n = num < 0n ? -num : num
  const d = den < 0n ? -den : den
  let q = n / d
  if ((n % d) * 2n >= d) q += 1n
  return negative ? -q : q
}
const toCents = (amount: string) => {
  const negative = amount.startsWith('-')
  const [i, f = ''] = amount.replace('-', '').split('.')
  const cents = BigInt(i!) * 100n + BigInt(f.padEnd(2, '0'))
  return negative ? -cents : cents
}
const fromCents = (c: bigint) => {
  const negative = c < 0n
  const a = negative ? -c : c
  return `${negative ? '-' : ''}${a / 100n}.${(a % 100n).toString().padStart(2, '0')}`
}

export function fakeFx(deps: { me: string; other: string; can(permission: string): boolean; enabled(): boolean; groupCurrency(): string; czCalendar(): WorkCalendar }) {
  const isWorkingDay = (date: string) => workingDay(deps.czCalendar(), date)
  const lists = new Map<string, Map<string, Rate>>()
  const days = new Map<string, string>()
  const { date: today } = pragueNow()
  const yesterday = addDays(today, -1)
  let first = addDays(today, -100)
  while (!isWorkingDay(first)) first = addDays(first, 1)
  for (let d = first; d <= yesterday; d = addDays(d, 1)) {
    if (isWorkingDay(d)) lists.set(d, listOf(d))
    days.set(d, [...lists.keys()].filter((l) => l <= d).sort().at(-1)!)
  }
  const fetches: ExchangeRateFetch[] = [
    { id: '9a000000-0000-4000-8000-000000000002', from: addDays(today, -14), to: addDays(today, -14), status: 'failed', lists_stored: 0, rates_inserted: 0, rates_updated: 0, days_confirmed: 0, error_code: 'timeout', requested_by: deps.me, created_at: `${addDays(today, -14)}T08:00:00Z`, finished_at: `${addDays(today, -14)}T08:00:16Z`, version: 3 },
    { id: '9a000000-0000-4000-8000-000000000001', from: first, to: addDays(today, -21), status: 'completed', lists_stored: 55, rates_inserted: 1650, rates_updated: 0, days_confirmed: 79, error_code: null, requested_by: deps.other, created_at: `${addDays(today, -20)}T09:12:00Z`, finished_at: `${addDays(today, -20)}T09:12:41Z`, version: 3 },
  ]
  // Kód chyby, kterým skončí další zpracované stažení, například timeout při nedostupné ČNB.
  let failNext: ExchangeRateFetch['error_code'] = null
  // Běhy denní úlohy od nejnovějšího: dnešní běh bez práce a včerejší stažení lístku. Časy jsou v UTC pro zimní čas.
  const lastList = [...lists.keys()].sort().at(-1)!
  const runs: ExchangeRateRun[] = [
    { id: '9b000000-0000-4000-8000-000000000002', started_at: new Date(Date.now() - 600_000).toISOString(), finished_at: new Date(Date.now() - 599_000).toISOString(), result: 'up_to_date', rate_date: null, currencies: null, lists_stored: 0, days_confirmed: 0, error_code: null },
    { id: '9b000000-0000-4000-8000-000000000001', started_at: `${lastList}T13:35:00Z`, finished_at: `${lastList}T13:35:01Z`, result: 'completed', rate_date: lastList, currencies: BASE.length, lists_stored: 1, days_confirmed: 1, error_code: null },
  ]

  // Denní úloha: dnešek bez vyhlášení se od 15:30 potvrdí lístkem posledního pracovního dne, když od něj podle kalendáře CZ
  // nechybí žádný pracovní den. Pracovní den bez dnešního lístku zůstane předběžný.
  function confirmableWithoutList(now: { date: string; minutes: number }): boolean {
    const last = lastConfirmed()
    if (!last || now.minutes < EXPECTED_BY || isWorkingDay(now.date)) return false
    for (let d = addDays(last, 1); d < now.date; d = addDays(d, 1)) if (isWorkingDay(d)) return false
    return true
  }
  function daily() {
    const now = pragueNow()
    const last = lastConfirmed()
    if (!last || days.has(now.date) || !confirmableWithoutList(now)) return
    const listDate = [...lists.keys()].sort().at(-1)!
    let confirmed = 0
    for (let d = addDays(last, 1); d <= now.date; d = addDays(d, 1), confirmed++) days.set(d, listDate)
    const at = new Date().toISOString()
    runs.unshift({ id: crypto.randomUUID(), started_at: at, finished_at: at, result: 'completed', rate_date: listDate, currencies: BASE.length, lists_stored: 1, days_confirmed: confirmed, error_code: null })
  }

  const lastConfirmed = () => [...days.keys()].sort().at(-1) ?? null
  // Lístek platný k datu podle listFor v API.
  function listFor(date: string): { listDate: string; provisional: boolean } | null {
    const day = days.get(date)
    if (day) return { listDate: day, provisional: false }
    const last = lastConfirmed()
    if (!last || date <= last) return null
    const listDate = [...lists.keys()].filter((l) => l <= date).sort().at(-1)
    return listDate ? { listDate, provisional: true } : null
  }
  const missing = () => apiProblem(404, 'exchange-rate-missing', { key: 'api.fx.kurz_k_datu_chybi' })

  // Jeden krok pracovníka ručních stažení: čekající se rozběhne, běžící se dokončí z „ročních souborů“.
  function advance() {
    const f = [...fetches].reverse().find((x) => x.status === 'queued' || x.status === 'running')
    if (!f) return
    if (f.status === 'queued') {
      Object.assign(f, { status: 'running', version: f.version + 1 })
      return
    }
    if (failNext) {
      Object.assign(f, { status: 'failed', error_code: failNext, finished_at: new Date().toISOString(), version: f.version + 1 })
      failNext = null
      return
    }
    const now = pragueNow()
    const publishedToday = now.date === f.to && isWorkingDay(now.date) && now.minutes >= PUBLISHED_AT
    // Dnešek potvrdí stejné pravidlo jako denní úloha: dnešní lístek, nebo od 15:30 den bez vyhlášení podle kalendáře CZ.
    const until = f.to < now.date ? f.to : publishedToday || days.has(now.date) || confirmableWithoutList(now) ? now.date : addDays(now.date, -1)
    let start = f.from
    while (start > FIRST_DATE && !isWorkingDay(start)) start = addDays(start, -1)
    let stored = 0
    let inserted = 0
    let confirmed = 0
    for (let d = start; d <= until; d = addDays(d, 1)) {
      if (!isWorkingDay(d)) continue
      stored++
      if (!lists.has(d)) {
        lists.set(d, listOf(d))
        inserted += BASE.length
      }
    }
    for (let d = f.from; d <= until; d = addDays(d, 1)) {
      const listDate = [...lists.keys()].filter((l) => l <= d).sort().at(-1)
      if (listDate && days.get(d) !== listDate) {
        days.set(d, listDate)
        confirmed++
      }
    }
    Object.assign(f, { status: 'completed', lists_stored: stored, rates_inserted: inserted, rates_updated: 0, days_confirmed: confirmed, finished_at: new Date().toISOString(), version: f.version + 1 })
  }

  function guard(admin: boolean) {
    if (!deps.enabled()) throw moduleDisabled('fx')
    if (admin && !deps.can('crm:settings:admin')) throw forbidden('crm:settings:admin')
  }

  return {
    advance,
    // Měny posledního lístku pro ověření politik měn (port settings.currency_catalog v API, ADR-181). Vypnutý konektor null.
    latestCurrencies(): string[] | null {
      if (!deps.enabled()) return null
      const last = [...lists.keys()].sort().at(-1)
      return last ? [...lists.get(last)!.keys()] : []
    },
    failNextFetch(code: NonNullable<ExchangeRateFetch['error_code']>) {
      failNext = code
    },
    fetches,
    runs,
    get(path: string, query?: Query): unknown {
      if (path === '/v1/exchange-rate-runs') {
        guard(false)
        daily()
        const admin = deps.can('crm:settings:admin')
        return { items: runs.slice(0, 20).map((r) => ({ ...r, error_code: admin ? r.error_code : null })) }
      }
      if (path === '/v1/exchange-rates') {
        guard(false)
        daily()
        const date = query?.date ? String(query.date) : pragueNow().date
        const list = listFor(date)
        if (!list) throw missing()
        const items = [...lists.get(list.listDate)!].sort(([a], [b]) => (a < b ? -1 : 1)).map(([currency, r]) => ({ currency, ...r }))
        return { date, rate_date: list.listDate, provisional: list.provisional, source: 'cnb', base_currency: 'CZK', items } satisfies ExchangeRateList
      }
      const series = path.match(/^\/v1\/exchange-rates\/([A-Z]{3})$/)
      if (series) {
        guard(false)
        const from = String(query?.from)
        const to = String(query?.to)
        if (from > to) throw apiProblem(422, 'validation', undefined, [{ field: 'to', key: 'api.fx.konec_pred_zacatkem' }])
        if (addDays(from, 366) < to) throw apiProblem(422, 'validation', undefined, [{ field: 'to', key: 'api.fx.obdobi_nejvys_rok' }])
        const items = [...lists.keys()].filter((d) => d >= from && d <= to && lists.get(d)!.has(series[1]!)).sort().map((d) => ({ rate_date: d, ...lists.get(d)!.get(series[1]!)! }))
        return { currency: series[1]!, from, to, source: 'cnb', items } satisfies ExchangeRateSeries
      }
      if (path === '/v1/currency-conversion') {
        guard(false)
        daily()
        const q = query as { amount: string; from: string; to?: string; date?: string }
        const target = q.to ?? deps.groupCurrency()
        const date = q.date ?? pragueNow().date
        const amount = fromCents(toCents(q.amount))
        if (q.from === target) return { amount: { amount, currency: q.from }, result: { amount, currency: target }, rate: '1.000000', date, rate_date: date, provisional: false, source: 'cnb' } satisfies CurrencyConversion
        const list = listFor(date)
        if (!list) throw missing()
        const rates = lists.get(list.listDate)!
        const czk: Rate = { amount: 1, rate: '1' }
        const a = q.from === 'CZK' ? czk : rates.get(q.from)
        const b = target === 'CZK' ? czk : rates.get(target)
        if (!a || !b) throw apiProblem(422, 'validation', undefined, [{ field: a ? 'to' : 'from', key: 'api.fx.mena_neni_v_listku' }])
        const result = divRound(toCents(q.amount) * scaled(a.rate) * BigInt(b.amount), BigInt(a.amount) * scaled(b.rate))
        const micro = divRound(1_000_000n * scaled(a.rate) * BigInt(b.amount), BigInt(a.amount) * scaled(b.rate))
        const rate = `${micro / 1_000_000n}.${(micro % 1_000_000n).toString().padStart(6, '0')}`
        return { amount: { amount, currency: q.from }, result: { amount: fromCents(result), currency: target }, rate, date, rate_date: list.listDate, provisional: list.provisional, source: 'cnb' } satisfies CurrencyConversion
      }
      if (path === '/v1/settings/exchange-rates/fetches') {
        guard(true)
        return { items: fetches.slice(0, 20).map((f) => ({ ...f })) }
      }
      const one = path.match(/^\/v1\/settings\/exchange-rates\/fetches\/([^/]+)$/)
      if (one) {
        guard(true)
        const f = fetches.find((x) => x.id === one[1])
        if (!f) throw apiProblem(404, 'not-found')
        return { ...f }
      }
      return undefined
    },
    post(path: string, body: unknown): unknown {
      if (path !== '/v1/settings/exchange-rates/fetches') return undefined
      guard(true)
      const b = body as ExchangeRateFetchCreate
      const errors: { field: string; key: string }[] = []
      if (b.from > b.to) errors.push({ field: 'to', key: 'api.fx.konec_pred_zacatkem' })
      if (b.to > pragueNow().date) errors.push({ field: 'to', key: 'api.fx.konec_v_budoucnu' })
      if (b.from < FIRST_DATE) errors.push({ field: 'from', key: 'api.fx.zacatek_pred_1991' })
      if (addDays(b.from, 3660) < b.to) errors.push({ field: 'to', key: 'api.fx.obdobi_nejvys_deset_let' })
      if (errors.length) throw apiProblem(422, 'validation', undefined, errors)
      const f: ExchangeRateFetch = { id: crypto.randomUUID(), from: b.from, to: b.to, status: 'queued', lists_stored: 0, rates_inserted: 0, rates_updated: 0, days_confirmed: 0, error_code: null, requested_by: deps.me, created_at: new Date().toISOString(), finished_at: null, version: 1 }
      fetches.unshift(f)
      return { ...f }
    },
  }
}
