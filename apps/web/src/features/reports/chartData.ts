import type { ReportCell, ReportColumn, ReportDisplay, ReportRefValue, ReportResult } from '../../api/types'
import { localized, type I18n } from '../../i18n/I18n'
import { addDays } from '../../i18n/format'
import { periodLabel } from './labels'

// Převod výsledku reportu na data grafu (ADR-189). Graf je jen jiná podoba téhož výsledku: kategorie jsou skupiny první
// úrovně, řady skupiny druhé úrovně a hodnota je zvolený výpočet. Výsledek, který by graf nezobrazil srozumitelně (koláč
// s mnoha skupinami nebo zápornou hodnotou, mnoho řad), graf odmítne s důvodem a obrazovka ukáže tabulku.

export const MAX_PIE_SLICES = 8
export const MAX_SERIES = 8
export const MAX_BAR_CATEGORIES = 40
const MAX_FILLED_PERIODS = 400

export type ChartSeriesData = { key: string; label: string; values: (number | null)[] }
export type ChartData =
  | { kind: 'table' }
  | { kind: 'metric'; column: ReportColumn; value: number | null; cell: ReportCell; previous: { cell: ReportCell; value: number | null } | null }
  | { kind: 'bar' | 'line' | 'pie' | 'donut'; stacked: boolean; column: ReportColumn; categories: string[]; series: ChartSeriesData[]; currency: string | null }
  | { kind: 'refused'; reason: 'too_many_slices' | 'too_many_series' | 'too_many_categories' | 'negative' | 'empty'; count: number; limit: number }

const isRef = (c: ReportCell): c is ReportRefValue => typeof c === 'object' && c !== null && 'id' in c
const isMoney = (c: ReportCell): c is { amount: string; currency: string } => typeof c === 'object' && c !== null && 'amount' in c

// Číselná hodnota buňky výpočtu: počet, desetinné číslo jako řetězec nebo částka.
export function numeric(cell: ReportCell): number | null {
  if (cell === null || cell === undefined) return null
  if (typeof cell === 'number') return cell
  if (isMoney(cell)) return Number(cell.amount)
  if (typeof cell === 'string' && cell.trim() !== '' && !Number.isNaN(Number(cell))) return Number(cell)
  return null
}

// Popisek skupiny jako text: odkaz s popiskem, skrytý a anonymizovaný záznam přeloženým textem, období podle jazyka.
export function groupText(i18n: I18n, entity: string, col: ReportColumn, cell: ReportCell): string {
  if (cell === null || cell === undefined) return i18n.t('reports.empty_value')
  if (isRef(cell)) {
    if (cell.anonymized) return i18n.t('common.anonymized')
    if (cell.restricted || cell.label === null || cell.label === undefined) return i18n.t('reports.restricted')
    return localized(cell.label, cell.label_translations, i18n.locale)
  }
  if (col.type === 'period') return periodLabel(i18n, String(cell), col.period ?? 'day')
  if (col.type === 'enum') return i18n.t(`reports.enum.${entity}.${col.field}`, { value: String(cell) })
  if (col.type === 'boolean') return i18n.t('reports.bool', { value: String(cell) })
  if (col.type === 'date') return i18n.date(String(cell))
  if (col.type === 'number') return i18n.number(String(cell))
  return String(cell)
}

// Formát hodnoty výpočtu na ose, v popisku a v textu grafu podle jazyka uživatele (ADR-110, ADR-180).
export function valueFormat(i18n: I18n, col: ReportColumn, currency: string | null): (v: number) => string {
  if (col.type === 'money' && currency) return (v) => i18n.money(String(Math.round(v * 100) / 100), currency)
  if (col.type === 'count') return (v) => i18n.number(v, { maxFraction: 0 })
  if (col.type === 'date') return (v) => i18n.number(v)
  return (v) => i18n.number(v, { maxFraction: 4 })
}

const daysInMonth = (day: string) => {
  const [y, m] = day.split('-').map(Number) as [number, number]
  return new Date(Date.UTC(y, m, 0)).getUTCDate()
}

// První den následujícího období ve tvaru RRRR-MM-DD. Kalendářní den v pásmu firmy se neposouvá (ADR-180, ADR-183).
export function nextPeriod(day: string, unit: string): string {
  if (unit === 'day') return addDays(day, 1)
  if (unit === 'week') return addDays(day, 7)
  if (unit === 'month') return addDays(day, daysInMonth(day))
  if (unit === 'quarter') return nextPeriod(nextPeriod(nextPeriod(day, 'month'), 'month'), 'month')
  const y = Number(day.slice(0, 4))
  return addDays(day, y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 366 : 365)
}

export function chartData(i18n: I18n, result: ReportResult, display: ReportDisplay | undefined): ChartData {
  const type = display?.type ?? 'table'
  if (type === 'table') return { kind: 'table' }
  const groups = result.columns.filter((c) => c.role === 'group')
  const aggIndex = groups.length + (display?.aggregate ?? 0)
  const column = result.columns[aggIndex]
  if (!column) return { kind: 'table' }
  const currency = result.currency?.target ?? null
  if (type === 'metric') {
    const cell = result.total?.cells[aggIndex] ?? null
    const prevCell = result.comparison?.status === 'ok' ? (result.comparison.total?.cells[aggIndex] ?? null) : null
    return { kind: 'metric', column, cell, value: numeric(cell), previous: result.comparison?.status === 'ok' ? { cell: prevCell, value: numeric(prevCell) ?? (column.type === 'count' ? 0 : null) } : null }
  }
  if (!result.rows.length) return { kind: 'refused', reason: 'empty', count: 0, limit: 0 }
  const key = (c: ReportCell) => JSON.stringify(c ?? null)
  const firstCol = groups[0]!
  // Kategorie v pořadí řádků výsledku (řazení podle API), u časové řady doplněná chybějící období.
  let categories: ReportCell[] = []
  for (const r of result.rows) if (!categories.some((c) => key(c) === key(r.cells[0] ?? null))) categories.push(r.cells[0] ?? null)
  const fillZero = column.type === 'count' || column.function === 'sum'
  if (type === 'line' && firstCol.type === 'period' && firstCol.period) {
    const days = categories.filter((c): c is string => typeof c === 'string').sort()
    if (days.length) {
      const filled: string[] = []
      for (let d = days[0]!; d <= days.at(-1)! && filled.length < MAX_FILLED_PERIODS; d = nextPeriod(d, firstCol.period)) filled.push(d)
      categories = [...filled, ...(categories.some((c) => c === null) ? [null] : [])]
    }
  }
  const labels = categories.map((c) => groupText(i18n, result.entity, firstCol, c))
  const index = new Map(categories.map((c, i) => [key(c), i]))
  let series: ChartSeriesData[]
  if (groups.length === 2) {
    const secondCol = groups[1]!
    const order: ReportCell[] = []
    for (const r of result.rows) if (!order.some((c) => key(c) === key(r.cells[1] ?? null))) order.push(r.cells[1] ?? null)
    if (order.length > MAX_SERIES) return { kind: 'refused', reason: 'too_many_series', count: order.length, limit: MAX_SERIES }
    series = order.map((s) => ({ key: key(s), label: groupText(i18n, result.entity, secondCol, s), values: categories.map(() => (fillZero ? 0 : null)) as (number | null)[] }))
    const byKey = new Map(series.map((s) => [s.key, s]))
    for (const r of result.rows) byKey.get(key(r.cells[1] ?? null))!.values[index.get(key(r.cells[0] ?? null))!] = numeric(r.cells[aggIndex] ?? null)
  } else {
    const values: (number | null)[] = categories.map(() => (fillZero && type === 'line' ? 0 : null))
    for (const r of result.rows) values[index.get(key(r.cells[0] ?? null))!] = numeric(r.cells[aggIndex] ?? null)
    series = [{ key: column.key, label: '', values }]
  }
  if (type === 'pie' || type === 'donut') {
    if (categories.length > MAX_PIE_SLICES) return { kind: 'refused', reason: 'too_many_slices', count: categories.length, limit: MAX_PIE_SLICES }
    if (series[0]!.values.some((v) => v !== null && v < 0)) return { kind: 'refused', reason: 'negative', count: categories.length, limit: MAX_PIE_SLICES }
  }
  if (type === 'bar' && categories.length > MAX_BAR_CATEGORIES) return { kind: 'refused', reason: 'too_many_categories', count: categories.length, limit: MAX_BAR_CATEGORIES }
  return { kind: type, stacked: type === 'bar' && !!display?.stacked && groups.length === 2, column, categories: labels, series, currency }
}
