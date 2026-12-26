import { useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate, useParams } from 'react-router'
import { Button } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import type { Report, ReportResult } from '../../api/types'
import { localized, useI18n } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { SubmitButton } from '../../components/SubmitButton'
import ui from '../../components/ui.module.css'
import { entityLabel, useReportCatalog, visibilityLabel } from './labels'
import { canTransfer, CopyLinkButton, ExportDialog, TransferDialog } from './sharing'
import { ReportResultView } from './ReportResultView'
import { canManage } from './SaveReportDialog'
import styles from './Reports.module.css'

// Uložený report (/reports/:id). Otevření ho spustí s oprávněními a rozsahem dat přihlášeného, ne autora (ADR-185),
// takže dva uživatelé mohou u stejného reportu vidět jiná čísla. Spuštění stojí kvótu (ADR-163), proto se znovu
// spouští jen na tlačítko. Úpravu a archivaci nabídne jen tomu, kdo report smí měnit (ADR-184).
export function ReportPage() {
  const { id } = useParams()
  const i18n = useI18n()
  const { t } = i18n
  const api = useApi()
  const navigate = useNavigate()
  const session = useSession()
  const queryClient = useQueryClient()
  const report = useQuery({ queryKey: ['reports', 'detail', id], queryFn: () => api.get<Report>(`/v1/reports/${id}`) })
  const run = useQuery({
    queryKey: ['reports', 'run', id, report.data?.version],
    enabled: !!report.data && report.data.status === 'active',
    queryFn: async () => (await api.versioned<ReportResult>('POST', `/v1/reports/${id}/run`, { body: {} })).body,
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  })
  const [archiving, setArchiving] = useState(false)
  const [dialog, setDialog] = useState<'export' | 'transfer' | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const catalog = useReportCatalog()
  const key = useRef(crypto.randomUUID())
  const copyKey = useRef(crypto.randomUUID())
  // Kopie jako vlastní soukromý report (ADR-194), otevře se hned po vytvoření.
  const copy = useMutation({
    mutationFn: (r: Report) => api.post<Report>(`/v1/reports/${r.id}/copy`, {}, { idempotencyKey: copyKey.current }),
    onSuccess: async (r) => {
      copyKey.current = crypto.randomUUID()
      queryClient.setQueryData(['reports', 'detail', r.id], r)
      await queryClient.invalidateQueries({ queryKey: ['reports', 'list'] })
      void navigate(`/reports/${r.id}`)
    },
  })
  const archive = useMutation({
    mutationFn: (r: Report) => api.post<Report>(`/v1/reports/${r.id}/archive`, {}, { idempotencyKey: key.current, ifMatch: r.version }),
    onSuccess: async () => {
      key.current = crypto.randomUUID()
      await queryClient.invalidateQueries({ queryKey: ['reports', 'list'] })
      void navigate('/reports')
    },
  })
  if (report.error) return <ProblemAlert error={report.error} />
  if (!report.data) return <Skeleton lines={6} label={t('common.loading')} />
  const r = report.data
  const name = localized(r.name, r.name_translations, i18n.locale)
  const manage = canManage(session, r)
  return (
    <section aria-labelledby="report-title">
      <div className={ui.toolbar}>
        <div>
          <h1 id="report-title" className={styles.heading}>
            {name}
          </h1>
          <p className={styles.meta}>
            <span className={ui.badge}>{entityLabel(t, r.definition.entity)}</span>
            <span className={ui.badge}>{visibilityLabel(t, r)}</span>
            <span>{t('reports.updated_at', { at: i18n.dateTime(r.updated_at) })}</span>
          </p>
          {r.description ? <p className={styles.description}>{r.description}</p> : null}
        </div>
        <div className={ui.rowActions}>
          {r.status === 'active' && session.can('crm:reports:export') ? (
            <Button className={ui.button} onPress={() => setDialog('export')}>
              {t('reports.export')}
            </Button>
          ) : null}
          <CopyLinkButton onCopied={(ok) => setNotice(t(ok ? 'reports.link_copied' : 'reports.link_failed'))} />
          {session.can('crm:reports:write') ? (
            <SubmitButton className={ui.button} isDisabled={copy.isPending} onPress={() => copy.mutate(r)}>
              {t('reports.copy')}
            </SubmitButton>
          ) : null}
          {canTransfer(session, r) && r.status === 'active' ? (
            <Button className={ui.button} onPress={() => setDialog('transfer')}>
              {t('reports.transfer')}
            </Button>
          ) : null}
          {manage && r.status === 'active' ? (
            <Button className={ui.button} onPress={() => void navigate(`/reports/${r.id}/edit`)}>
              {t('reports.edit')}
            </Button>
          ) : null}
          {manage && r.status === 'active' ? (
            <Button className={ui.button} onPress={() => setArchiving(true)}>
              {t('reports.archive')}
            </Button>
          ) : null}
        </div>
      </div>
      <p className={ui.hint}>{t('reports.scope_note')}</p>
      <div role="status" className={ui.hint}>
        {notice}
      </div>
      <ProblemAlert error={copy.error} />
      {r.status === 'archived' ? (
        <p role="status" className={styles.notice}>
          {t('reports.archived')}
        </p>
      ) : null}
      <div aria-live="polite">
        <ProblemAlert error={run.error} listErrors />
        {run.isFetching ? <Skeleton lines={6} label={t('reports.running')} /> : null}
        {run.data && !run.isFetching ? (
          <ReportResultView
            result={run.data}
            caption={name}
            display={r.definition.display}
            actions={
              <SubmitButton className={ui.button} onPress={() => void run.refetch()}>
                {t('reports.run_again')}
              </SubmitButton>
            }
          />
        ) : null}
        {run.error && !run.isFetching ? (
          <SubmitButton className={ui.button} onPress={() => void run.refetch()}>
            {t('reports.run_again')}
          </SubmitButton>
        ) : null}
      </div>
      {dialog === 'export' ? (
        <ExportDialog
          report={r}
          catalog={catalog.data}
          onClose={() => setDialog(null)}
          onDone={(filename) => {
            setDialog(null)
            setNotice(t('reports.export_done', { filename }))
          }}
        />
      ) : null}
      {dialog === 'transfer' ? (
        <TransferDialog
          kind="report"
          record={r}
          onClose={() => {
            setDialog(null)
            void report.refetch()
          }}
          onDone={async (updated) => {
            setDialog(null)
            await queryClient.invalidateQueries({ queryKey: ['reports', 'list'] })
            // Soukromý report po předání vidí jen nový vlastník, proto se vrátí na seznam.
            if (updated.visibility === 'private') return void navigate('/reports')
            setNotice(t('reports.transfer_done'))
            queryClient.setQueryData(['reports', 'detail', updated.id], updated)
          }}
        />
      ) : null}
      <ConfirmDialog
        isOpen={archiving}
        onOpenChange={setArchiving}
        title={t('reports.archive_title')}
        text={t('reports.archive_text', { visibility: r.visibility })}
        action={t('reports.archive')}
        pending={archive.isPending}
        error={archive.error}
        onConfirm={() => archive.mutate(r)}
        onReload={() => {
          archive.reset()
          void report.refetch()
        }}
      />
    </section>
  )
}
