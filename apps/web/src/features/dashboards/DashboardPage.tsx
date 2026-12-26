import { useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Form } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { Dashboard, DashboardComponentResult, DashboardComponentView, DashboardFilter } from '../../api/types'
import { localized, useI18n } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { SubmitButton } from '../../components/SubmitButton'
import ui from '../../components/ui.module.css'
import { ReportTable, ResultInfo, ViewSwitch } from '../reports/ReportResultView'
import { ReportVisual } from '../reports/ReportVisual'
import { visibilityLabel } from '../reports/labels'
import { canTransfer, CopyLinkButton, TransferDialog } from '../reports/sharing'
import { CONCURRENCY, canManageDashboard, createLimiter, filterFromParams, filterToParams, ordered } from './model'
import { DashboardFilterFields } from './DashboardFilterFields'
import styles from './Dashboards.module.css'

// Dashboard (/dashboards/:id, ADR-190, ADR-191). Komponenty se vyhodnocují každá zvlášť s oprávněními a rozsahem dat
// přihlášeného, nejvýš dvě naráz, a každá stojí 5 tokenů kvóty. Proto se dashboard znovu spouští jen tlačítkem Obnovit
// a změna filtru platí až tlačítkem Použít. Nedostupný report je stav komponenty, ne chyba stránky.
export function DashboardPage() {
  const { id } = useParams()
  const i18n = useI18n()
  const { t } = i18n
  const api = useApi()
  const navigate = useNavigate()
  const session = useSession()
  const queryClient = useQueryClient()
  const [params, setParams] = useSearchParams()
  const dashboard = useQuery({ queryKey: ['dashboards', 'detail', id], queryFn: () => api.get<Dashboard>(`/v1/dashboards/${id}`) })
  const [refresh, setRefresh] = useState(0)
  const [archiving, setArchiving] = useState(false)
  const [transferring, setTransferring] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const key = useRef(crypto.randomUUID())
  const limit = useMemo(() => createLimiter(CONCURRENCY), [id])
  const archive = useMutation({
    mutationFn: (d: Dashboard) => api.post<Dashboard>(`/v1/dashboards/${d.id}/archive`, {}, { idempotencyKey: key.current, ifMatch: d.version }),
    onSuccess: async () => {
      key.current = crypto.randomUUID()
      await queryClient.invalidateQueries({ queryKey: ['dashboards', 'list'] })
      void navigate('/dashboards')
    },
  })
  const saved = dashboard.data?.filter ?? {}
  const applied = filterFromParams(params, saved)
  const [draft, setDraft] = useState<DashboardFilter | null>(null)
  if (dashboard.error) return <ProblemAlert error={dashboard.error} />
  if (!dashboard.data) return <Skeleton lines={6} label={t('common.loading')} />
  const d = dashboard.data
  const name = localized(d.name, d.name_translations, i18n.locale)
  const manage = canManageDashboard(session, d)
  const filterKey = JSON.stringify(applied)
  return (
    <section aria-labelledby="dashboard-title">
      <div className={ui.toolbar}>
        <div>
          <h1 id="dashboard-title" className={styles.heading}>
            {name}
          </h1>
          <p className={styles.meta}>
            <span className={ui.badge}>{visibilityLabel(t, d)}</span>
            <span>{t('reports.updated_at', { at: i18n.dateTime(d.updated_at) })}</span>
          </p>
          {d.description ? <p className={styles.description}>{d.description}</p> : null}
        </div>
        <div className={ui.rowActions}>
          {d.status === 'active' ? (
            <SubmitButton className={ui.button} onPress={() => setRefresh((n) => n + 1)}>
              {t('dashboards.refresh')}
            </SubmitButton>
          ) : null}
          <CopyLinkButton onCopied={(ok) => setNotice(t(ok ? 'dashboards.link_copied' : 'reports.link_failed'))} />
          {canTransfer(session, d) && d.status === 'active' ? (
            <Button className={ui.button} onPress={() => setTransferring(true)}>
              {t('reports.transfer')}
            </Button>
          ) : null}
          {manage && d.status === 'active' ? (
            <Button className={ui.button} onPress={() => void navigate(`/dashboards/${d.id}/edit`)}>
              {t('dashboards.edit')}
            </Button>
          ) : null}
          {manage && d.status === 'active' ? (
            <Button className={ui.button} onPress={() => setArchiving(true)}>
              {t('dashboards.archive')}
            </Button>
          ) : null}
        </div>
      </div>
      <p className={ui.hint}>{t('dashboards.scope_note', { count: d.components.length })}</p>
      <div role="status" className={ui.hint}>
        {notice}
      </div>
      {d.status === 'archived' ? (
        <p role="status" className={styles.notice}>
          {t('dashboards.archived')}
        </p>
      ) : null}
      <details className={styles.filterBox}>
        <summary>{t('dashboards.filter_title', { active: String(Object.keys(applied).length > 0) })}</summary>
        <Form
          onSubmit={(e) => {
            e.preventDefault()
            setParams(filterToParams(draft ?? applied, params))
            setDraft(null)
          }}
        >
          <DashboardFilterFields key={filterKey} value={draft ?? applied} onChange={setDraft} />
          <div className={ui.rowActions}>
            <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`}>
              {t('dashboards.filter_apply')}
            </SubmitButton>
            <Button
              className={ui.button}
              onPress={() => {
                const next = new URLSearchParams(params)
                for (const k of ['period', 'team', 'owner', 'entity', 'record']) next.delete(k)
                setParams(next)
                setDraft(null)
              }}
            >
              {t('dashboards.filter_reset')}
            </Button>
          </div>
        </Form>
      </details>
      {d.components.length === 0 ? <p className={styles.muted}>{t('dashboards.no_components')}</p> : null}
      <div className={styles.grid}>
        {ordered(d.components).map((c) => (
          <ComponentCard key={c.id} dashboard={d} component={c} filter={applied} filterKey={filterKey} refresh={refresh} limit={limit} active={d.status === 'active'} />
        ))}
      </div>
      {transferring ? (
        <TransferDialog
          kind="dashboard"
          record={d}
          onClose={() => {
            setTransferring(false)
            void dashboard.refetch()
          }}
          onDone={async (updated) => {
            setTransferring(false)
            await queryClient.invalidateQueries({ queryKey: ['dashboards', 'list'] })
            if (updated.visibility === 'private') return void navigate('/dashboards')
            setNotice(t('reports.transfer_done'))
            queryClient.setQueryData(['dashboards', 'detail', updated.id], updated)
          }}
        />
      ) : null}
      <ConfirmDialog
        isOpen={archiving}
        onOpenChange={setArchiving}
        title={t('dashboards.archive_title')}
        text={t('dashboards.archive_text', { visibility: d.visibility })}
        action={t('dashboards.archive')}
        pending={archive.isPending}
        error={archive.error}
        onConfirm={() => archive.mutate(d)}
        onReload={() => {
          archive.reset()
          void dashboard.refetch()
        }}
      />
    </section>
  )
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// Komponenta dashboardu. Odmítnutí kvótou 429 počká podle Retry-After a zkusí to znovu, nejvýš dvakrát, protože spuštění
// nic nemění. Ostatní chyby (čas dotazu, chybějící kurz) se ukážou jen v komponentě.
function ComponentCard({ dashboard, component, filter, filterKey, refresh, limit, active }: { dashboard: Dashboard; component: DashboardComponentView; filter: DashboardFilter; filterKey: string; refresh: number; limit: ReturnType<typeof createLimiter>; active: boolean }) {
  const i18n = useI18n()
  const { t } = i18n
  const api = useApi()
  const heading = `dash-${component.id}`
  const [view, setView] = useState<'chart' | 'table'>('chart')
  const report = component.report
  const run = useQuery({
    queryKey: ['dashboards', 'run', dashboard.id, component.id, dashboard.version, filterKey, refresh],
    enabled: active && report.available,
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    queryFn: () =>
      limit(async () => {
        for (let attempt = 0; ; attempt++) {
          try {
            return (await api.versioned<DashboardComponentResult>('POST', `/v1/dashboards/${dashboard.id}/components/${component.id}/run`, { body: { filter } })).body
          } catch (err) {
            if (!(err instanceof ApiError) || err.status !== 429 || attempt >= 2 || (err.retryAfter ?? 61) > 60) throw err
            await sleep((err.retryAfter ?? 1) * 1000)
          }
        }
      }),
  })
  const title = report.available ? localized(report.name ?? '', report.name_translations, i18n.locale) : t('dashboards.unavailable_title')
  const result = run.data?.status === 'ok' ? run.data.result : null
  const reason = !report.available ? report.reason : run.data?.status === 'unavailable' ? run.data.reason : null
  const charted = report.available && report.display && report.display.type !== 'table'
  return (
    <article className={`${styles.card} ${styles[`w${component.w}`]} ${styles[`h${component.h}`]}`} aria-labelledby={heading}>
      <div className={styles.cardBar}>
        <h2 id={heading} className={styles.cardTitle}>
          {report.available ? <Link to={`/reports/${component.report_id}`}>{title}</Link> : title}
        </h2>
        {charted && result ? <ViewSwitch value={view} onChange={setView} label={t('reports.view_label', { caption: title })} /> : null}
      </div>
      <div aria-live="polite" className={styles.cardBody}>
        {reason ? (
          <p className={styles.muted}>{t('dashboards.unavailable', { reason })}</p>
        ) : run.isFetching ? (
          <Skeleton lines={4} label={t('reports.running')} />
        ) : run.error ? (
          <>
            <ProblemAlert error={run.error} />
            <Button className={ui.button} onPress={() => void run.refetch()}>
              {t('reports.run_again')}
            </Button>
          </>
        ) : result ? (
          <>
            {charted && view === 'chart' ? <ReportVisual result={result} display={report.display} caption={title} /> : result.rows.length === 0 && !result.total ? <p className={styles.muted}>{t('reports.result_empty')}</p> : <ReportTable result={result} caption={title} />}
            {run.data!.ignored_filters.length ? <p className={ui.hint}>{t('dashboards.ignored', { parts: i18n.list(run.data!.ignored_filters.map((p) => t('dashboards.filter_part', { part: p }))) })}</p> : null}
            <ResultInfo result={result} />
          </>
        ) : null}
      </div>
    </article>
  )
}
