import { useQuery } from '@tanstack/react-query'
import { Link, useNavigate } from 'react-router'
import { useApi, useSession } from '../../api/ApiContext'
import type { Schemas } from '../../api/client'
import { Btn, Empty, Loading, PageHeader, ProblemAlert } from '../../components/ui'
import { useI18n } from '../../i18n/I18n'

// Seznam automatických řad se stavem a počty běhů bez údajů odběratelů (ADR-305, ADR-307).
export function SequencesPage() {
  const api = useApi()
  const session = useSession()
  const i18n = useI18n()
  const { t } = i18n
  const navigate = useNavigate()
  const q = useQuery({ queryKey: ['sequences'], queryFn: () => api.get<{ items: Schemas['SequenceSummary'][] }>('/v1/sequences') })
  return (
    <>
      <PageHeader title={t('web.sequences.title')} actions={session.can('mk:sequences:write') ? <Btn onPress={() => void navigate('/sequences/new')}>{t('web.sequences.new')}</Btn> : null} />
      <p className="hint">{t('web.sequences.intro')}</p>
      <ProblemAlert error={q.error} />
      {q.isPending ? (
        <Loading />
      ) : !q.data?.items.length ? (
        <Empty text={t('web.sequences.empty')} />
      ) : (
        <div className="table-wrap" role="region" tabIndex={0} aria-label={t('web.sequences.title')}>
          <table>
            <thead>
              <tr>
                <th scope="col">{t('web.sequences.name')}</th>
                <th scope="col">{t('web.sequences.status')}</th>
                <th scope="col">{t('web.sequences.published_version')}</th>
                <th scope="col">{t('web.sequences.runs_active')}</th>
                <th scope="col">{t('web.sequences.runs_finished')}</th>
              </tr>
            </thead>
            <tbody>
              {q.data.items.map((s) => (
                <tr key={s.id}>
                  <td>
                    <Link to={`/sequences/${s.id}`}>{s.name}</Link>
                  </td>
                  <td>
                    <span className={`badge badge-sequence-${s.status}`}>{t(`web.sequence_status.${s.status}`)}</span>
                  </td>
                  <td>{s.published_version ? i18n.number(s.published_version) : t('web.common.none')}</td>
                  <td>{i18n.number(s.runs.active)}</td>
                  <td>{i18n.number(s.runs.completed + s.runs.stopped)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  )
}
