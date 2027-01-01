import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { FieldError, Label, Radio, RadioGroup } from 'react-aria-components'
import { useApi, useSession } from '../../api/ApiContext'
import { ApiError, type Schemas } from '../../api/client'
import { Btn, Field, FormDialog, Loading, PageHeader, ProblemAlert } from '../../components/ui'
import { useI18n } from '../../i18n/I18n'
import { bulkAction, bulkView, isStale, NOTE_PROBLEM_KEYS, noteProblem, rateLevel, reasonBody, reasonsFor, thresholdsOf, transactionalView, usageFraction, type DeliveryStatus, type StreamView, type Thresholds } from './deliveryModel'

// Stav doručení (ADR-279, ADR-291): proudy transactional a bulk, nahřívání, reputace a odesílací domény jen v počtech, bez
// adres a obsahu zpráv. Zastavit a obnovit hromadné odesílání smí jen držitel citlivého mk:delivery:manage (ADR-278).
// Prahy a minimální vzorek jsou politiky, čtou se s mk:settings:read. Stav se obnovuje každou minutu, protože reputace se
// vyhodnocuje nejvýš jednou za minutu. Potvrzovací dialog sbírá povinný kód důvodu a volitelnou poznámku bez osobních
// údajů, obojí jde do auditu (ADR-298).
const REFRESH_MS = 60_000

export function DeliveryStatusPage() {
  const api = useApi()
  const session = useSession()
  const i18n = useI18n()
  const { t } = i18n
  const client = useQueryClient()
  const q = useQuery({ queryKey: ['delivery-status'], queryFn: () => api.get<DeliveryStatus>('/v1/delivery/status'), refetchInterval: REFRESH_MS })
  const canPolicies = session.can('mk:settings:read')
  const policies = useQuery({ queryKey: ['policies'], queryFn: () => api.get<Schemas['Policies']>('/v1/settings/policies'), enabled: canPolicies })
  const [dialog, setDialog] = useState<'pause' | 'resume' | null>(null)
  const [reasonCode, setReasonCode] = useState('')
  const [note, setNote] = useState('')
  const [formErrors, setFormErrors] = useState<{ reason_code?: string; note?: string }>({})
  const [notice, setNotice] = useState<string | null>(null)
  const [stale, setStale] = useState(false)
  const act = useMutation({
    mutationFn: ({ action, version, body }: { action: 'pause' | 'resume'; version: number; body: ReturnType<typeof reasonBody> }) => api.post<DeliveryStatus>(`/v1/delivery/bulk-sending/${action}`, body, { ifMatch: version }),
    onMutate: () => {
      setNotice(null)
      setStale(false)
    },
    onSuccess: (data, v) => {
      client.setQueryData(['delivery-status'], data)
      setDialog(null)
      setNotice(t(v.action === 'pause' ? 'web.delivery.paused_notice' : 'web.delivery.resumed_notice'))
    },
    onError: (e) => {
      if (e instanceof ApiError && isStale(e.status)) {
        // Jiný uživatel nebo vyhodnocení reputace mezitím stav změnilo. Akce se neopakuje, uživatel rozhodne nad novým stavem.
        setDialog(null)
        setStale(true)
        void client.invalidateQueries({ queryKey: ['delivery-status'] })
      }
    },
  })

  const refresh = () => {
    setStale(false)
    void q.refetch()
  }
  const header = (
    <PageHeader
      title={t('web.delivery.title')}
      actions={
        <Btn variant="secondary" onPress={refresh} isDisabled={q.isFetching}>
          {t('web.delivery.refresh')}
        </Btn>
      }
    />
  )
  if (q.isPending) return (
    <>
      {header}
      <Loading />
    </>
  )
  if (q.error || !q.data) return (
    <>
      {header}
      <ProblemAlert error={q.error} />
    </>
  )
  const s = q.data
  const th = thresholdsOf(policies.data)
  const canManage = session.can('mk:delivery:manage')
  const action = bulkAction(s.bulk.state)
  const apiErrors = act.error instanceof ApiError ? Object.fromEntries((act.error.problem.errors ?? []).map((e) => [e.field, e.message])) : {}
  const dialogError = act.error instanceof ApiError && (isStale(act.error.status) || act.error.problem.errors?.length) ? null : act.error
  const openDialog = (a: 'pause' | 'resume') => {
    act.reset()
    setReasonCode('')
    setNote('')
    setFormErrors({})
    setDialog(a)
  }
  // Stejná pravidla jako API. Chyba se ukáže u pole a akce se neodešle.
  const confirm = () => {
    if (!dialog) return
    const errors: { reason_code?: string; note?: string } = {}
    if (!reasonCode) errors.reason_code = t('web.delivery.reason_required')
    const problem = noteProblem(reasonCode, note)
    if (problem) errors.note = t(NOTE_PROBLEM_KEYS[problem])
    setFormErrors(errors)
    if (errors.reason_code || errors.note) return
    act.mutate({ action: dialog, version: s.version, body: reasonBody(reasonCode, note) })
  }
  const reasonError = formErrors.reason_code ?? apiErrors.reason_code
  const noteError = formErrors.note ?? apiErrors.note

  return (
    <>
      {header}
      <p className="lead">{t('web.delivery.intro')}</p>
      <p role="status" className="status">
        {notice}
      </p>
      {stale ? (
        <div className="alert" role="alert">
          {t('web.delivery.stale')}
        </div>
      ) : null}
      {s.sending_gate === 'blocked_restore' ? <p className="callout callout-danger">{t('web.delivery.blocked_text')}</p> : null}
      <dl className="facts">
        <dt>{t('web.delivery.provider')}</dt>
        <dd>{t(`web.delivery_provider.${s.provider}`)}</dd>
      </dl>

      <section className="panel" aria-labelledby="delivery-transactional">
        <h2 id="delivery-transactional">{t('web.delivery.transactional_title')}</h2>
        <StreamBadge view={transactionalView(s)} />
        <p className="hint">{t('web.delivery.transactional_hint')}</p>
        <Counts queued={s.transactional.queued} uncertain={s.transactional.uncertain} sent={s.transactional.sent_today} />
      </section>

      <section className="panel" aria-labelledby="delivery-bulk">
        <h2 id="delivery-bulk">{t('web.delivery.bulk_title')}</h2>
        <p className="stream-state">
          <StreamBadge view={bulkView(s)} />
          {s.sending_gate === 'blocked_restore' ? <span className="hint">{t('web.delivery.bulk_state_after_block', { state: t(`web.delivery_state.${s.bulk.state}`) })}</span> : null}
        </p>
        {s.bulk.reason ? <p>{t('web.delivery.reason', { reason: t(`web.delivery_reason.${s.bulk.reason}`) })}</p> : null}
        <dl className="facts">
          <dt>{t('web.delivery.warmup_day')}</dt>
          <dd>{s.bulk.started_on ? t('web.delivery.warmup_day_since', { day: i18n.number(s.bulk.warmup_day + 1), date: i18n.date(s.bulk.started_on) }) : t('web.delivery.warmup_not_started')}</dd>
          <dt>{t('web.delivery.daily_limit')}</dt>
          <dd>{s.bulk.daily_limit === null ? t('web.delivery.no_limit') : i18n.number(s.bulk.daily_limit)}</dd>
          <dt>{t('web.delivery.usage')}</dt>
          <dd>{usage(i18n, s.bulk.sent_today, s.bulk.daily_limit)}</dd>
        </dl>
        {s.bulk.state === 'slowed' && th ? <p className="hint">{t('web.delivery.slowed_hint', { percent: i18n.percent(th.slowdownPercent / 100) })}</p> : null}
        <Counts queued={s.bulk.queued} uncertain={s.bulk.uncertain} sent={s.bulk.sent_today} />
        {canManage ? (
          <div className="actions">
            {/* Jedno tlačítko pro obě akce, aby se fokus po zavření dialogu vrátil na existující prvek. */}
            <Btn variant={action === 'pause' ? 'danger' : 'primary'} onPress={() => openDialog(action)}>
              {t(action === 'pause' ? 'web.delivery.pause' : 'web.delivery.resume')}
            </Btn>
          </div>
        ) : null}
      </section>

      <Reputation status={s} thresholds={th} canPolicies={canPolicies} />

      <section className="panel" aria-labelledby="delivery-domains">
        <h2 id="delivery-domains">{t('web.delivery.domains_title')}</h2>
        {s.sender_domains.length === 0 ? (
          <p className="empty">{t('web.delivery.domains_empty')}</p>
        ) : (
          // Široká tabulka se na úzké obrazovce posouvá uvnitř oblasti, kterou jde posunout i z klávesnice (WCAG 1.4.10, 2.1.1).
          <div className="table-wrap" role="region" tabIndex={0} aria-labelledby="delivery-domains-caption">
            <table>
              <caption id="delivery-domains-caption" className="sr-only">
                {t('web.delivery.domains_caption')}
              </caption>
              <thead>
                <tr>
                  <th scope="col">{t('web.delivery.domain_stream')}</th>
                  <th scope="col">{t('web.delivery.domain')}</th>
                  <th scope="col">{t('web.delivery.domain_verified')}</th>
                  <th scope="col">{t('web.delivery.domain_dkim')}</th>
                  <th scope="col">{t('web.delivery.domain_mail_from')}</th>
                  <th scope="col">{t('web.delivery.domain_checked')}</th>
                </tr>
              </thead>
              <tbody>
                {s.sender_domains.map((d) => (
                  <tr key={d.stream}>
                    <td>{t(`web.delivery_stream.${d.stream}`)}</td>
                    <td className="break">{d.domain}</td>
                    <td>{t(d.verified ? 'web.common.yes' : 'web.common.no')}</td>
                    <td>{t(`web.domain_check.${d.dkim}`)}</td>
                    <td>{t(`web.domain_check.${d.mail_from}`)}</td>
                    <td>
                      {i18n.dateTime(d.checked_at)}
                      {d.error_code ? (
                        <>
                          {' '}
                          {t('web.delivery.domain_error', { code: d.error_code })}
                        </>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <FormDialog title={t(dialog === 'resume' ? 'web.delivery.resume_title' : 'web.delivery.pause_title')} isOpen={dialog !== null} onOpenChange={(o) => {
          if (!o) setDialog(null)
        }}>
        {dialog === 'resume' ? (
          <>
            {s.bulk.reason ? <p>{t('web.delivery.reason', { reason: t(`web.delivery_reason.${s.bulk.reason}`) })}</p> : null}
            <p>{t('web.delivery.resume_text')}</p>
            <p>{th ? t('web.delivery.resume_slowed', { percent: i18n.percent(th.slowdownPercent / 100) }) : t('web.delivery.resume_slowed_plain')}</p>
          </>
        ) : (
          <p>{t('web.delivery.pause_text')}</p>
        )}
        <form
          noValidate
          onSubmit={(e) => {
            e.preventDefault()
            confirm()
          }}
        >
          {dialog ? (
            <RadioGroup className="radio-group" value={reasonCode} onChange={setReasonCode} isRequired isInvalid={!!reasonError} validationBehavior="aria">
              <Label>{t('web.delivery.reason_label')}</Label>
              {reasonsFor(dialog).map((code) => (
                <Radio key={code} value={code}>
                  {t(`web.${dialog}_reason.${code}`)}
                </Radio>
              ))}
              <FieldError className="field-error">{reasonError}</FieldError>
            </RadioGroup>
          ) : null}
          <Field label={t(reasonCode === 'other' ? 'web.delivery.note_label_required' : 'web.delivery.note_label')} name="note" value={note} onChange={setNote} multiline isRequired={reasonCode === 'other'} description={t('web.delivery.note_hint')} {...(noteError ? { error: noteError } : {})} />
          <p className="hint">{t('web.delivery.audit_hint')}</p>
          <ProblemAlert error={dialogError} />
          <div className="actions">
            <Btn type="submit" variant={dialog === 'resume' ? 'primary' : 'danger'} isDisabled={act.isPending}>
              {t(dialog === 'resume' ? 'web.delivery.resume_confirm' : 'web.delivery.pause_confirm')}
            </Btn>
            <Btn variant="secondary" onPress={() => setDialog(null)}>
              {t('web.common.cancel')}
            </Btn>
          </div>
        </form>
      </FormDialog>
    </>
  )
}

function usage(i18n: ReturnType<typeof useI18n>, sent: number, limit: number | null): string {
  const f = usageFraction(sent, limit)
  if (f === null || limit === null) return i18n.t('web.delivery.usage_unlimited', { sent: i18n.number(sent) })
  return i18n.t('web.delivery.usage_value', { sent: i18n.number(sent), limit: i18n.number(limit), percent: i18n.percent(f) })
}

function StreamBadge({ view }: { view: StreamView }) {
  const { t } = useI18n()
  return <span className={`badge badge-stream-${view}`}>{t(`web.delivery_state.${view}`)}</span>
}

function Counts({ queued, uncertain, sent }: { queued: number; uncertain: number; sent: number }) {
  const i18n = useI18n()
  const { t } = i18n
  return (
    <dl className="stats">
      <div>
        <dt>{t('web.delivery.queued')}</dt>
        <dd>{i18n.number(queued)}</dd>
      </div>
      <div>
        <dt>{t('web.delivery.uncertain')}</dt>
        <dd>{i18n.number(uncertain)}</dd>
      </div>
      <div>
        <dt>{t('web.delivery.sent_today')}</dt>
        <dd>{i18n.number(sent)}</dd>
      </div>
    </dl>
  )
}

function Reputation({ status, thresholds, canPolicies }: { status: DeliveryStatus; thresholds: Thresholds | null; canPolicies: boolean }) {
  const i18n = useI18n()
  const { t } = i18n
  const r = status.bulk.reputation
  const pct = (v: number) => i18n.percent(v / 100, 2)
  const row = (key: 'bounce' | 'complaint', rate: number | null, slow?: number, pause?: number) => {
    const level = thresholds && slow !== undefined && pause !== undefined ? rateLevel(rate, r.sample, slow, pause, thresholds.minSample) : null
    return (
      <tr key={key}>
        <th scope="row">{t(`web.delivery.rate_${key}`)}</th>
        <td>{rate === null ? t('web.delivery.not_evaluated') : pct(rate)}</td>
        {thresholds ? (
          <>
            <td>{pct(slow!)}</td>
            <td>{pct(pause!)}</td>
            <td>
              <span className={`badge badge-level-${level}`}>{t(`web.rate_level.${level}`)}</span>
            </td>
          </>
        ) : null}
      </tr>
    )
  }
  return (
    <section className="panel" aria-labelledby="delivery-reputation">
      <h2 id="delivery-reputation">{t('web.delivery.reputation_title')}</h2>
      <dl className="facts">
        <dt>{t('web.delivery.window')}</dt>
        <dd>{t('web.delivery.window_value', { hours: i18n.number(r.window_hours) })}</dd>
        <dt>{t('web.delivery.sample')}</dt>
        <dd>{thresholds ? t('web.delivery.sample_with_min', { sample: i18n.number(r.sample), min: i18n.number(thresholds.minSample) }) : i18n.number(r.sample)}</dd>
        <dt>{t('web.delivery.evaluated_at')}</dt>
        <dd>{r.evaluated_at ? i18n.dateTime(r.evaluated_at) : t('web.delivery.not_evaluated')}</dd>
      </dl>
      {thresholds && r.sample < thresholds.minSample ? <p className="hint">{t('web.delivery.small_sample_hint')}</p> : null}
      <div className="table-wrap" role="region" tabIndex={0} aria-labelledby="delivery-rates-caption">
        <table>
          <caption id="delivery-rates-caption" className="sr-only">
            {t('web.delivery.rates_caption')}
          </caption>
          <thead>
            <tr>
              <th scope="col">{t('web.delivery.rate')}</th>
              <th scope="col">{t('web.delivery.rate_value')}</th>
              {thresholds ? (
                <>
                  <th scope="col">{t('web.delivery.threshold_slow')}</th>
                  <th scope="col">{t('web.delivery.threshold_pause')}</th>
                  <th scope="col">{t('web.delivery.rate_level')}</th>
                </>
              ) : null}
            </tr>
          </thead>
          <tbody>
            {row('bounce', r.bounce_rate, thresholds?.bounceSlow, thresholds?.bouncePause)}
            {row('complaint', r.complaint_rate, thresholds?.complaintSlow, thresholds?.complaintPause)}
          </tbody>
        </table>
      </div>
      {!canPolicies ? <p className="hint">{t('web.delivery.thresholds_hidden')}</p> : null}
    </section>
  )
}
