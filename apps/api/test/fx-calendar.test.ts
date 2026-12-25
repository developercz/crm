import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import { contract, createTestApp, type TestApp } from './helpers.js'
import { CnbError } from '../src/modules/fx/cnb.js'
import { missingWorkingDaysGauge } from '../src/modules/fx/index.js'
import { CZECH_CALENDAR_ID } from '../src/modules/core/index.js'
import { localDate, localMinutes, zonedToUtc } from '../src/platform/business-time.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const TZ = 'Europe/Prague'

// Potvrzení dneška bez vyhlášení podle kalendáře CZ a běhy denní úlohy (ADR-179). Falešná ČNB zná čas: lístek dne D
// vrací až od 14:30 dne D, dřív (nebo se zpožděním delayed) vrací poslední dřívější lístek, jak to dělá skutečná ČNB.
type Lists = Record<string, { EUR: string; USD: string }>
const cz = (iso: string) => iso.split('-').reverse().join('.')

function fakeCnb(lists: Lists, clock: () => number) {
  const state = { offline: false, delayed: false, requests: [] as string[] }
  const visible = (d: string) => {
    const today = localDate(clock(), TZ)
    return d < today || (d === today && !state.delayed && localMinutes(clock(), TZ) >= 14 * 60 + 30)
  }
  const fetch = (async (input: URL | string) => {
    const url = new URL(String(input))
    state.requests.push(url.pathname.split('/').at(-1) + url.search)
    if (state.offline) throw new TypeError('fetch failed')
    if (url.pathname.endsWith('/denni_kurz.txt')) {
      const [d, m, y] = url.searchParams.get('date')!.split('.')
      const date = Object.keys(lists).filter((x) => x <= `${y}-${m}-${d}` && visible(x)).sort().at(-1)!
      const l = lists[date]!
      return new Response(`${cz(date)} #1\nzemě|měna|množství|kód|kurz\nEMU|euro|1|EUR|${l.EUR}\nUSA|dolar|1|USD|${l.USD}\n`, { status: 200 })
    }
    const year = url.searchParams.get('rok')!
    const rows = Object.keys(lists).filter((d) => d.startsWith(year) && visible(d)).sort().map((d) => `${cz(d)}|${lists[d]!.EUR}|${lists[d]!.USD}`)
    return new Response(`Datum|1 EUR|1 USD\n${rows.join('\n')}\n`, { status: 200 })
  }) as typeof globalThis.fetch
  return { state, fetch }
}

describe.skipIf(!DATABASE_URL)('potvrzení dneška bez vyhlášení podle kalendáře CZ (ADR-179)', () => {
  let t: TestApp
  const auth: Record<string, string> = {}
  let clock = 0
  const at = (day: string, hhmm: string) => {
    const [h, m] = hhmm.split(':').map(Number)
    clock = zonedToUtc(day, h! * 60 + m!, TZ)
  }
  const lists: Lists = {
    '2026-12-22': { EUR: '24,400', USD: '20,000' },
    '2026-12-23': { EUR: '24,350', USD: '19,950' },
    '2026-12-28': { EUR: '24,300', USD: '19,900' },
    '2026-12-31': { EUR: '24,280', USD: '19,880' },
  }
  const cnb = fakeCnb(lists, () => clock)
  const req = (method: string, url: string, who: string, payload?: object, ifMatch?: string) =>
    t.app.inject({ method: method as 'POST', url, headers: { authorization: auth[who]!, ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) }, ...(payload ? { payload } : {}) })
  const rateOn = async (date: string) => (await req('GET', `/v1/exchange-rates?date=${date}`, 'sales')).json() as { rate_date: string; provisional: boolean }
  const day = (d: string) => t.db.selectFrom('fx.days').select(['list_date', 'calendar_version']).where('day', '=', d).executeTakeFirst()
  const gauge = () => missingWorkingDaysGauge(() => clock).read(t.db)
  const run = () => t.scheduler.run('fx.cnb_daily')
  const lastRun = async (who = 'admin') => (await req('GET', '/v1/exchange-rate-runs', who)).json().items[0]

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!, { fx: { fetch: cnb.fetch, now: () => clock } })
    auth.admin = `Bearer ${await t.token(randomUUID(), ['admin'])}`
    auth.sales = `Bearer ${await t.token(randomUUID(), ['sales'])}`
  })
  afterAll(async () => {
    await t?.close()
  })

  it('pracovní den před vyhlášením zůstane předběžný i po 15:30, dokud ČNB lístek nevyhlásí', async () => {
    at('2026-12-22', '16:00')
    expect(await run()).toBe(1)
    // Středa 23. 12. dopoledne: dnešek se nestahuje a kurz je předběžný.
    at('2026-12-23', '10:00')
    expect(await run()).toBe(0)
    expect(await rateOn('2026-12-23')).toMatchObject({ rate_date: '2026-12-22', provisional: true })
    // ČNB vyhlášení zpozdí: po 14:30 ani po 15:30 se pracovní den bez vlastního lístku nepotvrdí a ukazatel hlásí den.
    cnb.state.delayed = true
    at('2026-12-23', '14:45')
    expect(await run()).toBe(1)
    at('2026-12-23', '15:45')
    expect(await run()).toBe(1)
    expect(await rateOn('2026-12-23')).toMatchObject({ rate_date: '2026-12-22', provisional: true })
    expect(await day('2026-12-23')).toBeUndefined()
    expect(await gauge()).toBe(1)
    cnb.state.delayed = false
    expect(await run()).toBe(1)
    expect(await rateOn('2026-12-23')).toMatchObject({ rate_date: '2026-12-23', provisional: false })
    expect(await day('2026-12-23')).toEqual({ list_date: '2026-12-23', calendar_version: null })
    expect(await gauge()).toBe(0)
  })

  it('Štědrý den je do 15:30 předběžný a potom potvrzený lístkem posledního pracovního dne', async () => {
    cnb.state.requests.length = 0
    at('2026-12-24', '10:00')
    expect(await run()).toBe(0)
    expect(cnb.state.requests).toEqual([])
    expect(await rateOn('2026-12-24')).toMatchObject({ rate_date: '2026-12-23', provisional: true })
    // Po obvyklém čase vyhlášení, ale před 15:30 ČNB ještě může vyhlásit, den zůstane předběžný.
    at('2026-12-24', '15:00')
    expect(await run()).toBe(1)
    expect(await day('2026-12-24')).toBeUndefined()
    at('2026-12-24', '15:30')
    expect(await run()).toBe(1)
    const cal = await t.db.selectFrom('core.work_calendars').select('version').where('id', '=', CZECH_CALENDAR_ID).executeTakeFirstOrThrow()
    expect(await day('2026-12-24')).toEqual({ list_date: '2026-12-23', calendar_version: cal.version })
    expect(await rateOn('2026-12-24')).toMatchObject({ rate_date: '2026-12-23', provisional: false })
    expect(await gauge()).toBe(0)
    // Potvrzený den už úloha nestahuje.
    cnb.state.requests.length = 0
    at('2026-12-24', '22:00')
    expect(await run()).toBe(0)
    expect(cnb.state.requests).toEqual([])
    expect(await lastRun()).toMatchObject({ result: 'up_to_date', rate_date: null, currencies: null, lists_stored: 0, days_confirmed: 0, error_code: null })
  })

  it('25. a 26. 12. a neděle 27. 12. se potvrdí jedním požadavkem denně a běh to zapíše', async () => {
    cnb.state.requests.length = 0
    for (const d of ['2026-12-25', '2026-12-26', '2026-12-27']) {
      at(d, '08:00')
      expect(await rateOn(d)).toMatchObject({ rate_date: '2026-12-23', provisional: true })
      at(d, '16:00')
      expect(await run()).toBe(1)
      expect(await rateOn(d)).toMatchObject({ rate_date: '2026-12-23', provisional: false })
      expect(await lastRun('sales')).toMatchObject({ result: 'completed', rate_date: '2026-12-23', currencies: 2, lists_stored: 1, days_confirmed: 1, error_code: null })
    }
    expect(cnb.state.requests).toEqual(['denni_kurz.txt?date=25.12.2026', 'denni_kurz.txt?date=26.12.2026', 'denni_kurz.txt?date=27.12.2026'])
    const runs = await req('GET', '/v1/exchange-rate-runs', 'sales')
    expect(runs.statusCode).toBe(200)
    expect(contract.validateSchema('ExchangeRateRun', runs.json().items[0])).toEqual([])
    expect(runs.json().items[0].started_at).toBe(new Date(zonedToUtc('2026-12-27', 16 * 60, TZ)).toISOString())
  })

  it('změna kalendáře CZ po potvrzení potvrzený den nezmění a alert ho znovu nevyhodnotí', async () => {
    const cal = (await req('GET', `/v1/settings/calendars/${CZECH_CALENDAR_ID}`, 'admin')).json()
    const holidays = cal.holidays.filter((h: { name: string }) => h.name !== 'Štědrý den')
    expect(holidays.length).toBe(cal.holidays.length - 1)
    const body = { name: cal.name, name_translations: cal.name_translations, country: cal.country, region: cal.region, extends_id: cal.extends_id, weekdays: cal.weekdays, work_start: cal.work_start, work_end: cal.work_end, holidays }
    expect((await req('PUT', `/v1/settings/calendars/${CZECH_CALENDAR_ID}`, 'admin', body, String(cal.version))).statusCode).toBe(200)
    at('2026-12-27', '18:00')
    expect(await run()).toBe(0)
    expect(await day('2026-12-24')).toEqual({ list_date: '2026-12-23', calendar_version: cal.version })
    expect(await rateOn('2026-12-24')).toMatchObject({ rate_date: '2026-12-23', provisional: false })
    expect(await gauge()).toBe(0)
  })

  it('víkend před 15:30 je předběžný a pondělí po vyhlášení má vlastní lístek', async () => {
    at('2026-12-28', '10:00')
    expect(await rateOn('2026-12-28')).toMatchObject({ rate_date: '2026-12-23', provisional: true })
    at('2026-12-28', '14:40')
    expect(await run()).toBe(1)
    expect(await rateOn('2026-12-28')).toMatchObject({ rate_date: '2026-12-28', provisional: false })
  })

  it('mimořádné vyhlášení ve dni, který kalendář CZ vede jako svátek, platí místo potvrzení podle kalendáře', async () => {
    // Admin omylem přidá 31. 12. do kalendáře CZ, ČNB přesto vyhlásí lístek ve 14:30.
    const cal = (await req('GET', `/v1/settings/calendars/${CZECH_CALENDAR_ID}`, 'admin')).json()
    const holidays = [...cal.holidays, { name: 'Firemní den', kind: 'date', date: '2026-12-31' }]
    const body = { name: cal.name, name_translations: cal.name_translations, country: cal.country, region: cal.region, extends_id: cal.extends_id, weekdays: cal.weekdays, work_start: cal.work_start, work_end: cal.work_end, holidays }
    expect((await req('PUT', `/v1/settings/calendars/${CZECH_CALENDAR_ID}`, 'admin', body, String(cal.version))).statusCode).toBe(200)
    for (const d of ['2026-12-29', '2026-12-30']) lists[d] = { EUR: '24,290', USD: '19,890' }
    at('2026-12-31', '14:45')
    expect(await run()).toBe(3)
    expect(await day('2026-12-31')).toEqual({ list_date: '2026-12-31', calendar_version: null })
    expect(await rateOn('2026-12-31')).toMatchObject({ rate_date: '2026-12-31', provisional: false })
  })

  it('lístek vyhlášený až po potvrzení podle kalendáře opraví ruční stažení', async () => {
    // 1. 1. 2027 se po 15:30 potvrdí lístkem z 31. 12., ČNB potom mimořádně vyhlásí lístek k 1. 1.
    at('2027-01-01', '16:00')
    expect(await run()).toBe(1)
    expect((await day('2027-01-01'))?.list_date).toBe('2026-12-31')
    expect((await day('2027-01-01'))?.calendar_version).not.toBeNull()
    lists['2027-01-01'] = { EUR: '24,270', USD: '19,870' }
    at('2027-01-01', '18:00')
    const created = await req('POST', '/v1/settings/exchange-rates/fetches', 'admin', { from: '2027-01-01', to: '2027-01-01' })
    expect(created.statusCode).toBe(202)
    while ((await t.scheduler.run('fx.fetches')) === 1) {}
    expect(await day('2027-01-01')).toEqual({ list_date: '2027-01-01', calendar_version: null })
    expect(await rateOn('2027-01-01')).toMatchObject({ rate_date: '2027-01-01', provisional: false })
  })

  it('chyba zdroje se zapíše jako failed, kód chyby vidí jen správce a staré běhy se smažou', async () => {
    await sql`INSERT INTO fx.daily_runs (id, started_at, result) VALUES (${randomUUID()}, ${new Date(clock - 31 * 86_400_000)}, 'up_to_date')`.execute(t.db)
    cnb.state.offline = true
    try {
      at('2027-01-04', '16:00')
      await expect(run()).rejects.toThrow(CnbError)
    } finally {
      cnb.state.offline = false
    }
    const admin = await lastRun('admin')
    expect(admin).toMatchObject({ result: 'failed', error_code: 'unavailable', lists_stored: 0, rate_date: null })
    expect(contract.validateSchema('ExchangeRateRun', admin)).toEqual([])
    expect(await lastRun('sales')).toMatchObject({ result: 'failed', error_code: null })
    const old = await t.db.selectFrom('fx.daily_runs').select('id').where('started_at', '<', new Date(clock - 30 * 86_400_000)).execute()
    expect(old).toEqual([])
  })
})

describe.skipIf(!DATABASE_URL)('Velikonoční pondělí podle kalendáře CZ (ADR-179)', () => {
  let t: TestApp
  let clock = 0
  const lists: Lists = { '2026-04-02': { EUR: '24,900', USD: '22,800' }, '2026-04-07': { EUR: '24,950', USD: '22,850' } }
  const cnb = fakeCnb(lists, () => clock)
  let auth = ''
  const rateOn = async (date: string) => (await t.app.inject({ method: 'GET', url: `/v1/exchange-rates?date=${date}`, headers: { authorization: auth } })).json()

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!, { fx: { fetch: cnb.fetch, now: () => clock } })
    auth = `Bearer ${await t.token(randomUUID(), ['sales'])}`
  })
  afterAll(async () => {
    await t?.close()
  })

  it('Velký pátek, víkend a Velikonoční pondělí potvrdí lístek ze čtvrtka, úterý dopoledne je předběžné', async () => {
    clock = zonedToUtc('2026-04-02', 16 * 60, TZ)
    expect(await t.scheduler.run('fx.cnb_daily')).toBe(1)
    for (const d of ['2026-04-03', '2026-04-04', '2026-04-05']) {
      clock = zonedToUtc(d, 16 * 60, TZ)
      expect(await t.scheduler.run('fx.cnb_daily')).toBe(1)
    }
    clock = zonedToUtc('2026-04-06', 12 * 60, TZ)
    expect(await rateOn('2026-04-06')).toMatchObject({ rate_date: '2026-04-02', provisional: true })
    clock = zonedToUtc('2026-04-06', 16 * 60, TZ)
    expect(await t.scheduler.run('fx.cnb_daily')).toBe(1)
    expect(await rateOn('2026-04-06')).toMatchObject({ rate_date: '2026-04-02', provisional: false })
    expect(await missingWorkingDaysGauge(() => clock).read(t.db)).toBe(0)
    clock = zonedToUtc('2026-04-07', 10 * 60, TZ)
    expect(await rateOn('2026-04-07')).toMatchObject({ rate_date: '2026-04-02', provisional: true })
    expect(cnb.state.requests).toEqual(['02.04.2026', '03.04.2026', '04.04.2026', '05.04.2026', '06.04.2026'].map((d) => `denni_kurz.txt?date=${d}`))
  })
})
