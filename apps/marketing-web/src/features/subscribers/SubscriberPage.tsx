import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useParams } from 'react-router'
import { Label, Radio, RadioGroup } from 'react-aria-components'
import { useApi, useSession } from '../../api/ApiContext'
import { ApiError, type Schemas } from '../../api/client'
import { Btn, Field, FormDialog, Loading, PageHeader, ProblemAlert, StateBadge } from '../../components/ui'
import { useI18n } from '../../i18n/I18n'
import { SubscriberSequenceRuns } from '../sequences/SubscriberSequenceRuns'
import { SubscriberScore } from '../scoring/SubscriberScore'

const REASONS: Schemas['ErasureReasonCode'][] = ['subject_request', 'objection', 'unlawful_processing', 'retention_expired']

// Detail odběratele se stavem souhlasů a neměnnými důkazy (ADR-227). Odvolání za odběratele s důvodem jde do auditu
// bez důvodu. Kmenové údaje kontaktu vlastní CRM, tady se nemění (ADR-224). Atributy z CRM podle mapování jsou jen
// ke čtení (ADR-266). Výmaz odběratele bez vazby na CRM se žádá tady, propojeného jen v CRM (ADR-225 bod 1, ADR-269).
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
  const [erasing, setErasing] = useState(false)
  const [erasureReason, setErasureReason] = useState<string>('subject_request')
  const requestErasure = useMutation({
    mutationFn: () => api.post<Schemas['ErasureRequest']>('/v1/privacy/erasure-requests', { subscriber_id: id, reason_code: erasureReason }),
    onSuccess: () => {
      setErasing(false)
      void client.invalidateQueries({ queryKey: ['subscriber', id] })
      void client.invalidateQueries({ queryKey: ['erasure-requests'] })
    },
  })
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
      <h2>{t('web.subscriber.attributes')}</h2>
      {s.attributes.length ? (
        <dl className="facts">
          {s.attributes.map((a) => (
            <div key={a.key} className="fact">
              <dt>
                <code>{a.key}</code>
              </dt>
              <dd>
                {attributeText(i18n, a)} <span className="muted">{t('web.subscriber.attribute_meta', { source: t(`web.crm_entity.${a.source_entity}`), at: i18n.dateTime(a.updated_at) })}</span>
              </dd>
            </div>
          ))}
        </dl>
      ) : (
        <p className="empty">{t('web.subscriber.attributes_empty')}</p>
      )}
      {s.status === 'active' ? <ErasureSection subscriber={s} onRequest={() => setErasing(true)} /> : null}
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
      {session.can('mk:scoring:read_personal') && s.status === 'active' ? <SubscriberScore subscriberId={s.id} /> : null}
      {session.can('mk:sequences:runs_personal') ? <SubscriberSequenceRuns subscriberId={s.id} active={s.status === 'active' && !s.locked} /> : null}
      <FormDialog title={t('web.erasure.request_title')} isOpen={erasing} onOpenChange={(o) => !o && setErasing(false)}>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            requestErasure.mutate()
          }}
        >
          <p>{t('web.erasure.request_text')}</p>
          <RadioGroup className="radio-group" value={erasureReason} onChange={setErasureReason} isRequired>
            <Label>{t('web.erasure.reason')}</Label>
            {REASONS.map((r) => (
              <Radio key={r} value={r}>
                {t(`web.erasure_reason.${r}`)}
              </Radio>
            ))}
          </RadioGroup>
          <ProblemAlert error={requestErasure.error} />
          <div className="actions">
            <Btn type="submit" variant="danger" isDisabled={requestErasure.isPending}>
              {t('web.erasure.request_confirm')}
            </Btn>
            <Btn variant="secondary" onPress={() => setErasing(false)}>
              {t('web.common.cancel')}
            </Btn>
          </div>
        </form>
      </FormDialog>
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

function attributeText(i18n: ReturnType<typeof useI18n>, a: Schemas['SubscriberAttribute']): string {
  const v = a.value
  if (Array.isArray(v)) return i18n.list(v)
  if (typeof v === 'boolean') return i18n.t(v ? 'web.common.yes' : 'web.common.no')
  if (typeof v === 'number') return i18n.number(v)
  if (a.type === 'date') return i18n.date(v)
  if (a.type === 'datetime') return i18n.dateTime(v)
  return v
}

// Výmaz: propojený odběratel jen odkazem do CRM, rozpracovaná žádost odkazem na žádosti, jinak tlačítko žádosti.
function ErasureSection({ subscriber: s, onRequest }: { subscriber: Schemas['SubscriberDetail']; onRequest(): void }) {
  const session = useSession()
  const { t } = useI18n()
  const crmPath = s.crm_contact_id ? `contacts/${s.crm_contact_id}` : s.crm_lead_id ? `leads/${s.crm_lead_id}` : null
  return (
    <section aria-labelledby="erasure-title" className="panel">
      <h2 id="erasure-title">{t('web.erasure.section_title')}</h2>
      {crmPath ? (
        <p>
          {t('web.erasure.in_crm')}{' '}
          {session.crmWebUrl ? (
            <a href={`${session.crmWebUrl.replace(/\/$/, '')}/${crmPath}`} target="_blank" rel="noreferrer">
              {t('web.erasure.open_in_crm')}
            </a>
          ) : null}
        </p>
      ) : s.erasure_request_id ? (
        <p>
          {t('web.erasure.pending_request')} <Link to="/erasure-requests">{t('web.erasure.show_requests')}</Link>
        </p>
      ) : s.locked ? (
        <p>{t('web.erasure.locked_by_crm')}</p>
      ) : session.can('mk:privacy:request') ? (
        <Btn variant="danger" onPress={onRequest}>
          {t('web.erasure.request')}
        </Btn>
      ) : (
        <p className="hint">{t('web.erasure.no_permission')}</p>
      )}
    </section>
  )
}
