import { useQuery } from '@tanstack/react-query'
import { useApi } from '../../api/ApiContext'
import type { Schemas } from '../../api/client'
import { Empty, ProblemAlert } from '../../components/ui'
import { useI18n } from '../../i18n/I18n'

// Skóre, stav předání do CRM a historie bodů na detailu odběratele (ADR-312, ADR-319). Vyžaduje
// mk:scoring:read_personal a API přístup audituje. Historie nese jen body a zdroj, nikdy zprávu ani odkaz.
export function SubscriberScore({ subscriberId }: { subscriberId: string }) {
  const api = useApi()
  const i18n = useI18n()
  const { t } = i18n
  const q = useQuery({ queryKey: ['subscriber-score', subscriberId], queryFn: () => api.get<Schemas['SubscriberScore']>(`/v1/subscribers/${subscriberId}/score`) })
  const s = q.data
  return (
    <section className="panel" aria-labelledby="subscriber-score">
      <h2 id="subscriber-score">{t('web.subscriber_score.title')}</h2>
      <ProblemAlert error={q.error} />
      {s ? (
        <>
          <dl className="facts">
            <dt>{t('web.subscriber_score.score')}</dt>
            <dd>{t('web.subscriber_score.score_value', { score: i18n.number(s.score), threshold: i18n.number(s.mql_threshold) })}</dd>
            <dt>{t('web.subscriber_score.handover')}</dt>
            <dd>
              {t(`web.handover_state.${s.handover.state}`)}
              {s.handover.code ? ` ${t(`web.handover_code.${s.handover.code}`)}` : ''}
            </dd>
            {s.handover.completed_at ? (
              <>
                <dt>{t('web.subscriber_score.handed_over_at')}</dt>
                <dd>{t('web.subscriber_score.handed_over_value', { at: i18n.dateTime(s.handover.completed_at), entity: s.handover.crm_type ? t(`web.crm_entity.${s.handover.crm_type}`) : t('web.common.none') })}</dd>
              </>
            ) : null}
            {s.handover.crm_synced_score !== null ? (
              <>
                <dt>{t('web.subscriber_score.crm_score')}</dt>
                <dd>{i18n.number(s.handover.crm_synced_score)}</dd>
              </>
            ) : null}
            {s.won_at ? (
              <>
                <dt>{t('web.subscriber_score.won_at')}</dt>
                <dd>{i18n.dateTime(s.won_at)}</dd>
              </>
            ) : null}
          </dl>
          {s.history.length ? (
            <div className="table-wrap" role="region" tabIndex={0} aria-label={t('web.subscriber_score.history')}>
              <table>
                <caption>{t('web.subscriber_score.history')}</caption>
                <thead>
                  <tr>
                    <th scope="col">{t('web.subscriber_score.at')}</th>
                    <th scope="col">{t('web.subscriber_score.source')}</th>
                    <th scope="col">{t('web.subscriber_score.points')}</th>
                  </tr>
                </thead>
                <tbody>
                  {s.history.map((h) => (
                    <tr key={h.id}>
                      <td>{i18n.dateTime(h.occurred_at)}</td>
                      <td>{t(`web.score_source.${h.source}`)}</td>
                      <td>{h.capped ? t('web.subscriber_score.points_capped', { points: i18n.number(h.points) }) : i18n.number(h.points)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty text={t('web.subscriber_score.history_empty')} />
          )}
        </>
      ) : null}
    </section>
  )
}
