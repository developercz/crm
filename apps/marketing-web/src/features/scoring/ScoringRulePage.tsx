import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useParams } from 'react-router'
import { Checkbox, CheckboxGroup, Label } from 'react-aria-components'
import { emptyRule, RULE_LEAD_STATUSES, type RuleDefinition, type RuleLeadStatus, type ScoringEvent } from '@crm/scoring'
import { useApi, useSession } from '../../api/ApiContext'
import { ApiError, type Schemas } from '../../api/client'
import { Btn, Field, Loading, PageHeader, ProblemAlert } from '../../components/ui'
import { useI18n } from '../../i18n/I18n'
import { SelectField } from '../templates/fields'
import { ConditionEditor } from '../conditions/ConditionEditor'
import { errorsByItem, fromCondition, newGroup, toCondition, type Group } from '../conditions/conditionModel'
import { useSegmentFields } from '../segments/SegmentEditorPage'
import { errorAt, EVENTS, parseInteger, validateRuleDraft, withEvent, type FieldIssue } from './scoringModel'

type Rule = Schemas['ScoringRule']

// Editor pravidla bodů (ADR-310, ADR-319). Filtr se mění podle události, podmínka je volitelná a používá editor
// podmínek segmentů. Kontrola před uložením je stejná funkce jako v API, chyby API se ukážou u pole podle cesty.
export function ScoringRulePage() {
  const { id } = useParams()
  const api = useApi()
  const session = useSession()
  const i18n = useI18n()
  const { t } = i18n
  const navigate = useNavigate()
  const client = useQueryClient()
  const canWrite = session.can('mk:scoring:write')
  const rule = useQuery({ queryKey: ['scoring-rule', id], queryFn: () => api.get<Rule>(`/v1/scoring/rules/${id}`), enabled: !!id })
  const policies = useQuery({ queryKey: ['policies'], queryFn: () => api.get<Schemas['Policies']>('/v1/settings/policies'), enabled: session.can('mk:settings:read') })
  const forms = useQuery({ queryKey: ['forms'], queryFn: () => api.get<{ items: Schemas['Form'][] }>('/v1/forms'), enabled: session.can('mk:forms:read') })
  const meta = useSegmentFields()
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [def, setDef] = useState<RuleDefinition | null>(null)
  const [points, setPoints] = useState('5')
  const [capPoints, setCapPoints] = useState('')
  const [capDays, setCapDays] = useState('')
  const [group, setGroup] = useState<Group | null>(null)
  const [errors, setErrors] = useState<FieldIssue[]>([])
  const [notice, setNotice] = useState<string | null>(null)
  const summaryRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (def || !meta.data) return
    if (!id) return setDef(emptyRule())
    if (!rule.data) return
    const d = rule.data.definition as RuleDefinition
    setName(rule.data.name)
    setDescription(rule.data.description ?? '')
    setDef(d)
    setPoints(String(d.points))
    setCapPoints(d.cap ? String(d.cap.points) : '')
    setCapDays(d.cap ? String(d.cap.days) : '')
    setGroup(d.condition ? fromCondition(d.condition, meta.fields, { zonedInput: (v) => i18n.zonedInput(v), decimalInput: (v) => i18n.decimalInput(v) }) : null)
  }, [def, id, rule.data, meta.data, meta.fields, i18n])

  const ctx = { parseDecimal: (v: string) => i18n.parseDecimal(v, { negative: true }), instant: (v: string) => i18n.instant(v) }
  // Definice pro kontrolu a uložení z rozepsaných polí formuláře.
  const current = (): RuleDefinition | null => {
    if (!def) return null
    const cap = capPoints.trim() || capDays.trim() ? { points: parseInteger(capPoints), days: parseInteger(capDays) } : null
    return { ...def, points: parseInteger(points), cap, condition: group ? toCondition(group, meta.fields, ctx) : null }
  }
  const openMax = Number((policies.data?.values as Record<string, unknown> | undefined)?.score_open_max_points ?? 0)
  const validate = () => {
    const d = current()
    if (!d) return false
    const issues = validateRuleDraft(d, { openMaxPoints: openMax, fields: meta.fields, limits: meta.limits, name }, t)
    setErrors(issues)
    if (issues.length) requestAnimationFrame(() => summaryRef.current?.focus())
    return issues.length === 0
  }

  const save = useMutation({
    mutationFn: (body: { name: string; description: string | null; definition: RuleDefinition }) => (id ? api.patch<Rule>(`/v1/scoring/rules/${id}`, body, { ifMatch: rule.data!.version }) : api.post<Rule>('/v1/scoring/rules', body)),
    onSuccess: (r) => {
      client.setQueryData(['scoring-rule', r.id], r)
      void client.invalidateQueries({ queryKey: ['scoring-rules'] })
      setErrors([])
      setNotice(t('web.scoring.rule_saved'))
      if (!id) void navigate(`/scoring/rules/${r.id}`, { replace: true })
    },
    onError: (e) => {
      if (e instanceof ApiError && e.problem.errors?.length) {
        setErrors(e.problem.errors)
        requestAnimationFrame(() => summaryRef.current?.focus())
      }
    },
  })
  const toggle = useMutation({
    mutationFn: (r: Rule) => api.patch<Rule>(`/v1/scoring/rules/${r.id}`, { status: r.status === 'active' ? 'archived' : 'active' }, { ifMatch: r.version }),
    onSuccess: (r) => {
      client.setQueryData(['scoring-rule', r.id], r)
      void client.invalidateQueries({ queryKey: ['scoring-rules'] })
      setNotice(t(r.status === 'active' ? 'web.scoring.rule_restored' : 'web.scoring.rule_archived'))
    },
  })

  if (id && rule.isPending) return <Loading />
  if (id && rule.error) return <ProblemAlert error={rule.error} />
  if (!def || meta.isPending) return <Loading />
  const readOnly = !canWrite
  const e = (f: string) => errorAt(errors, f)
  const byItem = group ? errorsByItem(group, errors, 'definition.condition') : { items: new Map<string, string[]>(), general: e('definition.condition') }
  const filterEvent = def.event

  return (
    <>
      <PageHeader title={id ? (rule.data?.name ?? '') : t('web.scoring.new_rule')} />
      <p>
        <Link to="/scoring">{t('web.scoring.back')}</Link>
      </p>
      <p role="status" className="status">
        {notice}
      </p>
      <ProblemAlert error={meta.error ?? toggle.error ?? (save.error instanceof ApiError && save.error.problem.errors?.length ? null : save.error)} />
      <div ref={summaryRef} tabIndex={-1} className={errors.length ? 'alert' : 'sr-only'} role={errors.length ? 'alert' : undefined}>
        {errors.length ? t('web.scoring.errors_title', { count: errors.length }) : null}
      </div>
      <form
        onSubmit={(ev) => {
          ev.preventDefault()
          if (!validate()) return
          save.mutate({ name: name.trim(), description: description.trim() || null, definition: current()! })
        }}
      >
        <Field label={t('web.scoring.rule_name')} name="name" value={name} onChange={setName} isRequired isReadOnly={readOnly} {...(e('name').length ? { error: e('name').join(' ') } : {})} />
        <Field label={t('web.scoring.rule_description')} name="description" value={description} onChange={setDescription} multiline isReadOnly={readOnly} />
        <SelectField<string> label={t('web.scoring.event')} value={def.event} isDisabled={readOnly} description={t(`web.scoring_event_hint.${def.event}`)} options={EVENTS.map((ev) => ({ value: ev, label: t(`web.scoring_event.${ev}`) }))} onChange={(v) => setDef((d) => (d ? withEvent(d, v as ScoringEvent) : d))} />
        {e('definition.event').length ? <p className="field-error">{e('definition.event').join(' ')}</p> : null}
        {filterEvent === 'form_confirmed' ? (
          <SelectField<string> label={t('web.scoring.form')} value={def.filter.form_id ?? ''} isDisabled={readOnly} options={[{ value: '', label: t('web.scoring.any_form') }, ...(forms.data?.items ?? []).map((f) => ({ value: f.id, label: f.name }))]} onChange={(v) => setDef((d) => (d ? { ...d, filter: { form_id: v || null } } : d))} />
        ) : null}
        {filterEvent === 'crm_lead_status' ? (
          <CheckboxGroup className="field checkbox-group" value={def.filter.lead_statuses ?? []} isDisabled={readOnly} onChange={(v) => setDef((d) => (d ? { ...d, filter: { lead_statuses: v as RuleLeadStatus[] } } : d))}>
            <Label>{t('web.scoring.lead_statuses')}</Label>
            {RULE_LEAD_STATUSES.map((s) => (
              <Checkbox key={s} value={s}>
                {t(`web.lead_status.${s}`)}
              </Checkbox>
            ))}
            {e('definition.filter.lead_statuses').length ? <p className="field-error">{e('definition.filter.lead_statuses').join(' ')}</p> : null}
          </CheckboxGroup>
        ) : null}
        {filterEvent === 'crm_activity' ? (
          <SelectField<string> label={t('web.scoring.direction')} value={def.filter.direction ?? 'inbound'} isDisabled={readOnly} options={(['inbound', 'outbound', 'any'] as const).map((v) => ({ value: v, label: t(`web.sequence_direction.${v}`) }))} onChange={(v) => setDef((d) => (d ? { ...d, filter: { direction: v as 'inbound' } } : d))} />
        ) : null}
        <Field label={t('web.scoring.points')} name="points" inputMode="numeric" value={points} onChange={setPoints} isReadOnly={readOnly} description={def.event === 'email_open' ? t('web.scoring.open_hint', { max: openMax }) : t('web.scoring.points_hint')} {...(e('definition.points').length ? { error: e('definition.points').join(' ') } : {})} />
        <fieldset className="duration">
          <legend>{t('web.scoring.cap')}</legend>
          <p className="hint">{t('web.scoring.cap_hint')}</p>
          <Field label={t('web.scoring.cap_points')} name="cap-points" inputMode="numeric" value={capPoints} onChange={setCapPoints} isReadOnly={readOnly} {...(e('definition.cap.points').length ? { error: e('definition.cap.points').join(' ') } : {})} />
          <Field label={t('web.scoring.cap_days')} name="cap-days" inputMode="numeric" value={capDays} onChange={setCapDays} isReadOnly={readOnly} />
          {e('definition.cap').length ? <p className="field-error">{e('definition.cap').join(' ')}</p> : null}
        </fieldset>
        <section className="panel" aria-labelledby="rule-condition">
          <h2 id="rule-condition">{t('web.scoring.condition')}</h2>
          <p className="hint">{t('web.scoring.condition_hint')}</p>
          {group ? (
            <>
              <ConditionEditor legend={t('web.scoring.condition')} value={group} fields={meta.fields} onChange={setGroup} errors={byItem.items} general={byItem.general} readOnly={readOnly} />
              {canWrite ? (
                <Btn variant="secondary" onPress={() => setGroup(null)}>
                  {t('web.scoring.condition_remove')}
                </Btn>
              ) : null}
            </>
          ) : canWrite ? (
            <Btn variant="secondary" onPress={() => setGroup(newGroup())}>
              {t('web.scoring.condition_add')}
            </Btn>
          ) : (
            <p className="empty">{t('web.scoring.condition_none')}</p>
          )}
        </section>
        {canWrite ? (
          <div className="form-actions">
            <Btn type="submit" isDisabled={save.isPending}>
              {t('web.common.save')}
            </Btn>
            {rule.data ? (
              <Btn variant="secondary" isDisabled={toggle.isPending} onPress={() => toggle.mutate(rule.data!)}>
                {t(rule.data.status === 'active' ? 'web.scoring.rule_archive' : 'web.scoring.rule_restore')}
              </Btn>
            ) : null}
          </div>
        ) : null}
      </form>
    </>
  )
}
