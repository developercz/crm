import type { ReportDisplay, ReportResult } from '../../api/types'
import { useI18n } from '../../i18n/I18n'
import { Chart } from '../../components/chart/Chart'
import { chartData, valueFormat } from './chartData'
import { columnLabel } from './labels'
import styles from './Reports.module.css'

// Graf nebo číslo s trendem nad výsledkem reportu (ADR-189). Tabulku se stejnými daty nabízí lišta výsledku přepínačem.
export function ReportVisual({ result, display, caption }: { result: ReportResult; display: ReportDisplay | undefined; caption: string }) {
  const i18n = useI18n()
  const { t } = i18n
  const data = chartData(i18n, result, display)
  if (data.kind === 'table') return null
  if (data.kind === 'refused') {
    return (
      <p role="status" className={styles.notice}>
        {t('reports.chart_refused', { reason: data.reason, count: data.count, limit: data.limit })}
      </p>
    )
  }
  const measure = columnLabel(t, result.entity, data.column)
  const format = valueFormat(i18n, data.column, result.currency?.target ?? null)
  if (data.kind === 'metric') {
    const prev = data.previous
    const c = result.comparison
    const delta = prev && data.value !== null && prev.value !== null ? data.value - prev.value : null
    const change = delta !== null && prev!.value ? i18n.percent(Math.abs(delta) / Math.abs(prev!.value), 1) : ''
    // Bez předchozí hodnoty (nula) jde říct jen více nebo méně, procento změny nemá smysl.
    const direction = delta === null ? 'none' : delta > 0 ? (change ? 'up' : 'more') : delta < 0 ? (change ? 'down' : 'less') : 'same'
    return (
      <figure className={styles.metric} aria-label={t('reports.metric_label', { caption })}>
        <p className={styles.metricValue}>{data.value === null ? t('chart.no_value') : format(data.value)}</p>
        <p className={styles.metricMeasure}>{measure}</p>
        {prev && c ? (
          <p className={`${styles.metricTrend} ${direction === 'up' || direction === 'more' ? styles.trendUp : direction === 'down' || direction === 'less' ? styles.trendDown : ''}`}>
            <span aria-hidden="true">{direction === 'up' || direction === 'more' ? '▲' : direction === 'down' || direction === 'less' ? '▼' : '•'}</span>{' '}
            {t('reports.metric_trend', { direction, change, previous: prev.value === null ? t('chart.no_value') : format(prev.value), from: i18n.date(c.previous_from ?? ''), to: i18n.date(c.previous_to ?? '') })}
          </p>
        ) : c ? (
          <p className={styles.muted}>{t('reports.metric_no_comparison', { status: c.status })}</p>
        ) : null}
      </figure>
    )
  }
  const single = data.series.length === 1
  const values = data.series[0]!.values
  let summary: string
  if (single) {
    const known = values.map((v, i) => ({ v, i })).filter((x): x is { v: number; i: number } => x.v !== null)
    const max = known.reduce((a, b) => (b.v > a.v ? b : a), known[0]!)
    const min = known.reduce((a, b) => (b.v < a.v ? b : a), known[0]!)
    summary = known.length
      ? t('reports.chart_summary', { type: data.kind, measure, groups: data.categories.length, max: data.categories[max.i]!, maxValue: format(max.v), min: data.categories[min.i]!, minValue: format(min.v) })
      : t('reports.chart_summary_empty', { type: data.kind, measure })
  } else {
    summary = t('reports.chart_summary_series', { type: data.kind, measure, groups: data.categories.length, series: i18n.list(data.series.map((s) => s.label)) })
  }
  const seriesLabel = result.columns.filter((c) => c.role === 'group')[1]
  return (
    <Chart
      kind={data.kind}
      title={t('reports.chart_title', { caption, measure })}
      summary={summary}
      categories={data.categories}
      series={single ? [{ ...data.series[0]!, label: measure }] : data.series}
      stacked={data.stacked}
      format={format}
      {...(seriesLabel ? { caption: t('reports.chart_series_caption', { field: columnLabel(t, result.entity, seriesLabel) }) } : {})}
    />
  )
}
