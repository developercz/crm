import { sql } from 'kysely'
import type { Db, Tx } from '../../platform/db.js'
import { fromCents, toCents, type Money } from '../../platform/money.js'
import type { CnbList } from './cnb.js'
import { factorKey, type ConversionFactor, type ConversionPair } from '../../platform/reports.js'

// Uložení kurzů a přepočet (ADR-177). Kurz ČNB je cena množství jednotek měny v CZK. Přepočet z měny A do měny B jde
// vždy přes CZK: částka × kurz A / množství A × množství B / kurz B, zaokrouhlená na setiny matematicky (polovina od nuly).

export const BASE_CURRENCY = 'CZK'

// Kurz s měřítkem 10^4, aby výpočet běžel v celých číslech bez zaokrouhlovacích chyb.
export type Rate = { amount: number; rate: string }
const scaled = (rate: string): bigint => {
  const [i, f = ''] = rate.split('.')
  return BigInt(i!) * 10_000n + BigInt(f.padEnd(4, '0').slice(0, 4))
}
const CZK: Rate = { amount: 1, rate: '1' }

function divRound(num: bigint, den: bigint): bigint {
  const negative = num < 0n !== den < 0n
  const n = num < 0n ? -num : num
  const d = den < 0n ? -den : den
  let q = n / d
  if ((n % d) * 2n >= d) q += 1n
  return negative ? -q : q
}

// Částka v setinách měny A převedená do setin měny B.
export function convertCents(cents: bigint, from: Rate, to: Rate): bigint {
  return divRound(cents * scaled(from.rate) * BigInt(to.amount), BigInt(from.amount) * scaled(to.rate))
}

// Kolik jednotek B stojí jedna jednotka A, na šest desetinných míst.
export function crossRate(from: Rate, to: Rate): string {
  const micro = divRound(1_000_000n * scaled(from.rate) * BigInt(to.amount), BigInt(from.amount) * scaled(to.rate))
  return `${micro / 1_000_000n}.${(micro % 1_000_000n).toString().padStart(6, '0')}`
}

export type StoreResult = { inserted: number; updated: number }

// Idempotentní uložení lístku. Stejný lístek podruhé nic nezmění. Opravený kurz se přepíše a započte jako updated.
export async function storeList(tx: Tx, list: CnbList): Promise<StoreResult> {
  await tx.insertInto('fx.lists').values({ list_date: list.date, number: list.number }).onConflict((oc) => oc.column('list_date').doUpdateSet({ number: sql`coalesce(fx.lists.number, excluded.number)` })).execute()
  let inserted = 0
  let updated = 0
  for (const r of list.rates) {
    const row = await sql<{ inserted: boolean }>`
      INSERT INTO fx.rates (list_date, currency, amount, rate) VALUES (${list.date}, ${r.currency}, ${r.amount}, ${r.rate})
      ON CONFLICT (list_date, currency) DO UPDATE SET amount = excluded.amount, rate = excluded.rate
        WHERE fx.rates.amount <> excluded.amount OR fx.rates.rate <> excluded.rate
      RETURNING (xmax = 0) AS inserted`.execute(tx)
    const first = row.rows[0]
    if (first?.inserted) inserted++
    else if (first) updated++
  }
  return { inserted, updated }
}

// Potvrdí dny from až to včetně s lístkem listDate. Idempotentní, den s jiným lístkem se opraví. calendarVersion nese
// verzi kalendáře CZ u dne potvrzeného bez vyhlášení (ADR-179), lístek vyhlášený k tomu dni ho později přepíše na null.
export async function confirmDays(tx: Tx, listDate: string, from: string, to: string, calendarVersion: number | null = null): Promise<number> {
  if (to < from) return 0
  const r = await sql`
    INSERT INTO fx.days (day, list_date, calendar_version)
    SELECT d::date, ${listDate}::date, ${calendarVersion}::integer FROM generate_series(${from}::date, ${to}::date, interval '1 day') AS d
    ON CONFLICT (day) DO UPDATE SET list_date = excluded.list_date, calendar_version = excluded.calendar_version, confirmed_at = now()
      WHERE fx.days.list_date <> excluded.list_date`.execute(tx)
  return Number(r.numAffectedRows ?? 0n)
}

export async function lastConfirmedDay(db: Db | Tx): Promise<string | null> {
  const r = await db.selectFrom('fx.days').select((eb) => eb.fn.max('day').as('day')).executeTakeFirst()
  return (r?.day as string | null) ?? null
}

export async function latestListDate(db: Db | Tx, onOrBefore?: string): Promise<string | null> {
  let q = db.selectFrom('fx.lists').select((eb) => eb.fn.max('list_date').as('d'))
  if (onOrBefore) q = q.where('list_date', '<=', onOrBefore)
  const r = await q.executeTakeFirst()
  return (r?.d as string | null) ?? null
}

// Lístek platný k datu (ADR-177). Potvrzený den má svůj lístek. Den po posledním potvrzeném dni (dnešek před vyhlášením,
// budoucí datum, výpadek stahování) dostane poslední dostupný lístek a provisional true. Nepotvrzený den uvnitř stažené
// historie nebo před ní je díra a vrací null, protože starší lístek by tiše dal jiný kurz, než ČNB k tomu dni vyhlásila.
export async function listFor(db: Db | Tx, date: string): Promise<{ listDate: string; provisional: boolean } | null> {
  const day = await db.selectFrom('fx.days').select('list_date').where('day', '=', date).executeTakeFirst()
  if (day) return { listDate: day.list_date, provisional: false }
  const last = await lastConfirmedDay(db)
  if (!last || date <= last) return null
  const listDate = await latestListDate(db, date)
  return listDate ? { listDate, provisional: true } : null
}

// Měny posledního staženého lístku bez CZK (port settings.currency_catalog, ADR-181). Bez lístku prázdný seznam.
export async function latestListCurrencies(db: Db | Tx): Promise<string[]> {
  const listDate = await latestListDate(db)
  if (!listDate) return []
  return [...(await ratesOf(db, listDate)).keys()].sort()
}

export async function ratesOf(db: Db | Tx, listDate: string): Promise<Map<string, Rate>> {
  const rows = await db.selectFrom('fx.rates').select(['currency', 'amount', 'rate']).where('list_date', '=', listDate).execute()
  return new Map(rows.map((r) => [r.currency, { amount: r.amount, rate: normalizeRate(r.rate) }]))
}

// Kurz z databáze bez nadbytečných nul (numeric(14,4) vrací 24.5000).
export function normalizeRate(rate: string): string {
  return rate.includes('.') ? rate.replace(/0+$/, '').replace(/\.$/, '') : rate
}

export type Conversion = { amount: string; currency: string; rate: string; rate_date: string; provisional: boolean }
export type ConversionFailure = 'no_rates' | 'unknown_from' | 'unknown_to'

// Přepočet částky k datu přes CZK. Stejná měna se nepřepočítává a kurz nepotřebuje.
export async function convertMoney(db: Db | Tx, money: Money, target: string, date: string): Promise<Conversion | ConversionFailure> {
  if (money.currency === target) return { amount: money.amount, currency: target, rate: '1.000000', rate_date: date, provisional: false }
  const list = await listFor(db, date)
  if (!list) return 'no_rates'
  const rates = await ratesOf(db, list.listDate)
  const from = money.currency === BASE_CURRENCY ? CZK : rates.get(money.currency)
  const to = target === BASE_CURRENCY ? CZK : rates.get(target)
  if (!from) return 'unknown_from'
  if (!to) return 'unknown_to'
  return { amount: fromCents(convertCents(toCents(money.amount), from, to)), currency: target, rate: crossRate(from, to), rate_date: list.listDate, provisional: list.provisional }
}

// Datum přepočtu obchodu pro reporty a forecast (ADR-177): uzavřený obchod kurzem k datu uzavření, otevřený kurzem
// posledního dostupného dne, tedy k dnešku v pásmu firmy, kde listFor vrátí poslední dostupný lístek.
export function conversionDate(deal: { status: 'open' | 'won' | 'lost'; closed_at: string | null }, today: string): string {
  return deal.status !== 'open' && deal.closed_at ? deal.closed_at : today
}

// Lístky za období pro jednu měnu, jen dny vyhlášení.
export async function seriesOf(db: Db | Tx, currency: string, from: string, to: string) {
  return db.selectFrom('fx.rates').select(['list_date', 'amount', 'rate']).where('currency', '=', currency).where('list_date', '>=', from).where('list_date', '<=', to).orderBy('list_date').execute()
}


// Činitel přepočtu z měny do cílové měny k datu (ADR-186). Setiny cílové měny = divRound(setiny × num, den), tedy stejný
// výpočet jako convertCents, jen rozložený na čitatele a jmenovatele, aby ho report mohl použít v dotazu nad každým řádkem.
export type { ConversionFactor, ConversionPair } from '../../platform/reports.js'

// Činitele pro dvojice měna a datum přepočtu jedním průchodem. Díra v historii a měna mimo lístek jsou v missing, report
// je odmítne místo tichého dosazení jiného kurzu (ADR-177 bod 4).
export async function conversionFactors(db: Db | Tx, pairs: ConversionPair[], target: string): Promise<{ factors: Map<string, ConversionFactor>; missing: ConversionPair[] }> {
  const factors = new Map<string, ConversionFactor>()
  const missing: ConversionPair[] = []
  if (!pairs.length) return { factors, missing }
  const dates = [...new Set(pairs.map((p) => p.date))]
  const days = new Map((await db.selectFrom('fx.days').select(['day', 'list_date']).where('day', 'in', dates).execute()).map((r) => [r.day as string, r.list_date as string]))
  const last = await lastConfirmedDay(db)
  const lists = new Map<string, { listDate: string; provisional: boolean }>()
  for (const d of dates) {
    const confirmed = days.get(d)
    if (confirmed) lists.set(d, { listDate: confirmed, provisional: false })
    else if (last && d > last) {
      const listDate = await latestListDate(db, d)
      if (listDate) lists.set(d, { listDate, provisional: true })
    }
  }
  const listDates = [...new Set([...lists.values()].map((l) => l.listDate))]
  const rates = new Map<string, Map<string, Rate>>()
  if (listDates.length) {
    const rows = await db.selectFrom('fx.rates').select(['list_date', 'currency', 'amount', 'rate']).where('list_date', 'in', listDates).execute()
    for (const r of rows) {
      const list = rates.get(r.list_date as string) ?? new Map<string, Rate>()
      list.set(r.currency, { amount: r.amount, rate: normalizeRate(r.rate) })
      rates.set(r.list_date as string, list)
    }
  }
  for (const p of pairs) {
    const list = lists.get(p.date)
    const r = list ? rates.get(list.listDate) : undefined
    const from = p.currency === BASE_CURRENCY ? CZK : r?.get(p.currency)
    const to = target === BASE_CURRENCY ? CZK : r?.get(target)
    if (!list || !from || !to) {
      missing.push(p)
      continue
    }
    factors.set(factorKey(p), { num: String(scaled(from.rate) * BigInt(to.amount)), den: String(BigInt(from.amount) * scaled(to.rate)), rateDate: list.listDate, provisional: list.provisional })
  }
  return { factors, missing }
}
