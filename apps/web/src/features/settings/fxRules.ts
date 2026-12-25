import type { ExchangeRate, ExchangeRateFetch } from '../../api/types'

// Pravidla obrazovky kurzů (ADR-177) bez Reactu, aby šla testovat samostatně.

// ČNB vyhlašuje v pražském čase. Konec období stažení nesmí být po dnešku v tomto pásmu, jinak ho API odmítne.
export const CNB_TIME_ZONE = 'Europe/Prague'
// Roční soubory ČNB začínají rokem 1991, delší doplnění než deset let API odmítne.
export const FIRST_DATE = '1991-01-01'
export const MAX_FETCH_DAYS = 3660
// Kurzy jedné měny jde načíst nejvýš za rok.
export const MAX_SERIES_DAYS = 366
// Měny prvních zemí rozšíření se zobrazují na začátku tabulky.
export const PRIMARY_CURRENCIES = ['EUR', 'PLN', 'GBP', 'USD']

export const isDate = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`))

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

export const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000)

// Pořadí měn v tabulce: měny prvních zemí, potom měny právních subjektů, potom ostatní podle kódu.
export function orderRates(items: ExchangeRate[], entityCurrencies: string[]): ExchangeRate[] {
  const rank = (c: string) => {
    const primary = PRIMARY_CURRENCIES.indexOf(c)
    if (primary >= 0) return primary
    return entityCurrencies.includes(c) ? PRIMARY_CURRENCIES.length : PRIMARY_CURRENCIES.length + 1
  }
  return [...items].sort((a, b) => rank(a.currency) - rank(b.currency) || (a.currency < b.currency ? -1 : a.currency > b.currency ? 1 : 0))
}

// Částka zadaná uživatelem podle zvyklostí jeho jazyka (1 234,5 v češtině, 1,234.5 v angličtině) ve tvaru API
// s tečkou a nejvýš dvěma desetinnými místy. Neplatný zápis vrací null.
export function parseAmount(input: string, locale: string): string | null {
  const parts = new Intl.NumberFormat(locale).formatToParts(12345.6)
  const group = parts.find((p) => p.type === 'group')?.value ?? ''
  const decimal = parts.find((p) => p.type === 'decimal')?.value ?? '.'
  let s = input.trim().replace(/[\s\u00a0\u202f]/g, '')
  if (group && group.trim()) s = s.split(group).join('')
  if (decimal !== '.') {
    if (s.includes('.')) return null
    s = s.replace(decimal, '.')
  }
  s = s.replace(/^\u2212/, '-')
  return /^-?\d+(\.\d{1,2})?$/.test(s) ? s : null
}

// Cena jedné jednotky měny v CZK. Kurz platí za množství jednotek, například za 100 JPY.
export const perUnit = (r: { amount: number; rate: string }) => Number(r.rate) / r.amount

export const isActiveFetch = (f: Pick<ExchangeRateFetch, 'status'> | undefined) => !!f && (f.status === 'queued' || f.status === 'running')

// Dotazování na stav stažení: první půlminutu po sekundě, pak řidčeji až po 10 sekundách. Ukončené se nedotazuje.
export function fetchPollInterval(f: Pick<ExchangeRateFetch, 'status'> | undefined, updates: number): number | false {
  if (!isActiveFetch(f)) return false
  if (updates < 30) return 1000
  if (updates < 60) return 3000
  return 10_000
}

export type ChartPoint = { date: string; value: number }
export type Chart = { path: string; points: { x: number; y: number }[]; min: ChartPoint; max: ChartPoint; first: ChartPoint; last: ChartPoint; yTicks: { y: number; value: number }[] }

// Souřadnice čárového grafu v rámci width × height s okrajem pad. Osa x je čas podle kalendářních dnů, takže víkend
// a svátek bez lístku jsou vidět jako delší úsek. Osa y má rozsah od nejnižší po nejvyšší hodnotu se třemi popisky.
export function chartGeometry(data: ChartPoint[], width: number, height: number, pad: { top: number; right: number; bottom: number; left: number }): Chart | null {
  if (data.length < 2) return null
  const first = data[0]!
  const last = data[data.length - 1]!
  const span = Math.max(1, daysBetween(first.date, last.date))
  const min = data.reduce((a, b) => (b.value < a.value ? b : a))
  const max = data.reduce((a, b) => (b.value > a.value ? b : a))
  const range = max.value - min.value || Math.abs(max.value) * 0.01 || 1
  const low = min.value - range * 0.05
  const high = max.value + range * 0.05
  const w = width - pad.left - pad.right
  const h = height - pad.top - pad.bottom
  const x = (d: string) => pad.left + (daysBetween(first.date, d) / span) * w
  const y = (v: number) => pad.top + (1 - (v - low) / (high - low)) * h
  const points = data.map((p) => ({ x: round(x(p.date)), y: round(y(p.value)) }))
  const path = points.map((p, i) => `${i ? 'L' : 'M'}${p.x} ${p.y}`).join(' ')
  const yTicks = [min.value, (min.value + max.value) / 2, max.value].map((value) => ({ y: round(y(value)), value }))
  return { path, points, min, max, first, last, yTicks }
}

const round = (n: number) => Math.round(n * 10) / 10
