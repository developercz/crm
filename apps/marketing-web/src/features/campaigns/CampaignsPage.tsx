import { useQuery } from '@tanstack/react-query'
import { Link, useNavigate } from 'react-router'
import { useApi, useSession } from '../../api/ApiContext'
import type { Schemas } from '../../api/client'
import { Btn, Empty, Loading, PageHeader, ProblemAlert } from '../../components/ui'
import { useI18n } from '../../i18n/I18n'

// Seznam kampaní s počty bez osobních údajů (ADR-287).
export function CampaignsPage() {
  const api = useApi()
  const session = useSession()
  const i18n = useI18n()
  const { t } = i18n
  const navigate = useNavigate()
  const q = useQuery({ queryKey: ['campaigns'], queryFn: () => api.get<{ items: Schemas['Campaign'][] }>('/v1/campaigns') })
  return (
    <>
      <PageHeader title={t('web.campaigns.title')} actions={session.can('mk:campaigns:write') ? <Btn onPress={() => void navigate('/campaigns/new')}>{t('web.campaigns.new')}</Btn> : null} />
      <ProblemAlert error={q.error} />
      {q.isPending ? (
        <Loading />
      ) : !q.data?.items.length ? (
        <Empty text={t('web.campaigns.empty')} />
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">{t('web.campaigns.name')}</th>
                <th scope="col">{t('web.campaigns.status')}</th>
                <th scope="col">{t('web.campaigns.scheduled')}</th>
                <th scope="col">{t('web.campaigns.recipients')}</th>
                <th scope="col">{t('web.campaigns.sent')}</th>
              </tr>
            </thead>
            <tbody>
              {q.data.items.map((c) => (
                <tr key={c.id}>
                  <td>
                    <Link to={`/campaigns/${c.id}`}>{c.name}</Link>
                  </td>
                  <td>
                    <span className={`badge badge-campaign-${c.status}`}>{t(`web.campaign_status.${c.status}`)}</span>
                  </td>
                  <td>{c.scheduled_at ? i18n.dateTime(c.scheduled_at) : t('web.common.none')}</td>
                  <td>{i18n.number(c.stats.recipients)}</td>
                  <td>{i18n.number(c.stats.sent)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  )
}
