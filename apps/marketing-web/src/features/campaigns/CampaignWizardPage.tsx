import { useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from 'react-router'
import { Radio, RadioGroup, Label } from 'react-aria-components'
import { useApi, useSession } from '../../api/ApiContext'
import { ApiError, type Schemas } from '../../api/client'
import { Btn, Field, Loading, PageHeader, ProblemAlert } from '../../components/ui'
import { useI18n } from '../../i18n/I18n'
import { SelectField } from '../templates/fields'
import { SegmentPreview } from '../segments/SegmentEditorPage'

type Campaign = Schemas['Campaign']
export type When = 'draft' | 'now' | 'later'
const STEPS = ['basics', 'audience', 'schedule'] as const
type Step = (typeof STEPS)[number]
// Krok průvodce podle pole chyby z API, aby uživatel chybu viděl u pole, které ji způsobilo.
const STEP_OF: Record<string, Step> = { name: 'basics', template_id: 'basics', template_version: 'basics', segment_id: 'audience', purpose_key: 'audience', send_at_local: 'schedule' }

export const purposeLabel = (p: Schemas['Purpose'], locale: string) => p.texts[locale]?.label ?? Object.values(p.texts)[0]?.label ?? p.key

// Průvodce novou kampaní (ADR-285, ADR-288): obsah a šablona s verzí, segment a účel souhlasu s náhledem počtu
// příjemců, nakonec uložení konceptu nebo naplánování na hned či na místní čas v pásmu tenanta.
export function CampaignWizardPage() {
  const api = useApi()
  const session = useSession()
  const i18n = useI18n()
  const { t } = i18n
  const navigate = useNavigate()
  const client = useQueryClient()
  const [step, setStep] = useState<Step>('basics')
  const [name, setName] = useState('')
  const [templateId, setTemplateId] = useState('')
  const [version, setVersion] = useState(0)
  const [segmentId, setSegmentId] = useState('')
  const [purposeKey, setPurposeKey] = useState('')
  const [when, setWhen] = useState<When>('draft')
  const [local, setLocal] = useState('')
  const [errors, setErrors] = useState<Record<string, string>>({})
  const headingRef = useRef<HTMLHeadingElement>(null)
  const templates = useQuery({ queryKey: ['templates', 'active'], queryFn: () => api.get<{ items: Schemas['TemplateSummary'][] }>('/v1/templates', { status: 'active' }) })
  const versions = useQuery({ queryKey: ['template-versions', templateId], queryFn: () => api.get<{ items: Schemas['TemplateVersionSummary'][] }>(`/v1/templates/${templateId}/versions`), enabled: !!templateId })
  const segments = useQuery({ queryKey: ['segments', 'active'], queryFn: () => api.get<{ items: Schemas['Segment'][] }>('/v1/segments', { status: 'active' }) })
  const purposes = useQuery({ queryKey: ['purposes'], queryFn: () => api.get<{ items: Schemas['Purpose'][] }>('/v1/consent-purposes'), enabled: session.can('mk:purposes:read') })
  const usable = (purposes.data?.items ?? []).filter((p) => p.type === 'marketing' && p.legal_basis === 'consent' && p.status === 'active')

  const go = (s: Step) => {
    setStep(s)
    requestAnimationFrame(() => headingRef.current?.focus())
  }
  const required = (pairs: [string, string][]) => {
    const e: Record<string, string> = {}
    for (const [field, value] of pairs) if (!value.trim()) e[field] = t('web.campaigns.required')
    setErrors(e)
    return !Object.keys(e).length
  }

  const finish = useMutation({
    mutationFn: async () => {
      const c = await api.post<Campaign>('/v1/campaigns', { name: name.trim(), template_id: templateId, ...(version ? { template_version: version } : {}), segment_id: segmentId, purpose_key: purposeKey })
      if (when === 'draft') return c
      try {
        return await api.post<Campaign>(`/v1/campaigns/${c.id}/schedule`, when === 'later' ? { send_at_local: local } : {}, { ifMatch: c.version })
      } catch (e) {
        // Koncept zůstává, uživatel ho dořeší v přehledu kampaně.
        throw Object.assign(e as Error, { campaignId: c.id })
      }
    },
    onSuccess: (c) => {
      void client.invalidateQueries({ queryKey: ['campaigns'] })
      void navigate(`/campaigns/${c.id}`)
    },
    onError: (e: Error & { campaignId?: string }) => {
      if (e.campaignId) {
        void client.invalidateQueries({ queryKey: ['campaigns'] })
        void navigate(`/campaigns/${e.campaignId}`, { state: { scheduleError: e instanceof ApiError ? [e.problem.title, e.problem.detail, ...(e.problem.errors ?? []).map((x) => x.message)].filter(Boolean).join(' ') : null } })
        return
      }
      if (e instanceof ApiError && e.problem.errors?.length) {
        const map = Object.fromEntries(e.problem.errors.map((x) => [x.field, x.message]))
        setErrors(map)
        const first = STEPS.find((s) => e.problem.errors!.some((x) => STEP_OF[x.field] === s))
        if (first) go(first)
      }
    },
  })

  if (templates.isPending || segments.isPending) return <Loading />
  const template = templates.data?.items.find((x) => x.id === templateId)
  const segment = segments.data?.items.find((x) => x.id === segmentId)
  const purpose = usable.find((p) => p.key === purposeKey)
  const index = STEPS.indexOf(step)

  return (
    <>
      <PageHeader title={t('web.campaigns.new')} />
      <p>
        <Link to="/campaigns">{t('web.campaigns.back')}</Link>
      </p>
      <nav aria-label={t('web.campaigns.steps')}>
        <ol className="steps">
          {STEPS.map((s, i) => (
            <li key={s} {...(s === step ? { 'aria-current': 'step' as const } : {})}>
              {t('web.campaigns.step', { n: i + 1, name: t(`web.campaigns.step_${s}`) })}
            </li>
          ))}
        </ol>
      </nav>
      <ProblemAlert error={finish.error instanceof ApiError && finish.error.problem.errors?.length ? null : finish.error} />
      <form
        className="panel"
        onSubmit={(e) => {
          e.preventDefault()
          if (step === 'basics' && required([['name', name], ['template_id', templateId]])) go('audience')
          else if (step === 'audience' && required([['segment_id', segmentId], ['purpose_key', purposeKey]])) go('schedule')
          else if (step === 'schedule' && (when !== 'later' || required([['send_at_local', local]]))) finish.mutate()
        }}
      >
        <h2 tabIndex={-1} ref={headingRef}>
          {t(`web.campaigns.step_${step}`)}
        </h2>
        {step === 'basics' ? (
          <>
            <Field label={t('web.campaigns.name')} name="name" value={name} onChange={setName} isRequired {...(errors.name ? { error: errors.name } : {})} />
            <SelectField<string> label={t('web.campaigns.template')} value={templateId} options={[{ value: '', label: t('web.campaigns.choose_template') }, ...(templates.data?.items ?? []).map((x) => ({ value: x.id, label: x.name }))]} onChange={(v) => { setTemplateId(v); setVersion(0) }} />
            {errors.template_id ? <p className="field-error">{errors.template_id}</p> : null}
            {templateId ? (
              <SelectField<number>
                label={t('web.campaigns.template_version')}
                value={version}
                description={t('web.campaigns.template_version_hint')}
                options={[{ value: 0, label: t('web.campaigns.current_version', { version: template?.current_version ?? 0 }) }, ...(versions.data?.items ?? []).filter((v) => !v.current).map((v) => ({ value: v.version, label: t('web.campaigns.version_n', { version: v.version, at: i18n.dateTime(v.created_at) }) }))]}
                onChange={setVersion}
              />
            ) : null}
            {errors.template_version ? <p className="field-error">{errors.template_version}</p> : null}
          </>
        ) : null}
        {step === 'audience' ? (
          <>
            <SelectField<string> label={t('web.campaigns.segment')} value={segmentId} options={[{ value: '', label: t('web.campaigns.choose_segment') }, ...(segments.data?.items ?? []).map((x) => ({ value: x.id, label: x.name }))]} onChange={setSegmentId} />
            {errors.segment_id ? <p className="field-error">{errors.segment_id}</p> : null}
            <SelectField<string> label={t('web.campaigns.purpose')} value={purposeKey} description={t('web.campaigns.purpose_hint')} options={[{ value: '', label: t('web.campaigns.choose_purpose') }, ...usable.map((p) => ({ value: p.key, label: purposeLabel(p, i18n.locale) }))]} onChange={setPurposeKey} />
            {errors.purpose_key ? <p className="field-error">{errors.purpose_key}</p> : null}
          </>
        ) : null}
        {step === 'schedule' ? (
          <>
            <dl className="summary">
              <dt>{t('web.campaigns.name')}</dt>
              <dd>{name}</dd>
              <dt>{t('web.campaigns.template')}</dt>
              <dd>{template ? t('web.campaigns.template_with_version', { name: template.name, version: version || template.current_version }) : ''}</dd>
              <dt>{t('web.campaigns.segment')}</dt>
              <dd>{segment?.name ?? ''}</dd>
              <dt>{t('web.campaigns.purpose')}</dt>
              <dd>{purpose ? purposeLabel(purpose, i18n.locale) : ''}</dd>
            </dl>
            <RadioGroup className="radio-group" value={when} onChange={(v) => setWhen(v as When)}>
              <Label>{t('web.campaigns.when')}</Label>
              <Radio value="draft">{t('web.campaigns.when_draft')}</Radio>
              {session.can('mk:campaigns:send') ? <Radio value="now">{t('web.campaigns.when_now')}</Radio> : null}
              {session.can('mk:campaigns:send') ? <Radio value="later">{t('web.campaigns.when_later')}</Radio> : null}
            </RadioGroup>
            {when === 'later' ? <Field label={t('web.campaigns.send_at')} name="send_at_local" type="datetime-local" value={local} onChange={setLocal} isRequired description={t('web.campaigns.send_at_hint', { time_zone: i18n.timeZone })} {...(errors.send_at_local ? { error: errors.send_at_local } : {})} /> : null}
          </>
        ) : null}
        <div className="form-actions">
          {index > 0 ? (
            <Btn variant="secondary" onPress={() => go(STEPS[index - 1]!)}>
              {t('web.campaigns.previous')}
            </Btn>
          ) : null}
          <Btn type="submit" isDisabled={finish.isPending}>
            {step === 'schedule' ? t(when === 'draft' ? 'web.campaigns.save_draft' : 'web.campaigns.save_and_schedule') : t('web.campaigns.next')}
          </Btn>
        </div>
      </form>
      {step === 'audience' && segment ? <SegmentPreview condition={() => segment.condition} purposes={usable} validate={() => true} {...(purpose ? { fixedPurpose: purpose.key } : {})} /> : null}
    </>
  )
}
