import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useLocation, useParams } from 'react-router'
import { Label, Radio, RadioGroup } from 'react-aria-components'
import { useApi, useSession } from '../../api/ApiContext'
import { ApiError, type Schemas } from '../../api/client'
import { Btn, Field, FormDialog, Loading, PageHeader, ProblemAlert } from '../../components/ui'
import { useI18n } from '../../i18n/I18n'
import { purposeLabel } from './CampaignWizardPage'

type Campaign = Schemas['Campaign']

// Přehled kampaně (ADR-287, ADR-297): stav, připnutá verze šablony, segment, účel a čas v pásmu tenanta a počty příjemců
// bez osobních údajů včetně otevření a kliků od příjemců se souhlasem s měřením. Akce podle stavu a oprávnění: naplánovat, vrátit do konceptu, zrušit.
export function CampaignPage() {
  const { id } = useParams()
  const location = useLocation()
  const api = useApi()
  const session = useSession()
  const i18n = useI18n()
  const { t } = i18n
  const client = useQueryClient()
  const q = useQuery({ queryKey: ['campaign', id], queryFn: () => api.get<Campaign>(`/v1/campaigns/${id}`) })
  const segment = useQuery({ queryKey: ['segment', q.data?.segment_id], queryFn: () => api.get<Schemas['Segment']>(`/v1/segments/${q.data!.segment_id}`), enabled: !!q.data && session.can('mk:segments:read') })
  const template = useQuery({ queryKey: ['template-summary', q.data?.template_id], queryFn: () => api.get<Schemas['Template']>(`/v1/templates/${q.data!.template_id}`), enabled: !!q.data && session.can('mk:templates:read') })
  const purposes = useQuery({ queryKey: ['purposes'], queryFn: () => api.get<{ items: Schemas['Purpose'][] }>('/v1/consent-purposes'), enabled: session.can('mk:purposes:read') })
  const [dialog, setDialog] = useState<'schedule' | 'cancel' | null>(null)
  const [when, setWhen] = useState<'now' | 'later'>('later')
  const [local, setLocal] = useState('')
  const [notice, setNotice] = useState<string | null>((location.state as { scheduleError?: string } | null)?.scheduleError ?? null)
  const done = (key: string) => (c: Campaign) => {
    client.setQueryData(['campaign', c.id], c)
    void client.invalidateQueries({ queryKey: ['campaigns'] })
    setDialog(null)
    setNotice(t(key))
  }
  const schedule = useMutation({ mutationFn: (c: Campaign) => api.post<Campaign>(`/v1/campaigns/${c.id}/schedule`, when === 'later' ? { send_at_local: local } : {}, { ifMatch: c.version }), onSuccess: done('web.campaigns.scheduled_notice') })
  const unschedule = useMutation({ mutationFn: (c: Campaign) => api.post<Campaign>(`/v1/campaigns/${c.id}/unschedule`, undefined, { ifMatch: c.version }), onSuccess: done('web.campaigns.unscheduled_notice') })
  const cancel = useMutation({ mutationFn: (c: Campaign) => api.post<Campaign>(`/v1/campaigns/${c.id}/cancel`, undefined, { ifMatch: c.version }), onSuccess: done('web.campaigns.cancelled_notice') })

  if (q.isPending) return <Loading />
  if (q.error || !q.data) return <ProblemAlert error={q.error} />
  const c = q.data
  const canSend = session.can('mk:campaigns:send')
  const purpose = purposes.data?.items.find((p) => p.key === c.purpose_key)
  const scheduleErrors = schedule.error instanceof ApiError ? Object.fromEntries((schedule.error.problem.errors ?? []).map((e) => [e.field, e.message])) : {}
  const stat = (key: string, value: number) => (
    <div key={key}>
      <dt>{t(`web.campaigns.stat_${key}`)}</dt>
      <dd>{i18n.number(value)}</dd>
    </div>
  )

  return (
    <>
      <PageHeader title={c.name} />
      <p>
        <Link to="/campaigns">{t('web.campaigns.back')}</Link>
      </p>
      <p role="status" className="status">
        {notice}
      </p>
      <ProblemAlert error={unschedule.error ?? cancel.error} />
      <section className="panel" aria-labelledby="campaign-info">
        <h2 id="campaign-info">{t('web.campaigns.info')}</h2>
        <dl className="summary">
          <dt>{t('web.campaigns.status')}</dt>
          <dd>
            <span className={`badge badge-campaign-${c.status}`}>{t(`web.campaign_status.${c.status}`)}</span>
            {c.failure_code ? ` ${t(`web.campaign_failure.${c.failure_code}`)}` : ''}
          </dd>
          <dt>{t('web.campaigns.template')}</dt>
          <dd>{template.data ? <Link to={`/templates/${c.template_id}`}>{t('web.campaigns.template_with_version', { name: template.data.name, version: c.template_version })}</Link> : t('web.campaigns.version_only', { version: c.template_version })}</dd>
          <dt>{t('web.campaigns.segment')}</dt>
          <dd>{segment.data ? <Link to={`/segments/${c.segment_id}`}>{segment.data.name}</Link> : ''}</dd>
          <dt>{t('web.campaigns.purpose')}</dt>
          <dd>{purpose ? purposeLabel(purpose, i18n.locale) : c.purpose_key}</dd>
          <dt>{t('web.campaigns.scheduled')}</dt>
          <dd>{c.scheduled_at ? t('web.campaigns.scheduled_value', { at: i18n.dateTime(c.scheduled_at), local: c.scheduled_local ?? '', time_zone: c.time_zone }) : t('web.common.none')}</dd>
          {c.snapshot_at ? (
            <>
              <dt>{t('web.campaigns.snapshot_at')}</dt>
              <dd>{i18n.dateTime(c.snapshot_at)}</dd>
            </>
          ) : null}
        </dl>
        {canSend ? (
          <div className="form-actions">
            {c.status === 'draft' ? <Btn onPress={() => setDialog('schedule')}>{t('web.campaigns.schedule')}</Btn> : null}
            {c.status === 'scheduled' ? (
              <Btn variant="secondary" onPress={() => unschedule.mutate(c)}>
                {t('web.campaigns.unschedule')}
              </Btn>
            ) : null}
            {['draft', 'scheduled', 'sending'].includes(c.status) ? (
              <Btn variant="danger" onPress={() => setDialog('cancel')}>
                {t('web.campaigns.cancel')}
              </Btn>
            ) : null}
          </div>
        ) : null}
      </section>
      <section className="panel" aria-labelledby="campaign-stats">
        <h2 id="campaign-stats">{t('web.campaigns.overview')}</h2>
        <p className="hint">{t('web.campaigns.overview_hint')}</p>
        <dl className="stats">{[stat('recipients', c.stats.recipients), stat('sent', c.stats.sent), stat('queued', c.stats.queued), stat('failed', c.stats.failed), stat('cancelled', c.stats.cancelled)]}</dl>
        <h3>{t('web.campaigns.outcomes_title')}</h3>
        <dl className="stats">{(['delivered', 'bounced', 'complained', 'rejected'] as const).map((k) => stat(`outcome_${k}`, c.stats.outcomes[k]))}</dl>
        {/* Otevření a kliky jen od příjemců se souhlasem s měřením, strojové události zvlášť (ADR-297). */}
        <h3>{t('web.campaigns.engagement_title')}</h3>
        <p className="hint">{t('web.campaigns.engagement_hint', { measured: i18n.number(c.stats.engagement.measured) })}</p>
        <dl className="stats">{[stat('clicks_unique', c.stats.engagement.clicks.unique), stat('clicks_total', c.stats.engagement.clicks.total), stat('clicks_suspected_bot', c.stats.engagement.clicks.suspected_bot)]}</dl>
        <p className="hint">{t('web.campaigns.opens_hint')}</p>
        <dl className="stats">{[stat('opens_unique', c.stats.engagement.opens.unique), stat('opens_total', c.stats.engagement.opens.total), stat('opens_machine', c.stats.engagement.opens.machine)]}</dl>
        <h3>{t('web.campaigns.skipped_title')}</h3>
        <dl className="stats">{(['no_consent', 'suppressed', 'locked', 'erased'] as const).map((k) => stat(`skipped_${k}`, c.stats.skipped[k]))}</dl>
        <h3>{t('web.campaigns.excluded_title')}</h3>
        <dl className="stats">{(['no_consent', 'suppressed', 'locked'] as const).map((k) => stat(`excluded_${k}`, c.stats.excluded_at_snapshot[k]))}</dl>
      </section>
      <FormDialog title={t('web.campaigns.schedule_title')} isOpen={dialog === 'schedule'} onOpenChange={(o) => setDialog(o ? 'schedule' : null)}>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            schedule.mutate(c)
          }}
        >
          <RadioGroup className="radio-group" value={when} onChange={(v) => setWhen(v as 'now' | 'later')}>
            <Label>{t('web.campaigns.when')}</Label>
            <Radio value="now">{t('web.campaigns.when_now')}</Radio>
            <Radio value="later">{t('web.campaigns.when_later')}</Radio>
          </RadioGroup>
          {when === 'later' ? <Field label={t('web.campaigns.send_at')} name="send_at_local" type="datetime-local" value={local} onChange={setLocal} isRequired description={t('web.campaigns.send_at_hint', { time_zone: c.time_zone })} {...(scheduleErrors.send_at_local ? { error: scheduleErrors.send_at_local } : {})} /> : null}
          <ProblemAlert error={schedule.error instanceof ApiError && schedule.error.problem.errors?.length ? null : schedule.error} />
          <div className="form-actions">
            <Btn type="submit" isDisabled={schedule.isPending}>
              {t('web.campaigns.schedule')}
            </Btn>
            <Btn variant="secondary" onPress={() => setDialog(null)}>
              {t('web.common.cancel')}
            </Btn>
          </div>
        </form>
      </FormDialog>
      <FormDialog title={t('web.campaigns.cancel_title')} isOpen={dialog === 'cancel'} onOpenChange={(o) => setDialog(o ? 'cancel' : null)}>
        <p>{t(c.status === 'sending' ? 'web.campaigns.cancel_sending_text' : 'web.campaigns.cancel_text')}</p>
        <div className="form-actions">
          <Btn variant="danger" onPress={() => cancel.mutate(c)} isDisabled={cancel.isPending}>
            {t('web.campaigns.cancel_confirm')}
          </Btn>
          <Btn variant="secondary" onPress={() => setDialog(null)}>
            {t('web.common.cancel')}
          </Btn>
        </div>
      </FormDialog>
    </>
  )
}
