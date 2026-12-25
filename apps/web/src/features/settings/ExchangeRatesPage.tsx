import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Cell, Column, FieldError, Form, Input, Label, ListBox, ListBoxItem, Popover, Row, Select, SelectValue, Table, TableBody, TableHeader, TextField } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import { usePolicies, useUsers } from '../../api/hooks'
import type { CurrencyConversion, ExchangeRateFetch, ExchangeRateFetchCreate, ExchangeRateList, ExchangeRateRun, ExchangeRateSeries, LegalEntity } from '../../api/types'
import { useI18n, useT, type I18n } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { ProblemAlert } from '../../components/ProblemAlert'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { Skeleton } from '../../components/Skeleton'
import { EmptyState } from '../../components/EmptyState'
import { SubmitButton } from '../../components/SubmitButton'
import { addDays, todayIn } from '../../i18n/format'
import { useDealCurrencies } from '../deals/currencies'
import { chartGeometry, CNB_TIME_ZONE, daysBetween, fetchPollInterval, FIRST_DATE, isActiveFetch, isDate, MAX_FETCH_DAYS, MAX_SERIES_DAYS, orderRates, perUnit } from './fxRules'
import ui from '../../components/ui.module.css'
import styles from './Settings.module.css'

// Kurzy ČNB a přepočet měn (ADR-177). Kurzy, vývoj měny a přepočet čte každý přihlášený. Ruční stažení a doplnění
// historie má jen správce s crm:settings:admin. Vypnutý konektor (kill switch module.fx) ukáže jen stav, operace by
// vracely 503 module-disabled.

const BASE = 'CZK'
const isMissing = (e: unknown) => e instanceof ApiError && e.status === 404 && e.slug === 'exchange-rate-missing'

// Číselné formáty obrazovky přes společné formátování podle jazyka uživatele (format.ts). Kurz ČNB má tři desetinná
// místa, kontrakt dovoluje čtyři. Kurz z API je řetězec a formátuje se přesně bez převodu na číslo.
function useFormats() {
  const i18n = useI18n()
  return useMemo(
    () => ({
      currencyName: i18n.currencyName,
      rate: (v: string | number) => i18n.number(v, { minFraction: 3, maxFraction: 4 }),
      change: (v: number) => i18n.number(v, { minFraction: 3, maxFraction: 4, sign: true }),
      cross: (v: string) => i18n.number(v, { minFraction: 4, maxFraction: 6 }),
      integer: (v: number) => i18n.number(v, { maxFraction: 0 }),
    }),
    [i18n],
  )
}

// Částka přepočtu podle zvyklostí jazyka ve tvaru parametru API, i záporná, s nejvýš dvěma desetinnými místy.
const conversionAmount = (i18n: I18n, v: string) => i18n.parseDecimal(v, { maxFraction: 2, negative: true })

function useLegalEntityCurrencies() {
  const api = useApi()
  const q = useQuery({ queryKey: ['legal-entities'], queryFn: () => api.get<{ items: LegalEntity[] }>('/v1/legal-entities'), staleTime: 300_000 })
  return [...new Set((q.data?.items ?? []).filter((e) => e.status === 'active').map((e) => e.currency))]
}

export function ExchangeRatesPage() {
  const t = useT()
  const session = useSession()
  const enabled = session.moduleEnabled('fx')
  const admin = session.can('crm:settings:admin')
  // Chybějící den z tabulky nebo přepočtu předvyplní doplnění historie a přesune na něj fokus.
  const [prefill, setPrefill] = useState<{ from: string; to: string; stamp: number } | null>(null)
  const onBackfill = admin && enabled ? (date: string) => setPrefill({ from: date, to: date, stamp: Date.now() }) : undefined
  return (
    <section aria-labelledby="fx-title">
      <h2 id="fx-title">{t('settings.exchange_rates')}</h2>
      <p className={ui.hint}>{t('fx.intro')}</p>
      <FxStatus enabled={enabled} admin={admin} />
      {enabled ? (
        <>
          <RatesAtDate onBackfill={onBackfill} />
          <RateSeries />
          <Conversion onBackfill={onBackfill} />
          {admin ? <Fetches key={prefill?.stamp ?? 0} prefill={prefill} /> : null}
        </>
      ) : null}
    </section>
  )
}

function FxStatus({ enabled, admin }: { enabled: boolean; admin: boolean }) {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  // Bez data vrací API kurzy k dnešku. rate_date je den posledního lístku, provisional říká, že ČNB pro dnešek
  // nový lístek ještě vyhlásit může.
  const latest = useQuery({ queryKey: ['fx', 'rates', 'latest'], enabled, queryFn: () => api.get<ExchangeRateList>('/v1/exchange-rates') })
  const fetches = useQuery({ queryKey: ['fx', 'fetches'], enabled: enabled && admin, queryFn: () => api.get<{ items: ExchangeRateFetch[] }>('/v1/settings/exchange-rates/fetches') })
  // Poslední běh denní úlohy vidí každý přihlášený, kód chyby API vrací jen správci (ADR-179).
  const runs = useQuery({ queryKey: ['fx', 'runs'], enabled, queryFn: () => api.get<{ items: ExchangeRateRun[] }>('/v1/exchange-rate-runs') })
  const last = fetches.data?.items[0]
  const lastRun = runs.data?.items[0]
  return (
    <section aria-labelledby="fx-status-title" className={styles.preview}>
      <h3 id="fx-status-title">{t('fx.status_title')}</h3>
      {!enabled ? (
        <div className={styles.notice} role="status">
          <p>
            <strong>{t('fx.disabled')}</strong>
          </p>
          <p>{admin ? t('fx.disabled_admin') : t('fx.disabled_hint')}</p>
          {admin ? (
            <p>
              <Link to="/settings/features">{t('fx.disabled_link')}</Link>
            </p>
          ) : null}
        </div>
      ) : null}
      <dl className={styles.summary}>
        <dt>{t('fx.source')}</dt>
        <dd>{t('fx.source_cnb')}</dd>
        <dt>{t('fx.connector')}</dt>
        <dd>{t('fx.connector_state', { enabled: String(enabled) })}</dd>
        {enabled ? (
          <>
            <dt>{t('fx.last_list')}</dt>
            <dd>{latest.isPending ? t('common.loading') : latest.data ? <time dateTime={latest.data.rate_date}>{i18n.date(latest.data.rate_date)}</time> : isMissing(latest.error) ? t('fx.no_lists') : t('fx.status_unknown')}</dd>
            <dt>{t('fx.today_rate')}</dt>
            <dd>{latest.data ? (latest.data.provisional ? t('fx.today_provisional') : t('fx.today_confirmed')) : latest.isPending ? t('common.loading') : t('fx.status_unknown')}</dd>
            <dt>{t('fx.last_run')}</dt>
            <dd>{runs.isPending ? t('common.loading') : lastRun ? <RunSummary run={lastRun} admin={admin} /> : runs.error ? t('fx.status_unknown') : t('fx.no_runs')}</dd>
          </>
        ) : null}
        {enabled && admin ? (
          <>
            <dt>{t('fx.last_fetch')}</dt>
            <dd>{fetches.isPending ? t('common.loading') : last ? <FetchSummary fetch={last} /> : fetches.error ? t('fx.status_unknown') : t('fx.no_fetches')}</dd>
          </>
        ) : null}
      </dl>
      {latest.error && !isMissing(latest.error) ? <ProblemAlert error={latest.error} onRetry={() => void latest.refetch()} /> : null}
      {fetches.error ? <ProblemAlert error={fetches.error} onRetry={() => void fetches.refetch()} /> : null}
      {runs.error ? <ProblemAlert error={runs.error} onRetry={() => void runs.refetch()} /> : null}
    </section>
  )
}

// Výsledek a čas posledního automatického běhu, den lístku a počet měn. Chybu s radou vidí jen správce.
function RunSummary({ run, admin }: { run: ExchangeRateRun; admin: boolean }) {
  const t = useT()
  const i18n = useI18n()
  return (
    <>
      {t('fx.run_result', { result: run.result })}, <time dateTime={run.finished_at}>{i18n.dateTime(run.finished_at)}</time>
      {run.rate_date ? <span className={styles.block}>{t('fx.run_list', { date: i18n.date(run.rate_date), currencies: run.currencies ?? 0 })}</span> : null}
      {run.result === 'failed' ? (
        <span className={styles.block}>
          {admin && run.error_code ? `${t('fx.fetch_error', { code: run.error_code })} ${t('fx.run_error_hint')}` : t('fx.run_failed_hint')}
        </span>
      ) : null}
    </>
  )
}

function FetchSummary({ fetch }: { fetch: ExchangeRateFetch }) {
  const t = useT()
  const i18n = useI18n()
  return (
    <>
      {t('fx.fetch_status', { status: fetch.status })}, {t('fx.period', { from: i18n.date(fetch.from), to: i18n.date(fetch.to), same: String(fetch.from === fetch.to) })}
      {fetch.finished_at ? `, ${i18n.dateTime(fetch.finished_at)}` : null}
      {fetch.error_code ? <span className={styles.block}>{t('fx.fetch_error', { code: fetch.error_code })}</span> : null}
    </>
  )
}

function MissingRates({ date, onBackfill }: { date: string; onBackfill?: (date: string) => void }) {
  const t = useT()
  const i18n = useI18n()
  return (
    <div role="alert" className={styles.notice}>
      <p>
        <strong>{t('fx.missing', { date: i18n.date(date) })}</strong>
      </p>
      <p>{onBackfill ? t('fx.missing_admin') : t('fx.missing_hint')}</p>
      {onBackfill ? (
        <Button className={ui.button} onPress={() => onBackfill(date)}>
          {t('fx.missing_backfill')}
        </Button>
      ) : null}
    </div>
  )
}

function DateField({ label, value, onChange, name, autoFocus, validate, max }: { label: string; value: string; onChange(v: string): void; name: string; autoFocus?: boolean; validate?: (v: string) => string | null; max?: string }) {
  return (
    <TextField name={name} type="date" value={value} onChange={onChange} isRequired className={ui.field} autoFocus={autoFocus} validate={validate} validationBehavior="aria">
      <Label>{label}</Label>
      <Input max={max} />
      <FieldError className={ui.fieldError} />
    </TextField>
  )
}

function CurrencySelect({ label, name, value, onChange, codes }: { label: string; name: string; value: string; onChange(v: string): void; codes: string[] }) {
  const f = useFormats()
  return (
    <Select name={name} selectedKey={value} onSelectionChange={(k) => onChange(String(k))} isRequired className={ui.field}>
      <Label>{label}</Label>
      <Button>
        <SelectValue />
      </Button>
      <FieldError className={ui.fieldError} />
      <Popover className={ui.popover}>
        <ListBox className={ui.listBox} items={codes.map((id) => ({ id }))}>
          {(c) => (
            <ListBoxItem id={c.id} textValue={`${c.id} ${f.currencyName(c.id)}`} className={ui.option}>
              {c.id} – {f.currencyName(c.id)}
            </ListBoxItem>
          )}
        </ListBox>
      </Popover>
    </Select>
  )
}

function RatesAtDate({ onBackfill }: { onBackfill?: (date: string) => void }) {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const f = useFormats()
  const entity = useLegalEntityCurrencies()
  const primary = useDealCurrencies().allowed.filter((c) => c !== BASE)
  const [date, setDate] = useState(() => i18n.today())
  const valid = isDate(date)
  const rates = useQuery({ queryKey: ['fx', 'rates', date], enabled: valid, queryFn: () => api.get<ExchangeRateList>('/v1/exchange-rates', { date }) })
  const items = rates.data ? orderRates(rates.data.items, primary, entity) : []
  return (
    <section aria-labelledby="fx-rates-title" className={styles.preview}>
      <h3 id="fx-rates-title">{t('fx.rates_title')}</h3>
      <div className={styles.fxFilters}>
        <DateField name="rates_date" label={t('fx.date')} value={date} onChange={setDate} />
      </div>
      {entity.length ? <p className={ui.hint}>{t('fx.entity_currencies', { currencies: i18n.list(entity) })}</p> : null}
      {!valid ? null : rates.isPending ? (
        <Skeleton lines={6} label={t('common.loading')} />
      ) : isMissing(rates.error) ? (
        <MissingRates date={date} onBackfill={onBackfill} />
      ) : rates.error ? (
        <ProblemAlert error={rates.error} onRetry={() => void rates.refetch()} />
      ) : (
        <>
          <div className={styles.fxInfo} aria-live="polite">
            {rates.data.rate_date !== rates.data.date ? <p>{t('fx.rates_list_from', { date: i18n.date(rates.data.rate_date) })}</p> : null}
            {rates.data.provisional ? (
              <p>
                <span className={styles.fxProvisional}>{t('fx.provisional')}</span> {t('fx.provisional_hint')}
              </p>
            ) : null}
          </div>
          {!items.length ? (
            <EmptyState text={t('fx.rates_empty')} />
          ) : (
            <div className={ui.tableContainer}>
              <Table aria-labelledby="fx-rates-title" className={ui.table}>
                <TableHeader>
                  <Column isRowHeader>{t('fx.code')}</Column>
                  <Column>{t('fx.currency')}</Column>
                  <Column>{t('fx.amount')}</Column>
                  <Column className={styles.fxNumber}>{t('fx.rate_czk')}</Column>
                </TableHeader>
                <TableBody items={items.map((r) => ({ ...r, id: r.currency }))} dependencies={[i18n.locale, entity, primary]}>
                  {(r) => {
                    const deal = primary.includes(r.currency)
                    const own = entity.includes(r.currency)
                    return (
                      <Row id={r.id} className={deal || own ? styles.fxHighlight : undefined}>
                        <Cell>
                          <strong>{r.currency}</strong>
                        </Cell>
                        <Cell>
                          {f.currencyName(r.currency)}
                          {deal ? <span className={`${styles.tag} ${styles.fxTag}`}>{t('fx.tag_deal_currency')}</span> : null}
                          {own ? <span className={`${styles.tag} ${styles.fxTag}`}>{t('fx.tag_entity')}</span> : null}
                        </Cell>
                        <Cell>{f.integer(r.amount)}</Cell>
                        <Cell className={styles.fxNumber}>{f.rate(r.rate)}</Cell>
                      </Row>
                    )
                  }}
                </TableBody>
              </Table>
            </div>
          )}
        </>
      )}
    </section>
  )
}

function useCurrencies() {
  const api = useApi()
  const latest = useQuery({ queryKey: ['fx', 'rates', 'latest'], queryFn: () => api.get<ExchangeRateList>('/v1/exchange-rates') })
  return (latest.data?.items ?? []).map((r) => r.currency).sort()
}

function RateSeries() {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const f = useFormats()
  const codes = useCurrencies()
  const [currency, setCurrency] = useState('EUR')
  const [to, setTo] = useState(() => i18n.today())
  const [from, setFrom] = useState(() => addDays(i18n.today(), -30))
  const selected = codes.includes(currency) ? currency : (codes[0] ?? currency)
  const rangeError = !isDate(from) || !isDate(to) ? null : from > to ? t('fx.validation_order') : daysBetween(from, to) > MAX_SERIES_DAYS ? t('fx.validation_series_year') : null
  const valid = isDate(from) && isDate(to) && !rangeError && codes.length > 0
  const series = useQuery({ queryKey: ['fx', 'series', selected, from, to], enabled: valid, queryFn: () => api.get<ExchangeRateSeries>(`/v1/exchange-rates/${selected}`, { from, to }) })
  const items = series.data?.items ?? []
  const amount = items.at(-1)?.amount ?? 1
  const values = items.map((r) => ({ date: r.rate_date, value: perUnit(r) * amount }))
  return (
    <section aria-labelledby="fx-series-title" className={styles.preview}>
      <h3 id="fx-series-title">{t('fx.series_title')}</h3>
      <div className={styles.fxFilters}>
        <CurrencySelect name="series_currency" label={t('fx.currency')} value={selected} onChange={setCurrency} codes={codes} />
        <DateField name="series_from" label={t('fx.from')} value={from} onChange={setFrom} />
        <DateField name="series_to" label={t('fx.to')} value={to} onChange={setTo} validate={() => rangeError} />
      </div>
      {!valid ? null : series.isPending ? (
        <Skeleton lines={6} label={t('common.loading')} />
      ) : series.error ? (
        <ProblemAlert error={series.error} listErrors onRetry={() => void series.refetch()} />
      ) : !items.length ? (
        <EmptyState text={t('fx.series_empty')} />
      ) : (
        <>
          <RateChart currency={selected} amount={amount} points={values} />
          <div className={ui.tableContainer}>
            <Table aria-label={t('fx.series_table', { currency: selected })} className={ui.table}>
              <TableHeader>
                <Column isRowHeader>{t('fx.list_date')}</Column>
                <Column>{t('fx.amount')}</Column>
                <Column className={styles.fxNumber}>{t('fx.rate_czk')}</Column>
                <Column className={styles.fxNumber}>{t('fx.change')}</Column>
              </TableHeader>
              <TableBody items={items.map((r, i) => ({ ...r, id: r.rate_date, change: i ? values[i]!.value - values[i - 1]!.value : null }))} dependencies={[i18n.locale]}>
                {(r) => (
                  <Row id={r.id}>
                    <Cell>
                      <time dateTime={r.rate_date}>{i18n.date(r.rate_date)}</time>
                    </Cell>
                    <Cell>{f.integer(r.amount)}</Cell>
                    <Cell className={styles.fxNumber}>{f.rate(r.rate)}</Cell>
                    <Cell className={styles.fxNumber}>{r.change === null ? '' : f.change(r.change)}</Cell>
                  </Row>
                )}
              </TableBody>
            </Table>
          </div>
        </>
      )}
    </section>
  )
}

// Čárový graf v SVG bez knihovny a bez atributů style, aby prošel CSP (ADR-157). Graf je obrázek s textovým popisem,
// přesné hodnoty nese tabulka pod ním.
const W = 640
const H = 220
const PAD = { top: 12, right: 16, bottom: 28, left: 64 }

function RateChart({ currency, amount, points }: { currency: string; amount: number; points: { date: string; value: number }[] }) {
  const t = useT()
  const i18n = useI18n()
  const f = useFormats()
  const id = useId()
  const chart = chartGeometry(points, W, H, PAD)
  if (!chart) return null
  const end = chart.points.at(-1)!
  return (
    <figure className={styles.fxChart}>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-labelledby={`${id}-title ${id}-desc`} className={styles.fxChartSvg}>
        <title id={`${id}-title`}>{t('fx.chart_title', { currency, amount })}</title>
        <desc id={`${id}-desc`}>
          {t('fx.chart_summary', {
            from: i18n.date(chart.first.date),
            to: i18n.date(chart.last.date),
            first: f.rate(chart.first.value),
            last: f.rate(chart.last.value),
            min: f.rate(chart.min.value),
            minDate: i18n.date(chart.min.date),
            max: f.rate(chart.max.value),
            maxDate: i18n.date(chart.max.date),
          })}
        </desc>
        {chart.yTicks.map((tick) => (
          <g key={tick.y} aria-hidden="true">
            <line x1={PAD.left} x2={W - PAD.right} y1={tick.y} y2={tick.y} className={styles.fxGrid} />
            <text x={PAD.left - 6} y={tick.y + 4} textAnchor="end" className={styles.fxAxis}>
              {f.rate(tick.value)}
            </text>
          </g>
        ))}
        <g aria-hidden="true">
          <text x={PAD.left} y={H - 8} className={styles.fxAxis}>
            {i18n.date(chart.first.date)}
          </text>
          <text x={W - PAD.right} y={H - 8} textAnchor="end" className={styles.fxAxis}>
            {i18n.date(chart.last.date)}
          </text>
          <path d={chart.path} className={styles.fxLine} />
          <circle cx={end.x} cy={end.y} r={4} className={styles.fxDot} />
        </g>
      </svg>
      <figcaption className={ui.hint}>{t('fx.chart_caption', { currency, amount })}</figcaption>
    </figure>
  )
}

function Conversion({ onBackfill }: { onBackfill?: (date: string) => void }) {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const f = useFormats()
  const policies = usePolicies()
  const codes = useCurrencies()
  const all = [...new Set([BASE, ...codes])].sort()
  const [amount, setAmount] = useState('')
  const [from, setFrom] = useState('EUR')
  const [to, setTo] = useState<string | null>(null)
  const [date, setDate] = useState(() => i18n.today())
  // Výchozí cílová měna je měna skupiny z politiky group_currency, stejně jako bez parametru to v API.
  const target = to ?? String(policies.data?.values.group_currency ?? BASE)
  const convert = useMutation({
    mutationFn: (q: { amount: string; from: string; to: string; date: string }) => api.get<CurrencyConversion>('/v1/currency-conversion', q),
  })
  const fieldErrors = convert.error instanceof ApiError && convert.error.status === 422 ? convert.error.fieldErrors() : {}
  const r = convert.data
  return (
    <section aria-labelledby="fx-convert-title" className={styles.preview}>
      <h3 id="fx-convert-title">{t('fx.convert_title')}</h3>
      <Form
        validationErrors={fieldErrors}
        aria-labelledby="fx-convert-title"
        onSubmit={(e) => {
          e.preventDefault()
          const value = conversionAmount(i18n, amount)
          if (value === null || !isDate(date)) return
          convert.mutate({ amount: value, from, to: target, date })
        }}
      >
        <div className={styles.fxFilters}>
          <TextField name="amount" value={amount} onChange={setAmount} isRequired className={ui.field} validate={(v) => (!v || conversionAmount(i18n, v) !== null ? null : t('fx.amount_invalid'))}>
            <Label>{t('fx.convert_amount')}</Label>
            <Input inputMode="decimal" autoComplete="off" />
            <FieldError className={ui.fieldError} />
          </TextField>
          <CurrencySelect name="from" label={t('fx.convert_from')} value={from} onChange={setFrom} codes={all} />
          <CurrencySelect name="to" label={t('fx.convert_to')} value={target} onChange={setTo} codes={all} />
          <DateField name="date" label={t('fx.date')} value={date} onChange={setDate} />
        </div>
        <div className={ui.actions}>
          <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={convert.isPending}>
            {t('fx.convert_submit')}
          </SubmitButton>
        </div>
      </Form>
      {isMissing(convert.error) ? <MissingRates date={convert.variables!.date} onBackfill={onBackfill} /> : convert.error && !Object.keys(fieldErrors).length ? <ProblemAlert error={convert.error} /> : null}
      <output aria-live="polite" className={styles.fxResult}>
        {r && !convert.error ? (
          <>
            <span className={styles.fxResultValue}>
              {i18n.money(r.amount.amount, r.amount.currency)} = {i18n.money(r.result.amount, r.result.currency)}
            </span>
            <span>
              {t('fx.convert_rate', { from: r.amount.currency, to: r.result.currency, rate: f.cross(r.rate) })}
              {r.amount.currency !== r.result.currency ? ` ${t('fx.convert_list', { date: i18n.date(r.rate_date) })}` : null}
            </span>
            {r.provisional ? (
              <span>
                <span className={styles.fxProvisional}>{t('fx.provisional')}</span> {t('fx.provisional_hint')}
              </span>
            ) : null}
          </>
        ) : null}
      </output>
    </section>
  )
}

type Pending = { body: ExchangeRateFetchCreate; kind: 'today' | 'period' }

function Fetches({ prefill }: { prefill: { from: string; to: string } | null }) {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const queryClient = useQueryClient()
  const { nameOf } = useUsers()
  // Den stažení je den ČNB v pražském čase, ne den v pásmu uživatele (ADR-177).
  const cnbToday = todayIn(CNB_TIME_ZONE)
  const [from, setFrom] = useState(prefill?.from ?? addDays(cnbToday, -30))
  const [to, setTo] = useState(prefill?.to ?? cnbToday)
  const [pending, setPending] = useState<Pending | null>(null)
  const [activeId, setActiveId] = useState<string | null>(null)
  // Klíč idempotence patří jednomu potvrzení. Opakování po 429 ve stejném dialogu pošle stejný klíč a nic nezdvojí.
  const key = useRef(crypto.randomUUID())
  const list = useQuery({
    queryKey: ['fx', 'fetches'],
    queryFn: () => api.get<{ items: ExchangeRateFetch[] }>('/v1/settings/exchange-rates/fetches'),
  })
  const active = useQuery({
    queryKey: ['fx', 'fetch', activeId],
    enabled: !!activeId,
    queryFn: () => api.get<ExchangeRateFetch>(`/v1/settings/exchange-rates/fetches/${activeId}`),
    refetchInterval: (q) => fetchPollInterval(q.state.data, q.state.dataUpdateCount),
  })
  // Po skončení stažení se obnoví kurzy, stav i historie stažení.
  const wasActive = useRef(false)
  const status = active.data?.status
  useEffect(() => {
    if (!status) return
    const running = status === 'queued' || status === 'running'
    if (wasActive.current && !running) void queryClient.invalidateQueries({ queryKey: ['fx'], predicate: (q) => q.queryKey[1] !== 'fetch' })
    wasActive.current = running
  }, [status, queryClient])
  const create = useMutation({
    mutationFn: (body: ExchangeRateFetchCreate) => api.post<ExchangeRateFetch>('/v1/settings/exchange-rates/fetches', body, { idempotencyKey: key.current }),
    onSuccess: (f) => {
      key.current = crypto.randomUUID()
      setPending(null)
      setActiveId(f.id)
      queryClient.setQueryData(['fx', 'fetch', f.id], f)
      void queryClient.invalidateQueries({ queryKey: ['fx', 'fetches'] })
    },
    onError: (e) => {
      // Chyby polí patří k polím formuláře, dialog se zavře. Ostatní chyby zůstanou v dialogu s možností zopakovat.
      if (e instanceof ApiError && e.status === 422) setPending(null)
    },
  })
  const fieldErrors = create.error instanceof ApiError && create.error.status === 422 ? create.error.fieldErrors() : {}
  const rangeError = (): string | null => {
    if (!isDate(from) || !isDate(to)) return null
    if (from > to) return t('fx.validation_order')
    if (to > cnbToday) return t('fx.validation_future')
    if (daysBetween(from, to) > MAX_FETCH_DAYS) return t('fx.validation_ten_years')
    return null
  }
  const ask = (p: Pending) => {
    create.reset()
    setPending(p)
  }
  const run = active.data
  return (
    <section aria-labelledby="fx-fetch-title" className={styles.preview}>
      <h3 id="fx-fetch-title">{t('fx.fetch_title')}</h3>
      <p className={ui.hint}>{t('fx.fetch_intro')}</p>
      <div className={ui.actions}>
        <SubmitButton className={ui.button} isDisabled={isActiveFetch(run)} onPress={() => ask({ kind: 'today', body: { from: cnbToday, to: cnbToday } })}>
          {t('fx.fetch_today')}
        </SubmitButton>
      </div>
      <h4 id="fx-backfill-title">{t('fx.backfill_title')}</h4>
      <Form
        validationErrors={fieldErrors}
        aria-labelledby="fx-backfill-title"
        onSubmit={(e) => {
          e.preventDefault()
          if (isDate(from) && isDate(to) && from >= FIRST_DATE && !rangeError()) ask({ kind: 'period', body: { from, to } })
        }}
      >
        <div className={styles.fxFilters}>
          <DateField name="from" label={t('fx.from')} value={from} onChange={setFrom} autoFocus={!!prefill} validate={(v) => (v && v < FIRST_DATE ? t('fx.validation_first') : null)} />
          <DateField name="to" label={t('fx.to')} value={to} onChange={setTo} max={cnbToday} validate={() => rangeError()} />
        </div>
        <p className={ui.hint}>{t('fx.backfill_hint')}</p>
        <div className={ui.actions}>
          <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={isActiveFetch(run)}>
            {t('fx.backfill_submit')}
          </SubmitButton>
        </div>
      </Form>
      <div aria-live="polite" role="status" className={styles.liveRun}>
        {run ? (
          <div className={styles.notice}>
            <p>
              <strong>{t('fx.fetch_live', { status: run.status })}</strong> {t('fx.period', { from: i18n.date(run.from), to: i18n.date(run.to), same: String(run.from === run.to) })}
            </p>
            {run.status === 'completed' ? <p>{t('fx.fetch_counts', { lists: run.lists_stored, inserted: run.rates_inserted, updated: run.rates_updated, days: run.days_confirmed })}</p> : null}
            {run.status === 'failed' && run.error_code ? (
              <p>
                {t('fx.fetch_error', { code: run.error_code })} {t('fx.fetch_error_hint')}
              </p>
            ) : null}
          </div>
        ) : null}
      </div>
      {active.error ? <ProblemAlert error={active.error} onRetry={() => void active.refetch()} /> : null}
      <h4 id="fx-history-title">{t('fx.history_title')}</h4>
      {list.isPending ? (
        <Skeleton label={t('common.loading')} />
      ) : list.error ? (
        <ProblemAlert error={list.error} onRetry={() => void list.refetch()} />
      ) : !list.data.items.length ? (
        <EmptyState text={t('fx.no_fetches')} />
      ) : (
        <div className={ui.tableContainer}>
          <Table aria-labelledby="fx-history-title" className={ui.table}>
            <TableHeader>
              <Column isRowHeader>{t('fx.history_period')}</Column>
              <Column>{t('common.status')}</Column>
              <Column>{t('fx.history_counts')}</Column>
              <Column>{t('fx.history_requested')}</Column>
              <Column>{t('fx.history_finished')}</Column>
            </TableHeader>
            <TableBody items={list.data.items} dependencies={[i18n.locale, nameOf]}>
              {(f) => (
                <Row id={f.id}>
                  <Cell>{t('fx.period', { from: i18n.date(f.from), to: i18n.date(f.to), same: String(f.from === f.to) })}</Cell>
                  <Cell>
                    {t('fx.fetch_status', { status: f.status })}
                    {f.error_code ? <span className={styles.block}>{t('fx.fetch_error', { code: f.error_code })}</span> : null}
                  </Cell>
                  <Cell>{f.status === 'completed' ? t('fx.fetch_counts', { lists: f.lists_stored, inserted: f.rates_inserted, updated: f.rates_updated, days: f.days_confirmed }) : ''}</Cell>
                  <Cell>
                    {nameOf(f.requested_by) ? <span className={styles.block}>{nameOf(f.requested_by)}</span> : null}
                    {i18n.dateTime(f.created_at)}
                  </Cell>
                  <Cell>{f.finished_at ? i18n.dateTime(f.finished_at) : ''}</Cell>
                </Row>
              )}
            </TableBody>
          </Table>
        </div>
      )}
      <ConfirmDialog
        isOpen={!!pending}
        onOpenChange={(open) => !open && setPending(null)}
        title={pending?.kind === 'today' ? t('fx.confirm_today_title') : t('fx.confirm_period_title')}
        text={pending ? t('fx.confirm_text', { from: i18n.date(pending.body.from), to: i18n.date(pending.body.to) }) : ''}
        action={pending?.kind === 'today' ? t('fx.fetch_today') : t('fx.backfill_submit')}
        pending={create.isPending}
        error={create.error instanceof ApiError && create.error.status === 422 ? null : create.error}
        onConfirm={() => pending && create.mutate(pending.body)}
      />
    </section>
  )
}
