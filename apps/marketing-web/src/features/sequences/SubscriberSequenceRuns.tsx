import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from 'react-router'
import { useApi, useSession } from '../../api/ApiContext'
import type { Schemas } from '../../api/client'
import { Btn, Empty, ProblemAlert } from '../../components/ui'
import { useI18n } from '../../i18n/I18n'
import { SelectField } from '../templates/fields'

// Běhy řad na detailu odběratele (ADR-305). Seznam vyžaduje mk:sequences:runs_personal a API přístup audituje. Ruční
// zařazení do aktivní řady jen s mk:sequences:enroll, důvod odmítnutí (souhlas, zámek, opakovaný vstup) hlásí API.
export function SubscriberSequenceRuns({ subscriberId, active }: { subscriberId: string; active: boolean }) {
  const api = useApi()
  const session = useSession()
  const i18n = useI18n()
  const { t } = i18n
  const client = useQueryClient()
  const runs = useQuery({ queryKey: ['subscriber-runs', subscriberId], queryFn: () => api.get<{ items: Schemas['SequenceRunBrief'][] }>(`/v1/subscribers/${subscriberId}/sequence-runs`) })
  const canEnroll = session.can('mk:sequences:enroll') && session.can('mk:sequences:read') && active
  const sequences = useQuery({ queryKey: ['sequences', 'active'], queryFn: () => api.get<{ items: Schemas['SequenceSummary'][] }>('/v1/sequences', { status: 'active' }), enabled: canEnroll })
  const [choice, setChoice] = useState('')
  const [notice, setNotice] = useState<string | null>(null)
  const enroll = useMutation({
    mutationFn: (sequenceId: string) => api.post<Schemas['SequenceRunBrief']>(`/v1/sequences/${sequenceId}/enrollments`, { subscriber_id: subscriberId }),
    onSuccess: (r) => {
      void client.invalidateQueries({ queryKey: ['subscriber-runs', subscriberId] })
      setNotice(t('web.subscriber_runs.enrolled', { name: r.sequence_name }))
    },
  })
  return (
    <section className="panel" aria-labelledby="subscriber-runs">
      <h2 id="subscriber-runs">{t('web.subscriber_runs.title')}</h2>
      <p role="status" className="status">
        {notice}
      </p>
      <ProblemAlert error={runs.error} />
      {runs.data && !runs.data.items.length ? <Empty text={t('web.subscriber_runs.empty')} /> : null}
      {runs.data?.items.length ? (
        <div className="table-wrap" role="region" tabIndex={0} aria-label={t('web.subscriber_runs.table')}>
          <table>
            <thead>
              <tr>
                <th scope="col">{t('web.sequences.title')}</th>
                <th scope="col">{t('web.sequences.status')}</th>
                <th scope="col">{t('web.sequence_run.entered')}</th>
              </tr>
            </thead>
            <tbody>
              {runs.data.items.map((r) => (
                <tr key={r.id}>
                  <td>
                    <Link to={`/sequence-runs/${r.id}`}>{t('web.subscriber_runs.run_link', { name: r.sequence_name, version: r.version })}</Link>
                  </td>
                  <td>
                    {t(`web.sequence_run_status.${r.status}`)}
                    {r.exit_reason ? ` ${t(`web.sequence_exit.${r.exit_reason}`)}` : ''}
                  </td>
                  <td>{i18n.dateTime(r.entered_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {canEnroll ? (
        <div className="seq-add">
          <SelectField<string> label={t('web.subscriber_runs.enroll_into')} value={choice} options={[{ value: '', label: t('web.subscriber_runs.choose_sequence') }, ...(sequences.data?.items ?? []).map((s) => ({ value: s.id, label: s.name }))]} onChange={setChoice} />
          <Btn variant="secondary" isDisabled={!choice || enroll.isPending} onPress={() => enroll.mutate(choice)}>
            {t('web.subscriber_runs.enroll')}
          </Btn>
          <ProblemAlert error={enroll.error} />
        </div>
      ) : null}
    </section>
  )
}
