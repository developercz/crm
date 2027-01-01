import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useParams } from 'react-router'
import { useApi, useSession } from '../../api/ApiContext'
import type { Schemas } from '../../api/client'
import { Btn, FormDialog, Loading, PageHeader, ProblemAlert } from '../../components/ui'
import { useI18n } from '../../i18n/I18n'
import { SelectField } from '../templates/fields'

type Run = Schemas['SequenceRun']
type Reason = Schemas['SequencePauseReason']
const REASONS: Reason[] = ['content_error', 'data_error', 'legal', 'business', 'other']

// Detail běhu odběratele v řadě s proběhlými kroky bez obsahu zpráv (ADR-305). Přístup audituje API. Ruční zastavení
// s kódem důvodu jen pro mk:sequences:enroll (ADR-304).
export function SequenceRunPage() {
  const { id } = useParams()
  const api = useApi()
  const session = useSession()
  const i18n = useI18n()
  const { t } = i18n
  const client = useQueryClient()
  const q = useQuery({ queryKey: ['sequence-run', id], queryFn: () => api.get<Run>(`/v1/sequence-runs/${id}`) })
  const [open, setOpen] = useState(false)
  const [reason, setReason] = useState<Reason>('business')
  const [notice, setNotice] = useState<string | null>(null)
  const version = useQuery({ queryKey: ['sequence-version', q.data?.sequence_id, q.data?.version], queryFn: () => api.get<Schemas['SequenceVersion']>(`/v1/sequences/${q.data!.sequence_id}/versions/${q.data!.version}`), enabled: !!q.data && session.can('mk:sequences:read') })
  const stop = useMutation({
    mutationFn: (r: Run) => api.post<Run>(`/v1/sequence-runs/${r.id}/stop`, { reason_code: reason }, { ifMatch: r.version_lock }),
    onSuccess: (r) => {
      client.setQueryData(['sequence-run', r.id], r)
      void client.invalidateQueries({ queryKey: ['subscriber-runs', r.subscriber_id] })
      setOpen(false)
      setNotice(t('web.sequence_run.stopped_notice'))
    },
    onError: () => setOpen(false),
  })
  if (q.isPending) return <Loading />
  if (q.error || !q.data) return <ProblemAlert error={q.error} />
  const r = q.data
  const kindOf = new Map<string, string>()
  const visit = (steps: { id: string; kind: string; then?: unknown; else?: unknown }[]) => {
    for (const s of steps) {
      kindOf.set(s.id, s.kind)
      if (s.kind === 'branch') {
        visit(s.then as never)
        visit(s.else as never)
      }
    }
  }
  if (version.data) visit(version.data.definition.steps as never)
  return (
    <>
      <PageHeader title={t('web.sequence_run.title', { name: r.sequence_name })} />
      <p>
        <Link to={`/subscribers/${r.subscriber_id}`}>{t('web.sequence_run.back')}</Link>
      </p>
      <p role="status" className="status">
        {notice}
      </p>
      <ProblemAlert error={stop.error} />
      <section className="panel" aria-labelledby="run-info">
        <h2 id="run-info">{t('web.sequence_run.info')}</h2>
        <dl className="summary">
          <dt>{t('web.sequences.title')}</dt>
          <dd>{session.can('mk:sequences:read') ? <Link to={`/sequences/${r.sequence_id}`}>{r.sequence_name}</Link> : r.sequence_name}</dd>
          <dt>{t('web.sequences.version')}</dt>
          <dd>{i18n.number(r.version)}</dd>
          <dt>{t('web.sequences.status')}</dt>
          <dd>
            <span className={`badge badge-run-${r.status}`}>{t(`web.sequence_run_status.${r.status}`)}</span>
            {r.exit_reason ? ` ${t(`web.sequence_exit.${r.exit_reason}`)}` : ''}
          </dd>
          <dt>{t('web.sequence_run.trigger')}</dt>
          <dd>{t(`web.sequence_trigger.${r.trigger}`)}</dd>
          <dt>{t('web.sequence_run.entered')}</dt>
          <dd>{i18n.dateTime(r.entered_at)}</dd>
          {r.current_step_id ? (
            <>
              <dt>{t('web.sequence_run.current_step')}</dt>
              <dd>{t('web.sequence_run.current_value', { step: r.current_step_id, state: t(`web.sequence_step_state.${r.step_state ?? 'ready'}`) })}</dd>
            </>
          ) : null}
          {r.due_at ? (
            <>
              <dt>{t('web.sequence_run.due')}</dt>
              <dd>{i18n.dateTime(r.due_at)}</dd>
            </>
          ) : null}
          {r.finished_at ? (
            <>
              <dt>{t('web.sequence_run.finished')}</dt>
              <dd>{i18n.dateTime(r.finished_at)}</dd>
            </>
          ) : null}
        </dl>
        {r.status === 'active' && session.can('mk:sequences:enroll') ? (
          <div className="form-actions">
            <Btn variant="danger" onPress={() => setOpen(true)}>
              {t('web.sequence_run.stop')}
            </Btn>
          </div>
        ) : null}
      </section>
      <section className="panel" aria-labelledby="run-steps">
        <h2 id="run-steps">{t('web.sequence_run.steps')}</h2>
        {!r.steps.length ? (
          <p className="empty">{t('web.sequence_run.no_steps')}</p>
        ) : (
          <div className="table-wrap" role="region" tabIndex={0} aria-label={t('web.sequence_run.steps_table')}>
            <table>
              <thead>
                <tr>
                  <th scope="col">{t('web.sequences.step')}</th>
                  <th scope="col">{t('web.sequence_run.outcome')}</th>
                  <th scope="col">{t('web.sequence_run.at')}</th>
                </tr>
              </thead>
              <tbody>
                {r.steps.map((s, i) => (
                  <tr key={i}>
                    <th scope="row">{t('web.sequence_run.step_value', { step: s.step_id, kind: t(`web.sequence_step.${kindOf.get(s.step_id) ?? s.kind}`) })}</th>
                    <td>
                      {t(`web.sequence_outcome.${s.outcome}`)}
                      {s.detail_code ? ` (${i18n.has(`web.sequence_detail.${s.detail_code}`) ? t(`web.sequence_detail.${s.detail_code}`) : s.detail_code})` : ''}
                    </td>
                    <td>{i18n.dateTime(s.at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <FormDialog title={t('web.sequence_run.stop_title')} isOpen={open} onOpenChange={setOpen}>
        <p>{t('web.sequence_run.stop_text')}</p>
        <SelectField<Reason> label={t('web.sequences.reason')} description={t('web.sequences.reason_hint')} value={reason} options={REASONS.map((x) => ({ value: x, label: t(`web.sequence_reason.${x}`) }))} onChange={setReason} />
        <div className="form-actions">
          <Btn variant="danger" onPress={() => stop.mutate(r)} isDisabled={stop.isPending}>
            {t('web.sequence_run.stop')}
          </Btn>
          <Btn variant="secondary" onPress={() => setOpen(false)}>
            {t('web.common.cancel')}
          </Btn>
        </div>
      </FormDialog>
    </>
  )
}
