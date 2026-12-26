import { useId, useState, type ReactNode } from 'react'
import { ToggleButton, ToggleButtonGroup } from 'react-aria-components'
import type { ReportCell, ReportColumn, ReportDisplay, ReportRefValue, ReportResult } from '../../api/types'
import { localized, useI18n, type I18n } from '../../i18n/I18n'
import { columnLabel, periodLabel } from './labels'
import { ReportVisual } from './ReportVisual'
import styles from './Reports.module.css'

// Výsledek reportu jako tabulka se souhrny a mezisoučty (R3, ADR-184). Zobrazení je oddělené od dat výsledku, aby R4
// přidal graf nad stejným ReportResult a R5 export bez přestavby obrazovky: sloupce výsledku jsou typované a lišta
// výsledku (ResultBar) má místo pro přepínač zobrazení a akce.

const isRef = (c: ReportCell): c is ReportRefValue => typeof c === 'object' && c !== null && 'id' in c
const isMoney = (c: ReportCell): c is { amount: string; currency: string } => typeof c === 'object' && c !== null && 'amount' in c

function RefText({ value }: { value: ReportRefValue }) {
  const i18n = useI18n()
  // Po výmazu přeložená značka, mimo rozsah dat skrytý popisek, odkaz bez popisku (aktivita, úkol) jen pomlčka (ADR-186).
  if (value.anonymized) return <span className={styles.muted}>{i18n.t('common.anonymized')}</span>
  if (value.restricted) return <span className={styles.muted}>{i18n.t('reports.restricted')}</span>
  if (value.label === null || value.label === undefined) return <span aria-label={i18n.t('reports.no_label')}>—</span>
  return <>{localized(value.label, value.label_translations, i18n.locale)}</>
}

export function cellText(i18n: I18n, entity: string, col: ReportColumn, cell: ReportCell): ReactNode {
  if (cell === null || cell === undefined) return ''
  if (isRef(cell)) return <RefText value={cell} />
  if (isMoney(cell)) return i18n.money(cell.amount, cell.currency)
  switch (col.type) {
    case 'count':
      return i18n.number(Number(cell))
    case 'number':
      return i18n.number(String(cell))
    case 'date':
      return i18n.date(String(cell))
    case 'datetime':
      return i18n.dateTime(String(cell))
    case 'period':
      return periodLabel(i18n, String(cell), col.period ?? 'day')
    case 'boolean':
      return i18n.t('reports.bool', { value: String(cell) })
    case 'enum':
      return i18n.t(`reports.enum.${entity}.${col.field}`, { value: String(cell) })
    default:
      // Příjmení po výmazu nese značku, zobrazí se přeložený text (ADR-186).
      if (col.personal && cell === 'anonymized') return <span className={styles.muted}>{i18n.t('common.anonymized')}</span>
      return String(cell)
  }
}

const numeric = (c: ReportColumn) => ['count', 'number', 'money'].includes(c.type)

export function ReportTable({ result, caption }: { result: ReportResult; caption: string }) {
  const i18n = useI18n()
  const { t } = i18n
  const groups = result.columns.filter((c) => c.role === 'group').length
  // Mezisoučet první úrovně se ukáže pod poslední skupinou své hodnoty, řádky i mezisoučty jsou seřazené podle API.
  const subtotalFor = (key: string) => result.subtotals.find((s) => JSON.stringify(s.cells[0]) === key)
  const body: ReactNode[] = []
  result.rows.forEach((row, i) => {
    body.push(
      <tr key={`r${i}`}>
        {row.cells.map((cell, ci) => {
          const col = result.columns[ci]!
          const Tag = ci === 0 ? 'th' : 'td'
          return (
            <Tag key={ci} scope={ci === 0 ? 'row' : undefined} className={numeric(col) ? styles.num : undefined}>
              {cellText(i18n, result.entity, col, cell)}
            </Tag>
          )
        })}
      </tr>,
    )
    if (groups === 2) {
      const key = JSON.stringify(row.cells[0])
      const next = result.rows[i + 1]
      if (!next || JSON.stringify(next.cells[0]) !== key) {
        const sub = subtotalFor(key)
        if (sub)
          body.push(
            <tr key={`s${i}`} className={styles.subtotal}>
              <th scope="row">{t('reports.subtotal', { group: textOf(i18n, result, sub.cells[0] ?? null) })}</th>
              {sub.cells.slice(1).map((cell, ci) => (
                <td key={ci} className={numeric(result.columns[ci + 1]!) ? styles.num : undefined}>
                  {cellText(i18n, result.entity, result.columns[ci + 1]!, cell)}
                </td>
              ))}
            </tr>,
          )
      }
    }
  })
  return (
    <div className={styles.tableWrap} tabIndex={0} role="region" aria-label={t('reports.table_region', { caption })}>
      <table className={styles.result}>
        <caption className="visually-hidden">{caption}</caption>
        <thead>
          <tr>
            {result.columns.map((c) => (
              <th key={c.key} scope="col" className={numeric(c) ? styles.num : undefined}>
                {columnLabel(t, result.entity, c)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{body}</tbody>
        {result.total ? (
          <tfoot>
            <tr className={styles.total}>
              {result.total.cells.map((cell, ci) =>
                ci === 0 ? (
                  <th key={ci} scope="row">
                    {cell === null ? t('reports.total') : cellText(i18n, result.entity, result.columns[0]!, cell)}
                  </th>
                ) : (
                  <td key={ci} className={numeric(result.columns[ci]!) ? styles.num : undefined}>
                    {cellText(i18n, result.entity, result.columns[ci]!, cell)}
                  </td>
                ),
              )}
            </tr>
          </tfoot>
        ) : null}
      </table>
    </div>
  )
}

// Text hodnoty skupiny pro popisek mezisoučtu.
function textOf(i18n: I18n, result: ReportResult, cell: ReportCell): string {
  const col = result.columns[0]!
  if (cell === null) return i18n.t('reports.empty_value')
  if (isRef(cell)) return cell.anonymized ? i18n.t('common.anonymized') : cell.restricted ? i18n.t('reports.restricted') : localized(cell.label ?? '', cell.label_translations, i18n.locale)
  const v = cellText(i18n, result.entity, col, cell)
  return typeof v === 'string' ? v : String(cell)
}

// Informace k výsledku: přepočet měn a předběžný kurz, strop řádků, pásmo období a čas výpočtu.
export function ResultInfo({ result }: { result: ReportResult }) {
  const i18n = useI18n()
  const { t } = i18n
  const c = result.currency
  return (
    <div className={styles.info}>
      {result.truncated ? (
        <p role="status" className={styles.notice}>
          {t('reports.truncated', { limit: result.row_limit })}
        </p>
      ) : null}
      {c ? (
        <p>
          {t('reports.currency_target', { currency: c.target, mode: c.mode })}
          {c.converted && c.rate_date_from && c.rate_date_to ? ` ${t('reports.currency_converted', { from: i18n.date(c.rate_date_from), to: i18n.date(c.rate_date_to), same: String(c.rate_date_from === c.rate_date_to) })}` : ''}
        </p>
      ) : null}
      {c?.provisional ? (
        <p role="status" className={styles.notice}>
          {t('reports.currency_provisional')}
        </p>
      ) : null}
      <p className={styles.muted}>{t('reports.generated', { at: i18n.dateTime(result.generated_at), zone: result.time_zone, rows: result.row_count })}</p>
    </div>
  )
}

// Přepínač grafu a tabulky. Tabulka nese stejná data jako graf a je přístupnou náhradou grafu (ADR-189).
export function ViewSwitch({ value, onChange, label }: { value: 'chart' | 'table'; onChange(v: 'chart' | 'table'): void; label: string }) {
  const { t } = useI18n()
  return (
    <ToggleButtonGroup aria-label={label} selectionMode="single" disallowEmptySelection selectedKeys={[value]} onSelectionChange={(keys) => onChange([...keys][0] as 'chart' | 'table')} className={styles.switch}>
      <ToggleButton id="chart" className={styles.switchButton}>
        {t('reports.view_chart')}
      </ToggleButton>
      <ToggleButton id="table" className={styles.switchButton}>
        {t('reports.view_table')}
      </ToggleButton>
    </ToggleButtonGroup>
  )
}

// Výsledek s lištou. Lišta nese akce obrazovky (spustit znovu, uložit), přepínač grafu a tabulky a v R5 export.
// Graf se ukáže podle zobrazení v definici, tabulka je vždy po ruce se stejnými daty.
export function ReportResultView({ result, caption, actions, display }: { result: ReportResult; caption: string; actions?: ReactNode; display?: ReportDisplay | undefined }) {
  const i18n = useI18n()
  const heading = useId()
  const [view, setView] = useState<'chart' | 'table'>('chart')
  const empty = result.rows.length === 0 && !result.total
  const charted = !!display && display.type !== 'table'
  return (
    <section className={styles.resultSection} aria-labelledby={heading}>
      <div className={styles.resultBar}>
        <h2 id={heading}>{i18n.t('reports.result')}</h2>
        <div className={styles.resultActions}>
          {charted ? <ViewSwitch value={view} onChange={setView} label={i18n.t('reports.view_label', { caption })} /> : null}
          {actions}
        </div>
      </div>
      <ResultInfo result={result} />
      {empty ? <p className={styles.muted}>{i18n.t('reports.result_empty')}</p> : charted && view === 'chart' ? <ReportVisual result={result} display={display} caption={caption} /> : <ReportTable result={result} caption={caption} />}
    </section>
  )
}
