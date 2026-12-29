import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useParams } from 'react-router'
import { useApi, useSession } from '../../api/ApiContext'
import { ApiError, type Schemas } from '../../api/client'
import { Btn, Field, FormDialog, Loading, PageHeader, ProblemAlert, StateBadge } from '../../components/ui'
import { useI18n } from '../../i18n/I18n'

// Detail odběratele se stavem souhlasů a neměnnými důkazy (ADR-227). Odvolání za odběratele s důvodem jde do auditu
// bez důvodu. Kmenové údaje kontaktu vlastní CRM, tady se nemění (ADR-224).
export function SubscriberPage() {
  const { id } = useParams()
  const api = useApi()
  const session = useSession()
  const i18n = useI18n()
  const { t } = i18n
  const client = useQueryClient()
  const q = useQuery({ queryKey: ['subscriber', id], queryFn: () => api.get<Schemas['SubscriberDetail']>(`/v1/subscribers/${id}`) })
  const [withdrawing, setWithdrawing] = useState<string | null>(null)
  const [reason, setReason] = useState('')
  const withdraw = useMutation({
    mutationFn: (key: string) => api.post<Schemas['SubscriberDetail']>(`/v1/subscribers/${id}/consents/${key}/withdraw`, { reason }),
    onSuccess: (data) => {
      client.setQueryData(['subscriber', id], data)
      setWithdrawing(null)
      setReason('')
    },
  })
  if (q.isPending) return <Loading />
  if (q.error || !q.data) return <ProblemAlert error={q.error} />
  const s = q.data
  return (
    <>
      <PageHeader title={s.email ?? t('web.subscribers.erased_email')} />
      <p>
        <Link to="/subscribers">{t('web.subscriber.back')}</Link>
      </p>
      <dl className="facts">
        <dt>{t('web.subscribers.status')}</dt>
        <dd>{t(`web.subscriber_status.${s.status}`)}</dd>
        <dt>{t('web.subscribers.source')}</dt>
        <dd>{t(`web.source.${s.source}`)}</dd>
        <dt>{t('web.subscriber.created')}</dt>
        <dd>{i18n.dateTime(s.created_at)}</dd>
        <dt>{t('web.subscribers.flags')}</dt>
        <dd>{[s.suppressed ? t('web.subscribers.suppressed') : null, s.locked ? t('web.subscribers.locked') : null].filter(Boolean).join(', ') || t('web.common.none')}</dd>
      </dl>
      {s.crm_contact_id || s.crm_lead_id ? <p className="hint">{t('web.subscriber.crm_owned')}</p> : null}
      <h2>{t('web.subscriber.consents')}</h2>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th scope="col">{t('web.subscriber.purpose')}</th>
              <th scope="col">{t('web.subscriber.state')}</th>
              <th scope="col">{t('web.subscriber.version')}</th>
              <th scope="col">{t('web.subscriber.changed')}</th>
              <th scope="col">
                <span className="sr-only">{t('web.common.actions')}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {s.consents.map((c) => (
              <tr key={c.purpose_id}>
                <td>{c.purpose_key}</td>
                <td>
                  <StateBadge state={c.state} />
                </td>
                <td>{c.purpose_version ?? t('web.common.none')}</td>
                <td>{c.changed_at ? i18n.dateTime(c.changed_at) : t('web.common.none')}</td>
                <td>
                  {session.can('mk:consents:withdraw') && (c.state === 'granted' || c.state === 'pending') ? (
                    <Btn variant="secondary" onPress={() => setWithdrawing(c.purpose_key)} aria-label={t('web.subscriber.withdraw_for', { purpose: c.purpose_key })}>
                      {t('web.subscriber.withdraw')}
                    </Btn>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <h2>{t('web.subscriber.evidence')}</h2>
      <ol className="timeline">
        {s.evidence.map((e) => (
          <li key={e.id}>
            <span className="when">{i18n.dateTime(e.occurred_at)}</span> {t('web.evidence.line', { purpose: e.purpose_key, action: t(`web.action.${e.action}`), channel: t(`web.channel.${e.channel}`), version: e.purpose_version })}
            {e.doi_confirmed_at ? ` ${t('web.evidence.doi', { at: i18n.dateTime(e.doi_confirmed_at) })}` : ''}
          </li>
        ))}
      </ol>
      <FormDialog title={t('web.subscriber.withdraw_title')} isOpen={withdrawing !== null} onOpenChange={(o) => !o && setWithdrawing(null)}>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            if (withdrawing) withdraw.mutate(withdrawing)
          }}
        >
          <Field label={t('web.subscriber.reason')} name="reason" value={reason} onChange={setReason} isRequired multiline description={t('web.subscriber.reason_hint')} {...(withdraw.error instanceof ApiError && withdraw.error.fieldErrors().reason ? { error: withdraw.error.fieldErrors().reason } : {})} />
          <ProblemAlert error={withdraw.error} />
          <div className="actions">
            <Btn type="submit" variant="danger" isDisabled={withdraw.isPending}>
              {t('web.subscriber.withdraw_confirm')}
            </Btn>
            <Btn variant="secondary" onPress={() => setWithdrawing(null)}>
              {t('web.common.cancel')}
            </Btn>
          </div>
        </form>
      </FormDialog>
    </>
  )
}
