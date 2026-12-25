import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { contract, createTestApp, type TestApp } from './helpers.js'
import { CnbError, parseDaily, parseYear } from '../src/modules/fx/cnb.js'
import { conversionDate, convertCents, crossRate } from '../src/modules/fx/rates.js'
import { missingWorkingDaysGauge } from '../src/modules/fx/index.js'
import { zonedToUtc } from '../src/platform/business-time.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL

// Falešná ČNB: lístky podle data vyhlášení. Denní výstup vrací poslední lístek do požadovaného dne včetně, jak to dělá ČNB
// pro víkend, svátek a den před vyhlášením. Roční výstup má záhlaví Datum|1 EUR|100 JPY|1 USD.
type Lists = Record<string, { EUR: string; JPY: string; USD: string; number: number }>
const LISTS: Lists = {
  '2025-12-30': { EUR: '24,275', JPY: '13,250', USD: '20,750', number: 250 },
  '2025-12-31': { EUR: '24,300', JPY: '13,300', USD: '20,800', number: 251 },
  '2026-01-02': { EUR: '24,310', JPY: '13,310', USD: '20,810', number: 1 },
  '2026-12-18': { EUR: '24,500', JPY: '15,539', USD: '20,100', number: 243 },
  '2026-12-21': { EUR: '24,450', JPY: '15,500', USD: '20,050', number: 244 },
  '2026-12-22': { EUR: '24,400', JPY: '15,450', USD: '20,000', number: 245 },
  '2026-12-23': { EUR: '24,350', JPY: '15,400', USD: '19,950', number: 246 },
  '2026-12-28': { EUR: '24,300', JPY: '15,350', USD: '19,900', number: 247 },
}
const cz = (iso: string) => iso.split('-').reverse().join('.')
function daily(date: string, lists: Lists): string {
  const d = Object.keys(lists).filter((x) => x <= date).sort().at(-1)!
  const l = lists[d]!
  return `${cz(d)} #${l.number}\nzemě|měna|množství|kód|kurz\nEMU|euro|1|EUR|${l.EUR}\nJaponsko|jen|100|JPY|${l.JPY}\nUSA|dolar|1|USD|${l.USD}\n`
}
function yearly(year: string, lists: Lists): string {
  const rows = Object.keys(lists).filter((d) => d.startsWith(year)).sort().map((d) => `${cz(d)}|${lists[d]!.EUR}|${lists[d]!.JPY}|${lists[d]!.USD}`)
  return `Datum|1 EUR|100 JPY|1 USD\n${rows.join('\n')}\n`
}

describe('parsování kurzovního lístku ČNB (ADR-177)', () => {
  it('denní lístek s kurzem za množství a desetinnou čárkou', () => {
    const l = parseDaily(daily('2026-12-20', LISTS))
    expect(l.date).toBe('2026-12-18')
    expect(l.number).toBe(243)
    expect(l.rates).toContainEqual({ currency: 'JPY', amount: 100, rate: '15.539' })
  })
  it('roční soubor s opakovaným záhlavím při změně seznamu měn', () => {
    const lists = parseYear('Datum|1 EUR|1 RUB\n02.01.2022|24,860|0,300\nDatum|1 EUR\n10.03.2022|25,000\n')
    expect(lists.map((l) => [l.date, l.rates.map((r) => r.currency)])).toEqual([['2022-01-02', ['EUR', 'RUB']], ['2022-03-10', ['EUR']]])
  })
  it('odpověď bez data nebo bez kurzů je neplatná', () => {
    expect(() => parseDaily('<html>údržba</html>')).toThrow(CnbError)
    expect(() => parseDaily('18.12.2026 #243\nzemě|měna|množství|kód|kurz\n')).toThrow(CnbError)
  })
  it('přepočet přes CZK s množstvím 100 a zaokrouhlením na setiny', () => {
    const jpy = { amount: 100, rate: '15.539' }
    const eur = { amount: 1, rate: '24.5' }
    // 1000 JPY = 155,39 CZK = 6,342… EUR.
    expect(convertCents(100000n, jpy, eur)).toBe(634n)
    expect(convertCents(10000n, eur, { amount: 1, rate: '1' })).toBe(245000n)
    expect(convertCents(-10000n, eur, jpy)).toBe(-1576678n)
    expect(crossRate(eur, jpy)).toBe('157.667804')
  })
  it('uzavřený obchod se přepočítá k datu uzavření, otevřený k dnešku', () => {
    expect(conversionDate({ status: 'won', closed_at: '2026-06-30' }, '2026-12-24')).toBe('2026-06-30')
    expect(conversionDate({ status: 'open', closed_at: null }, '2026-12-24')).toBe('2026-12-24')
  })
})

describe.skipIf(!DATABASE_URL)('konektor kurzů ČNB (ADR-177)', () => {
  let t: TestApp
  const auth: Record<string, string> = {}
  let clock = zonedToUtc('2026-12-21', 15 * 60, 'Europe/Prague')
  let offline = false
  const requests: string[] = []
  const fakeFetch = (async (input: URL | string) => {
    const url = new URL(String(input))
    requests.push(url.pathname.split('/').at(-1) + url.search)
    if (offline) throw new TypeError('fetch failed')
    if (url.pathname.endsWith('/denni_kurz.txt')) {
      const [d, m, y] = url.searchParams.get('date')!.split('.')
      return new Response(daily(`${y}-${m}-${d}`, LISTS), { status: 200 })
    }
    if (url.pathname.endsWith('/rok.txt')) return new Response(yearly(url.searchParams.get('rok')!, LISTS), { status: 200 })
    return new Response('nenalezeno', { status: 404 })
  }) as typeof fetch

  const req = (method: string, url: string, who: string, payload?: object) =>
    t.app.inject({ method: method as 'POST', url, headers: { authorization: auth[who]!, ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}) }, ...(payload ? { payload } : {}) })
  const expectSchema = (ref: string, body: unknown) => expect(contract.validateSchema(ref, body)).toEqual([])
  const runFetches = async () => {
    while ((await t.scheduler.run('fx.fetches')) === 1) {}
  }

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!, { fx: { fetch: fakeFetch, now: () => clock } })
    auth.admin = `Bearer ${await t.token(randomUUID(), ['admin'])}`
    auth.sales = `Bearer ${await t.token(randomUUID(), ['sales'])}`
  })
  afterAll(async () => {
    await t?.close()
  })

  it('bez lístku hlásí ukazatel strop chybějících dnů', async () => {
    expect(await missingWorkingDaysGauge(() => clock).read(t.db)).toBe(30)
    expect((await req('GET', '/v1/exchange-rates?date=2026-12-21', 'sales')).statusCode).toBe(404)
  })

  it('denní úloha stáhne dnešní lístek po vyhlášení a opakování nic nezdvojí', async () => {
    expect(await t.scheduler.run('fx.cnb_daily')).toBe(1)
    expect(requests).toEqual(['denni_kurz.txt?date=21.12.2026'])
    const res = await req('GET', '/v1/exchange-rates?date=2026-12-21', 'sales')
    expect(res.statusCode).toBe(200)
    expectSchema('ExchangeRateList', res.json())
    expect(res.json()).toMatchObject({ rate_date: '2026-12-21', provisional: false, items: expect.arrayContaining([{ currency: 'JPY', amount: 100, rate: '15.5' }]) })
    expect(await t.scheduler.run('fx.cnb_daily')).toBe(0)
    expect(requests).toHaveLength(1)
    expect(await missingWorkingDaysGauge(() => clock).read(t.db)).toBe(0)
  })

  it('před 14:30 se dnešek nestahuje a svátky s víkendem stojí jediný požadavek', async () => {
    // Úterý a středa se stáhnou po vyhlášení. Čtvrtek až pátek 24. až 26. 12. jsou svátky, 27. neděle.
    for (const day of ['2026-12-22', '2026-12-23']) {
      clock = zonedToUtc(day, 16 * 60, 'Europe/Prague')
      expect(await t.scheduler.run('fx.cnb_daily')).toBe(1)
    }
    requests.length = 0
    clock = zonedToUtc('2026-12-28', 10 * 60, 'Europe/Prague')
    expect(await missingWorkingDaysGauge(() => clock).read(t.db)).toBe(0)
    expect(await t.scheduler.run('fx.cnb_daily')).toBe(1)
    expect(requests).toEqual(['denni_kurz.txt?date=27.12.2026'])
    const holiday = (await req('GET', '/v1/exchange-rates?date=2026-12-25', 'sales')).json()
    expect(holiday).toMatchObject({ date: '2026-12-25', rate_date: '2026-12-23', provisional: false })
    // Dnes před vyhlášením platí poslední dostupný lístek jako předběžný.
    expect((await req('GET', '/v1/exchange-rates?date=2026-12-28', 'sales')).json()).toMatchObject({ rate_date: '2026-12-23', provisional: true })
    // Po 15:30 dnešní lístek chybí jeden pracovní den, po stažení nula.
    clock = zonedToUtc('2026-12-28', 16 * 60, 'Europe/Prague')
    expect(await missingWorkingDaysGauge(() => clock).read(t.db)).toBe(1)
    expect(await t.scheduler.run('fx.cnb_daily')).toBe(1)
    expect(await missingWorkingDaysGauge(() => clock).read(t.db)).toBe(0)
  })

  it('chybějící den uvnitř historie vrací 404, doplnění z ročních souborů ho potvrdí a opakování nic nezmění', async () => {
    const gap = await req('GET', '/v1/exchange-rates?date=2026-01-05', 'sales')
    expect(gap.statusCode).toBe(404)
    expect(gap.json()).toMatchObject({ type: expect.stringContaining('exchange-rate-missing'), title: 'Kurz k datu chybí' })
    expect((await req('POST', '/v1/settings/exchange-rates/fetches', 'sales', { from: '2026-01-01', to: '2026-01-10' })).statusCode).toBe(403)
    expect((await req('POST', '/v1/settings/exchange-rates/fetches', 'admin', { from: '2026-01-01', to: '2026-12-29' })).statusCode).toBe(422)
    const created = await req('POST', '/v1/settings/exchange-rates/fetches', 'admin', { from: '2026-01-01', to: '2026-01-10' })
    expect(created.statusCode).toBe(202)
    expectSchema('ExchangeRateFetch', created.json())
    requests.length = 0
    await runFetches()
    expect(requests).toEqual(['rok.txt?rok=2025', 'rok.txt?rok=2026'])
    const done = (await req('GET', `/v1/settings/exchange-rates/fetches/${created.json().id}`, 'admin')).json()
    expect(done).toMatchObject({ status: 'completed', lists_stored: 2, rates_inserted: 6, days_confirmed: 10 })
    // 1. ledna platí lístek z 31. prosince, 5. ledna lístek z 2. ledna.
    expect((await req('GET', '/v1/exchange-rates?date=2026-01-01', 'sales')).json()).toMatchObject({ rate_date: '2025-12-31', provisional: false })
    expect((await req('GET', '/v1/exchange-rates?date=2026-01-05', 'sales')).json().rate_date).toBe('2026-01-02')
    const again = await req('POST', '/v1/settings/exchange-rates/fetches', 'admin', { from: '2026-01-01', to: '2026-01-10' })
    await runFetches()
    expect((await req('GET', `/v1/settings/exchange-rates/fetches/${again.json().id}`, 'admin')).json()).toMatchObject({ status: 'completed', rates_inserted: 0, rates_updated: 0, days_confirmed: 0 })
    const audit = await t.db.selectFrom('platform.audit_events').select('action').where('entity_id', '=', created.json().id).execute()
    expect(audit.map((a) => a.action).sort()).toEqual(['fx.fetch_completed', 'fx.fetch_requested'])
  })

  it('přepočet přes CZK k datu, kurz za 100 jednotek a měna mimo lístek', async () => {
    const res = await req('GET', '/v1/currency-conversion?amount=1000.00&from=JPY&to=EUR&date=2026-12-25', 'sales')
    expect(res.statusCode).toBe(200)
    expectSchema('CurrencyConversion', res.json())
    // Svátek 25. 12. má lístek ze středy 23. 12.: 1000 JPY × 15,4 / 100 = 154 CZK, / 24,35 = 6,32 EUR.
    expect(res.json()).toMatchObject({ amount: { amount: '1000.00', currency: 'JPY' }, result: { amount: '6.32', currency: 'EUR' }, rate: '0.006324', rate_date: '2026-12-23', provisional: false })
    // Bez cílové měny do měny skupiny z politiky group_currency (CZK).
    const czkRes = (await req('GET', '/v1/currency-conversion?amount=100&from=EUR&date=2026-12-25', 'sales')).json()
    expectSchema('CurrencyConversion', czkRes)
    expect(czkRes.result).toEqual({ amount: '2435.00', currency: 'CZK' })
    const unknown = await req('GET', '/v1/currency-conversion?amount=1.00&from=EUR&to=GBP&date=2026-12-25', 'sales')
    expect(unknown.statusCode).toBe(422)
    expect(unknown.json().errors[0].field).toBe('to')
    // Neděle 20. 12. je před prvním potvrzeným dnem stažené historie, starší lístek se nedosadí.
    expect((await req('GET', '/v1/currency-conversion?amount=1.00&from=EUR&to=CZK&date=2026-12-20', 'sales')).statusCode).toBe(404)
    const series = await req('GET', '/v1/exchange-rates/JPY?from=2026-12-01&to=2026-12-31', 'sales')
    expectSchema('ExchangeRateSeries', series.json())
    expect(series.json().items.map((i: { rate_date: string }) => i.rate_date)).toEqual(['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-28'])
  })

  it('chyba sítě ukončí stažení jako failed a denní úlohu chybou zdroje', async () => {
    offline = true
    try {
      const created = await req('POST', '/v1/settings/exchange-rates/fetches', 'admin', { from: '2025-12-01', to: '2025-12-31' })
      await runFetches()
      expect((await req('GET', `/v1/settings/exchange-rates/fetches/${created.json().id}`, 'admin')).json()).toMatchObject({ status: 'failed', error_code: 'unavailable' })
      clock = zonedToUtc('2026-12-29', 16 * 60, 'Europe/Prague')
      await expect(t.scheduler.run('fx.cnb_daily')).rejects.toThrow(CnbError)
      expect(await missingWorkingDaysGauge(() => clock).read(t.db)).toBe(1)
    } finally {
      offline = false
    }
  })

  it('vypnutý modul vrací 503 a jeho úlohy neběží (ADR-137)', async () => {
    const flag = (enabled: boolean, ifMatch?: string) => t.app.inject({ method: 'PUT', url: '/v1/settings/features/module.fx', headers: { authorization: auth.admin!, ...(ifMatch ? { 'if-match': ifMatch } : {}) }, payload: { enabled, reason: 'test' } })
    const off = await flag(false)
    expect(off.statusCode).toBe(200)
    expect((await req('GET', '/v1/exchange-rates?date=2026-12-25', 'sales')).statusCode).toBe(503)
    expect(await t.scheduler.run('fx.cnb_daily')).toBeNull()
    expect((await flag(true, String(off.headers.etag).replaceAll('"', ''))).statusCode).toBe(200)
  })
})

describe.skipIf(!DATABASE_URL)('konektor kurzů a limit brány odchozích volání (ADR-163, ADR-177)', () => {
  let t: TestApp
  const requests: string[] = []
  // Doplňuje se díra od 21. do 28. 12., limit brány pustí jediné volání za hodinu, další by čekalo déle než rozpočet úlohy.
  const fakeFetch = (async (input: URL | string) => {
    const url = new URL(String(input))
    requests.push(url.search)
    const [d, m, y] = url.searchParams.get('date')!.split('.')
    return new Response(daily(`${y}-${m}-${d}`, LISTS), { status: 200 })
  }) as typeof fetch
  let clock = zonedToUtc('2026-12-21', 15 * 60, 'Europe/Prague')

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!, { fx: { fetch: fakeFetch, now: () => clock, limits: { cnb: { rates: [{ limit: 1, windowSeconds: 3600 }], concurrency: 1, source: 'test' } } } })
  })
  afterAll(async () => {
    await t?.close()
  })

  it('úloha po vyčerpání limitu skončí bez chyby a pokračuje dalším průchodem', async () => {
    expect(await t.scheduler.run('fx.cnb_daily')).toBe(1)
    clock = zonedToUtc('2026-12-28', 16 * 60, 'Europe/Prague')
    // Bucket se doplní za hodinu, úloha s rozpočtem 5 minut další volání odloží.
    expect(await t.scheduler.run('fx.cnb_daily')).toBe(0)
    expect(requests).toEqual(['?date=21.12.2026'])
    // Odložený běh se zapíše jako deferred bez chyby (ADR-179).
    const runs = await t.db.selectFrom('fx.daily_runs').select(['result', 'error_code', 'rate_date']).orderBy('started_at', 'desc').execute()
    expect(runs).toEqual([{ result: 'deferred', error_code: null, rate_date: null }, { result: 'completed', error_code: null, rate_date: '2026-12-21' }])
  })
})
