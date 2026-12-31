import { useQuery } from '@tanstack/react-query'
import { Link, useNavigate } from 'react-router'
import { useApi, useSession } from '../../api/ApiContext'
import type { Schemas } from '../../api/client'
import { Btn, Empty, Loading, PageHeader, ProblemAlert } from '../../components/ui'
import { useI18n } from '../../i18n/I18n'

// Seznam segmentů (ADR-284). Počet odběratelů se počítá jen na vyžádání v editoru kvůli stropu náhledů.
export function SegmentsPage() {
  const api = useApi()
  const session = useSession()
  const i18n = useI18n()
  const { t } = i18n
  const navigate = useNavigate()
  const q = useQuery({ queryKey: ['segments'], queryFn: () => api.get<{ items: Schemas['Segment'][] }>('/v1/segments') })
  return (
    <>
      <PageHeader title={t('web.segments.title')} actions={session.can('mk:segments:write') ? <Btn onPress={() => void navigate('/segments/new')}>{t('web.segments.new')}</Btn> : null} />
      <p className="lead">{t('web.segments.intro')}</p>
      <ProblemAlert error={q.error} />
      {q.isPending ? (
        <Loading />
      ) : !q.data?.items.length ? (
        <Empty text={t('web.segments.empty')} />
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">{t('web.segments.name')}</th>
                <th scope="col">{t('web.segments.description')}</th>
                <th scope="col">{t('web.segments.status')}</th>
                <th scope="col">{t('web.segments.updated')}</th>
              </tr>
            </thead>
            <tbody>
              {q.data.items.map((s) => (
                <tr key={s.id}>
                  <td>
                    <Link to={`/segments/${s.id}`}>{s.name}</Link>
                  </td>
                  <td>{s.description ?? ''}</td>
                  <td>{t(`web.record_status.${s.status}`)}</td>
                  <td>{i18n.dateTime(s.updated_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  )
}
