import { useQuery } from '@tanstack/react-query'
import { useApi } from '../../api/ApiContext'
import type { Report, ReportCatalog, ReportColumn } from '../../api/types'
import { localized, useI18n, type I18n } from '../../i18n/I18n'
import { entityOf, type FilterDraft } from './model'

type T = (key: string, params?: Record<string, string | number>) => string

// Popisky vlastních polí z katalogu (ADR-199) v jazyce uživatele. Vlastní pole nejsou v katalogu textů, popisek a volby nese
// katalog z API. Registr plní useReportCatalog při každém novém katalogu nebo změně jazyka, popisky polí a voleb pak čtou
// fieldLabel a enumLabel stejně jako u pevných polí.
const customLabels = new Map<string, { label: string; options: Map<string, string> }>()

function registerCustom(catalog: ReportCatalog, locale: string) {
  for (const e of catalog.entities) {
    for (const f of e.fields) {
      if (!f.custom) continue
      customLabels.set(`${e.entity}.${f.key}`, { label: localized(f.custom.label, f.custom.label_translations, locale), options: new Map(f.custom.options.map((o) => [o.code, localized(o.label, o.label_translations, locale)])) })
    }
  }
}

// Katalog reportů zúžený podle oprávnění a zapnutých modulů (ADR-183). Mění se jen se změnou oprávnění nebo modulů.
export function useReportCatalog(enabled = true) {
  const api = useApi()
  const { locale } = useI18n()
  return useQuery({
    queryKey: ['reports', 'catalog'],
    enabled,
    queryFn: () => api.get<ReportCatalog>('/v1/reports/catalog'),
    staleTime: 300_000,
    select: (catalog) => {
      registerCustom(catalog, locale)
      return catalog
    },
  })
}

// Popisky entit a polí jsou v katalogu textů pod klíči z kontraktu (ReportCatalog), vlastní pole z katalogu z API.
export const entityLabel = (t: T, entity: string) => t(`reports.entity.${entity}`)
export const fieldLabel = (t: T, entity: string, key: string) => customLabels.get(`${entity}.${key}`)?.label ?? t(`reports.field.${entity}.${key}`)
// Popisek hodnoty výčtu, u vlastního číselníku popisek volby.
export function enumLabel(t: T, entity: string, key: string, value: string) {
  const custom = customLabels.get(`${entity}.${key}`)
  return custom ? (custom.options.get(value) ?? value) : t(`reports.enum.${entity}.${key}`, { value })
}

// Pole filtru, přes odkaz jako Firma › Stav (ADR-187).
export function filterFieldLabel(t: T, catalog: ReportCatalog | undefined, entity: string, f: Pick<FilterDraft, 'field' | 'refField'>) {
  if (!f.refField) return fieldLabel(t, entity, f.field)
  const ref = entityOf(catalog, entity)?.fields.find((x) => x.key === f.field)?.ref ?? ''
  return t('reports.via', { ref: fieldLabel(t, entity, f.field), field: fieldLabel(t, ref, f.refField) })
}

// Záhlaví sloupce výsledku: pole, seskupení s obdobím, nebo výpočet nad polem.
export function columnLabel(t: T, entity: string, c: ReportColumn) {
  if (c.role === 'aggregate') return c.function === 'count' ? t('reports.fn_count') : t('reports.column_aggregate', { function: c.function ?? '', field: fieldLabel(t, entity, c.field ?? '') })
  if (c.role === 'group' && c.period) return t('reports.column_period', { field: fieldLabel(t, entity, c.field ?? ''), period: c.period })
  return fieldLabel(t, entity, c.field ?? c.key)
}

// První den období jako čitelné období v jazyce uživatele, například prosinec 2026 nebo 4. čtvrtletí 2026.
// Den RRRR-MM-DD je kalendářní den v pásmu firmy a neposouvá se (ADR-180).
export function periodLabel(i18n: I18n, value: string, period: string) {
  const [y, m] = value.split('-').map(Number) as [number, number]
  if (period === 'year') return i18n.t('reports.period_year', { year: String(y) })
  if (period === 'quarter') return i18n.t('reports.period_quarter', { quarter: Math.floor((m - 1) / 3) + 1, year: String(y) })
  if (period === 'month') return i18n.t('reports.period_month', { month: i18n.month(m), year: String(y) })
  if (period === 'week') return i18n.t('reports.period_week', { date: i18n.date(value) })
  return i18n.date(value)
}

export const visibilityLabel = (t: T, r: Pick<Report, 'visibility'>) => t('reports.visibility', { visibility: r.visibility })
