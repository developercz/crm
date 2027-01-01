import { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useParams } from 'react-router'
import { Checkbox, CheckboxGroup, Label } from 'react-aria-components'
import { emptyDefinition, LEAD_STATUSES, walk, type Definition, type Duration, type LeadStatus, type Step, type StepKind, type Trigger } from '@crm/sequences'
import type { Condition } from '@crm/conditions'
import { useApi, useSession } from '../../api/ApiContext'
import { ApiError, type Schemas } from '../../api/client'
import { Btn, Field, FormDialog, Loading, PageHeader, ProblemAlert } from '../../components/ui'
import { useI18n } from '../../i18n/I18n'
import { SelectField } from '../templates/fields'
import { ConditionEditor } from '../conditions/ConditionEditor'
import { errorsByItem, fromCondition, newGroup, toCondition, type Group } from '../conditions/conditionModel'
import { useSegmentFields } from '../segments/SegmentEditorPage'
import { ADDABLE, addStep, errorsByStep, findStep, moveStep, parsePoints, removeStep, stepSummary, updateStep, validateDraft, type FieldIssue, type Place } from './sequenceModel'

type Sequence = Schemas['Sequence']
type Reason = Schemas['SequencePauseReason']
const REASONS: Reason[] = ['content_error', 'data_error', 'legal', 'business', 'other']
const TRIGGERS: Trigger['type'][] = ['manual', 'segment_entry', 'form_submitted', 'crm_lead_status', 'crm_activity']

// Editor automatické řady (ADR-307): seznam kroků s větvemi ovladatelný klávesnicí, vlastnosti vybraného kroku,
// spouštěč, ukončení a cíl, kontrola stejnou funkcí a se stejnými cestami chyb jako API, verze a publikace,
// pozastavení s kódem důvodu a historie jen s počty.
export function SequenceEditorPage() {
  const { id } = useParams()
  const api = useApi()
  const session = useSession()
  const i18n = useI18n()
  const { t } = i18n
  const navigate = useNavigate()
  const client = useQueryClient()
  const canWrite = session.can('mk:sequences:write')
  const canPublish = session.can('mk:sequences:publish')
  const seq = useQuery({ queryKey: ['sequence', id], queryFn: () => api.get<Sequence>(`/v1/sequences/${id}`), enabled: !!id })
  const templates = useQuery({ queryKey: ['templates'], queryFn: () => api.get<{ items: Schemas['TemplateSummary'][] }>('/v1/templates'), enabled: session.can('mk:templates:read') })
  const segments = useQuery({ queryKey: ['segments'], queryFn: () => api.get<{ items: Schemas['Segment'][] }>('/v1/segments'), enabled: session.can('mk:segments:read') })
  const forms = useQuery({ queryKey: ['forms'], queryFn: () => api.get<{ items: Schemas['Form'][] }>('/v1/forms'), enabled: session.can('mk:forms:read') })
  const purposes = useQuery({ queryKey: ['purposes'], queryFn: () => api.get<{ items: Schemas['Purpose'][] }>('/v1/consent-purposes'), enabled: session.can('mk:purposes:read') })
  const policies = useQuery({ queryKey: ['policies'], queryFn: () => api.get<Schemas['Policies']>('/v1/settings/policies'), enabled: session.can('mk:settings:read') })
  const meta = useSegmentFields()
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [def, setDef] = useState<Definition | null>(null)
  const [groups, setGroups] = useState<Record<string, Group>>({})
  const [unsupported, setUnsupported] = useState<string[]>([])
  const [selected, setSelected] = useState<string | null>(null)
  const [errors, setErrors] = useState<FieldIssue[]>([])
  const [notice, setNotice] = useState<string | null>(null)
  const [dialog, setDialog] = useState<'publish' | 'pause' | 'resume' | 'archive' | null>(null)
  const [reason, setReason] = useState<Reason>('content_error')
  const summaryRef = useRef<HTMLDivElement>(null)

  const fmt = useMemo(() => ({ zonedInput: (v: string) => i18n.zonedInput(v), decimalInput: (v: string | number) => i18n.decimalInput(v) }), [i18n])
  const ctx = { parseDecimal: (v: string) => i18n.parseDecimal(v, { negative: true }), instant: (v: string) => i18n.instant(v) }

  // Skupiny editoru podmínek pro cíl a větve. Tvar, který editor neumí ukázat, zůstane beze změny a editor ho jen ohlásí.
  const load = (d: Definition) => {
    const g: Record<string, Group> = {}
    const bad: string[] = []
    const put = (key: string, c: Condition | null) => {
      const x = c && !('all' in c && c.all.length === 0) ? fromCondition(c, meta.fields, fmt) : newGroup()
      if (x) g[key] = x
      else bad.push(key)
    }
    if (d.goal) put('goal', d.goal)
    for (const l of walk(d)) if (l.step.kind === 'branch') put(l.step.id, l.step.condition)
    setGroups(g)
    setUnsupported(bad)
    setDef(d)
  }

  useEffect(() => {
    if (def || !meta.data) return
    if (!id) return load(emptyDefinition())
    if (!seq.data) return
    setName(seq.data.name)
    setDescription(seq.data.description ?? '')
    load(seq.data.draft as Definition)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [def, id, seq.data, meta.data])

  const maxSteps = Number((policies.data?.values as Record<string, unknown> | undefined)?.sequence_max_steps ?? 200)
  const templateName = (tid: string) => templates.data?.items.find((x) => x.id === tid)?.name ?? null
  const formName = (fid: string) => forms.data?.items.find((x) => x.id === fid)?.name ?? null

  const setGroup = (key: string, g: Group) => {
    setGroups((all) => ({ ...all, [key]: g }))
    const c = toCondition(g, meta.fields, ctx)
    setDef((d) => (d ? (key === 'goal' ? { ...d, goal: c } : updateStep(d, key, (s) => (s.kind === 'branch' ? { ...s, condition: c } : s))) : d))
  }

  const validate = () => {
    if (!def) return false
    const issues = validateDraft(def, { fields: meta.fields, limits: meta.limits, maxSteps }, t, (x) => i18n.list(x))
    if (!name.trim()) issues.unshift({ field: 'name', message: t('api.schema.min_length', { limit: 1 }) })
    setErrors(issues)
    if (issues.length) requestAnimationFrame(() => summaryRef.current?.focus())
    return issues.length === 0
  }

  const done = (message: string) => (s: Sequence) => {
    client.setQueryData(['sequence', s.id], s)
    void client.invalidateQueries({ queryKey: ['sequences'] })
    void client.invalidateQueries({ queryKey: ['sequence-versions', s.id] })
    setErrors([])
    setDialog(null)
    setNotice(t(message))
  }
  const showErrors = (e: unknown) => {
    if (e instanceof ApiError && e.problem.errors?.length) {
      setErrors(e.problem.errors)
      requestAnimationFrame(() => summaryRef.current?.focus())
    }
  }
  const save = useMutation({
    mutationFn: () => {
      const body = { name: name.trim(), description: description.trim() || null, draft: def }
      return id ? api.patch<Sequence>(`/v1/sequences/${id}`, body, { ifMatch: seq.data!.version }) : api.post<Sequence>('/v1/sequences', body)
    },
    onSuccess: (s) => {
      done('web.sequences.saved')(s)
      if (!id) void navigate(`/sequences/${s.id}`, { replace: true })
    },
    onError: showErrors,
  })
  const publish = useMutation({
    mutationFn: (s: Sequence) => api.post<Sequence>(`/v1/sequences/${s.id}/publish`, undefined, { ifMatch: s.version }),
    onSuccess: (s) => {
      done('web.sequences.published')(s)
      load(s.draft as Definition)
    },
    onError: (e) => {
      setDialog(null)
      showErrors(e)
    },
  })
  const change = useMutation({
    mutationFn: ({ s, action }: { s: Sequence; action: 'pause' | 'resume' | 'archive' }) => api.post<Sequence>(`/v1/sequences/${s.id}/${action}`, { reason_code: reason }, { ifMatch: s.version }),
    onSuccess: (s, v) => done(`web.sequences.${v.action}d_notice`)(s),
    onError: () => setDialog(null),
  })

  if (id && seq.isPending) return <Loading />
  if (id && seq.error) return <ProblemAlert error={seq.error} />
  if (!def || meta.isPending) return <Loading />
  const s = seq.data
  const readOnly = !canWrite || s?.status === 'archived'
  const byStep = errorsByStep(def, errors)
  const other = errors.filter((e) => !e.field.startsWith('draft.steps.'))
  const errorAt = (field: string) => errors.filter((e) => e.field === field).map((e) => e.message)
  const current = findStep(def, selected)
  const patch = (fn: (s: Step) => Step) => current && setDef(updateStep(def, current.step.id, fn))
  const add = (place: Place, kind: StepKind) => {
    const r = addStep(def, place, kind)
    if (!r.id) return
    if (kind === 'branch') setGroups((g) => ({ ...g, [r.id]: newGroup() }))
    setDef(r.def)
    setSelected(r.id)
  }
  const marketing = (purposes.data?.items ?? []).filter((p) => p.type === 'marketing' && p.legal_basis === 'consent' && p.status === 'active')
  const label = (p: Schemas['Purpose']) => p.texts[i18n.locale]?.label ?? Object.values(p.texts)[0]?.label ?? p.key

  return (
    <>
      <PageHeader title={id ? (s?.name ?? '') : t('web.sequences.new')} />
      <p>
        <Link to="/sequences">{t('web.sequences.back')}</Link>
      </p>
      <p role="status" className="status">
        {notice}
      </p>
      <ProblemAlert error={meta.error ?? change.error ?? (publish.error instanceof ApiError && publish.error.problem.errors?.length ? null : publish.error) ?? (save.error instanceof ApiError && save.error.problem.errors?.length ? null : save.error)} />
      <div ref={summaryRef} tabIndex={-1} className={errors.length ? 'alert' : 'sr-only'} role={errors.length ? 'alert' : undefined}>
        {errors.length ? (
          <>
            <p>{t('web.sequences.errors_title', { count: errors.length })}</p>
            <ul>
              {errors.map((e, i) => {
                const owner = [...byStep.entries()].find(([, list]) => list.includes(e))?.[0]
                return (
                  <li key={i}>
                    {owner ? (
                      <button type="button" className="link-button" onClick={() => setSelected(owner)}>
                        {t('web.sequences.error_in_step', { step: owner, message: e.message })}
                      </button>
                    ) : (
                      e.message
                    )}
                  </li>
                )
              })}
            </ul>
          </>
        ) : null}
      </div>
      {s ? (
        <section className="panel" aria-labelledby="sequence-state">
          <h2 id="sequence-state">{t('web.sequences.state')}</h2>
          <dl className="summary">
            <dt>{t('web.sequences.status')}</dt>
            <dd>
              <span className={`badge badge-sequence-${s.status}`}>{t(`web.sequence_status.${s.status}`)}</span>
            </dd>
            <dt>{t('web.sequences.published_version')}</dt>
            <dd>{s.published_version ? i18n.number(s.published_version) : t('web.common.none')}</dd>
            <dt>{t('web.sequences.draft_state')}</dt>
            <dd>{t(s.draft_changed ? 'web.sequences.draft_changed' : 'web.sequences.draft_same')}</dd>
            <dt>{t('web.sequences.runs_active')}</dt>
            <dd>{i18n.number(s.runs.active)}</dd>
          </dl>
          {canPublish && s.status !== 'archived' ? (
            <div className="form-actions">
              <Btn onPress={() => (validate() ? setDialog('publish') : undefined)} isDisabled={!s.draft_changed && s.published_version !== null}>
                {t('web.sequences.publish')}
              </Btn>
              {s.status === 'active' ? (
                <Btn variant="secondary" onPress={() => setDialog('pause')}>
                  {t('web.sequences.pause')}
                </Btn>
              ) : null}
              {s.status === 'paused' ? (
                <Btn variant="secondary" onPress={() => setDialog('resume')}>
                  {t('web.sequences.resume')}
                </Btn>
              ) : null}
              <Btn variant="danger" onPress={() => setDialog('archive')}>
                {t('web.sequences.archive')}
              </Btn>
            </div>
          ) : null}
        </section>
      ) : null}
      <form
        onSubmit={(e) => {
          e.preventDefault()
          if (validate()) save.mutate()
        }}
      >
        <section className="panel" aria-labelledby="sequence-basics">
          <h2 id="sequence-basics">{t('web.sequences.basics')}</h2>
          <Field label={t('web.sequences.name')} name="name" value={name} onChange={setName} isRequired isReadOnly={readOnly} {...(other.find((e) => e.field === 'name') ? { error: other.find((e) => e.field === 'name')!.message } : {})} />
          <Field label={t('web.sequences.description')} name="description" value={description} onChange={setDescription} multiline isReadOnly={readOnly} />
          <SelectField<string> label={t('web.sequences.purpose')} description={t('web.sequences.purpose_hint')} value={def.purpose_key} isDisabled={readOnly} options={[{ value: '', label: t('web.sequences.choose_purpose') }, ...marketing.map((p) => ({ value: p.key, label: label(p) }))]} onChange={(v) => setDef({ ...def, purpose_key: v })} />
          <Errors messages={errorAt('draft.purpose_key')} />
          <SelectField<string> label={t('web.sequences.reentry')} value={def.reentry} isDisabled={readOnly} options={(['never', 'after_exit'] as const).map((v) => ({ value: v, label: t(`web.sequence_reentry.${v}`) }))} onChange={(v) => setDef({ ...def, reentry: v as Definition['reentry'] })} />
        </section>

        <section className="panel" aria-labelledby="sequence-trigger">
          <h2 id="sequence-trigger">{t('web.sequences.trigger')}</h2>
          <TriggerEditor trigger={def.trigger} readOnly={readOnly} segments={segments.data?.items ?? []} forms={forms.data?.items ?? []} errorAt={errorAt} onChange={(trigger) => setDef({ ...def, trigger })} />
        </section>

        <section className="panel" aria-labelledby="sequence-steps">
          <h2 id="sequence-steps">{t('web.sequences.steps')}</h2>
          <p className="hint">{t('web.sequences.steps_hint')}</p>
          <Errors messages={errorAt('draft.steps')} />
          <div className="sequence-layout">
            <StepList steps={def.steps} place={{ parentId: null, branch: null }} depth={0} selected={selected} onSelect={setSelected} readOnly={readOnly} errors={byStep} onAdd={add} onMove={(sid, d) => setDef(moveStep(def, sid, d) ?? def)} onRemove={(sid) => {
              setDef(removeStep(def, sid))
              if (selected === sid) setSelected(null)
            }} summary={(st) => stepSummary(st, t, { template: templateName, form: formName })} />
            <div className="panel step-properties" aria-labelledby="step-properties-title">
              <h3 id="step-properties-title">{current ? t('web.sequences.properties_of', { step: current.step.id, kind: t(`web.sequence_step.${current.step.kind}`) }) : t('web.sequences.properties')}</h3>
              {current ? (
                <StepProperties step={current.step} path={current.path} readOnly={readOnly} onChange={patch} errorAt={errorAt} templates={templates.data?.items ?? []} forms={forms.data?.items ?? []} group={groups[current.step.id]} unsupported={unsupported.includes(current.step.id)} onGroup={(g) => setGroup(current.step.id, g)} fieldsMeta={meta.fields} errors={errors} />
              ) : (
                <p className="hint">{t('web.sequences.select_step')}</p>
              )}
            </div>
          </div>
        </section>

        <section className="panel" aria-labelledby="sequence-exit">
          <h2 id="sequence-exit">{t('web.sequences.exit')}</h2>
          <p className="hint">{t('web.sequences.exit_hint')}</p>
          <Checkbox isSelected={def.exit.on_reply} isDisabled={readOnly} onChange={(v) => setDef({ ...def, exit: { ...def.exit, on_reply: v } })}>
            {t('web.sequences.exit_on_reply')}
          </Checkbox>
          <StatusChoice label={t('web.sequences.exit_lead_statuses')} value={def.exit.on_lead_statuses} readOnly={readOnly} onChange={(v) => setDef({ ...def, exit: { ...def.exit, on_lead_statuses: v } })} />
          <Checkbox
            isSelected={def.goal !== null}
            isDisabled={readOnly}
            onChange={(on) => {
              if (on) {
                const g = newGroup()
                setGroups((all) => ({ ...all, goal: g }))
                setDef({ ...def, goal: toCondition(g, meta.fields, ctx) })
              } else setDef({ ...def, goal: null })
            }}
          >
            {t('web.sequences.goal_enabled')}
          </Checkbox>
          {def.goal !== null && groups.goal ? <ConditionEditor legend={t('web.sequences.goal')} value={groups.goal} fields={meta.fields} onChange={(g) => setGroup('goal', g)} {...(() => {
            const b = errorsByItem(groups.goal!, errors, 'draft.goal')
            return { errors: b.items, general: b.general }
          })()} readOnly={readOnly} /> : null}
          {unsupported.includes('goal') ? <p className="alert">{t('web.sequences.condition_unsupported')}</p> : null}
        </section>

        {canWrite && !readOnly ? (
          <div className="form-actions">
            <Btn type="submit" isDisabled={save.isPending}>
              {t('web.sequences.save_draft')}
            </Btn>
          </div>
        ) : null}
      </form>

      {s ? <Versions sequence={s} canWrite={canWrite && !readOnly} onLoad={(d) => {
        load(d)
        setNotice(t('web.sequences.version_loaded'))
      }} /> : null}
      {s ? <History sequence={s} def={def} summary={(st) => stepSummary(st, t, { template: templateName, form: formName })} /> : null}

      <FormDialog title={t('web.sequences.publish_title')} isOpen={dialog === 'publish'} onOpenChange={(o) => setDialog(o ? 'publish' : null)}>
        <p>{t('web.sequences.publish_text')}</p>
        <div className="form-actions">
          <Btn onPress={() => s && publish.mutate(s)} isDisabled={publish.isPending}>
            {t('web.sequences.publish')}
          </Btn>
          <Btn variant="secondary" onPress={() => setDialog(null)}>
            {t('web.common.cancel')}
          </Btn>
        </div>
      </FormDialog>
      {(['pause', 'resume', 'archive'] as const).map((action) => (
        <FormDialog key={action} title={t(`web.sequences.${action}_title`)} isOpen={dialog === action} onOpenChange={(o) => setDialog(o ? action : null)}>
          <p>{t(`web.sequences.${action}_text`)}</p>
          <SelectField<Reason> label={t('web.sequences.reason')} description={t('web.sequences.reason_hint')} value={reason} options={REASONS.map((r) => ({ value: r, label: t(`web.sequence_reason.${r}`) }))} onChange={setReason} />
          <div className="form-actions">
            <Btn variant={action === 'archive' ? 'danger' : 'primary'} onPress={() => s && change.mutate({ s, action })} isDisabled={change.isPending}>
              {t(`web.sequences.${action}`)}
            </Btn>
            <Btn variant="secondary" onPress={() => setDialog(null)}>
              {t('web.common.cancel')}
            </Btn>
          </div>
        </FormDialog>
      ))}
    </>
  )
}

function Errors({ messages }: { messages: string[] }) {
  return messages.length ? <p className="field-error">{messages.join(' ')}</p> : null
}

function StatusChoice({ label, value, readOnly, onChange }: { label: string; value: LeadStatus[]; readOnly: boolean; onChange(v: LeadStatus[]): void }) {
  const { t } = useI18n()
  return (
    <CheckboxGroup className="field checkbox-group" value={value} onChange={(v) => onChange(v as LeadStatus[])} isDisabled={readOnly}>
      <Label>{label}</Label>
      {LEAD_STATUSES.map((s) => (
        <Checkbox key={s} value={s}>
          {t(`web.lead_status.${s}`)}
        </Checkbox>
      ))}
    </CheckboxGroup>
  )
}

function TriggerEditor({ trigger, readOnly, segments, forms, errorAt, onChange }: { trigger: Trigger; readOnly: boolean; segments: Schemas['Segment'][]; forms: Schemas['Form'][]; errorAt(f: string): string[]; onChange(t: Trigger): void }) {
  const { t } = useI18n()
  const change = (type: Trigger['type']) => {
    if (type === trigger.type) return
    if (type === 'segment_entry') onChange({ type, segment_id: '', include_existing: false })
    else if (type === 'form_submitted') onChange({ type, form_id: '' })
    else if (type === 'crm_lead_status') onChange({ type, statuses: ['qualified'] })
    else if (type === 'crm_activity') onChange({ type, direction: 'inbound' })
    else onChange({ type: 'manual' })
  }
  return (
    <>
      <SelectField<string> label={t('web.sequences.trigger_type')} value={trigger.type} isDisabled={readOnly} options={TRIGGERS.map((x) => ({ value: x, label: t(`web.sequence_trigger.${x}`) }))} onChange={(v) => change(v as Trigger['type'])} />
      <p className="hint">{t(`web.sequence_trigger_hint.${trigger.type}`)}</p>
      <Errors messages={errorAt('draft.trigger.type')} />
      {trigger.type === 'segment_entry' ? (
        <>
          <SelectField<string> label={t('web.sequences.segment')} value={trigger.segment_id} isDisabled={readOnly} options={[{ value: '', label: t('web.sequences.choose_segment') }, ...segments.filter((x) => x.status === 'active').map((x) => ({ value: x.id, label: x.name }))]} onChange={(v) => onChange({ ...trigger, segment_id: v })} />
          <Errors messages={errorAt('draft.trigger.segment_id')} />
          <Checkbox isSelected={trigger.include_existing} isDisabled={readOnly} onChange={(v) => onChange({ ...trigger, include_existing: v })}>
            {t('web.sequences.include_existing')}
          </Checkbox>
        </>
      ) : null}
      {trigger.type === 'form_submitted' ? (
        <>
          <SelectField<string> label={t('web.sequences.form')} value={trigger.form_id} isDisabled={readOnly} options={[{ value: '', label: t('web.sequences.choose_form') }, ...forms.filter((x) => x.status === 'active').map((x) => ({ value: x.id, label: x.name }))]} onChange={(v) => onChange({ ...trigger, form_id: v })} />
          <Errors messages={errorAt('draft.trigger.form_id')} />
        </>
      ) : null}
      {trigger.type === 'crm_lead_status' ? (
        <>
          <StatusChoice label={t('web.sequences.trigger_statuses')} value={trigger.statuses} readOnly={readOnly} onChange={(v) => onChange({ ...trigger, statuses: v })} />
          <Errors messages={errorAt('draft.trigger.statuses')} />
        </>
      ) : null}
      {trigger.type === 'crm_activity' ? <SelectField<string> label={t('web.sequences.direction')} value={trigger.direction} isDisabled={readOnly} options={(['inbound', 'outbound', 'any'] as const).map((v) => ({ value: v, label: t(`web.sequence_direction.${v}`) }))} onChange={(v) => onChange({ ...trigger, direction: v as 'inbound' })} /> : null}
    </>
  )
}

type ListProps = {
  steps: Step[]
  place: Place
  depth: number
  selected: string | null
  onSelect(id: string): void
  readOnly: boolean
  errors: Map<string, FieldIssue[]>
  onAdd(place: Place, kind: StepKind): void
  onMove(id: string, delta: -1 | 1): void
  onRemove(id: string): void
  summary(s: Step): string
}

// Seznam kroků jako vnořené číslované seznamy. Krok se vybírá tlačítkem, posouvá a odebírá tlačítky s popisky, větev
// má vlastní seznamy Když platí a Jinak. Vše jsou nativní tlačítka a výběry, takže jde ovládat klávesnicí a čtečkou.
function StepList(props: ListProps) {
  const { t } = useI18n()
  const { steps, place, depth } = props
  return (
    <div className="step-list">
      <ol className="seq-steps">
        {steps.map((s, i) => {
          const errs = props.errors.get(s.id) ?? []
          const summary = props.summary(s)
          return (
            <li key={s.id} className={`seq-step${props.selected === s.id ? ' selected' : ''}${errs.length ? ' invalid' : ''}`}>
              <div className="seq-step-row">
                <button type="button" className="seq-step-select" aria-pressed={props.selected === s.id} onClick={() => props.onSelect(s.id)}>
                  <span className="seq-step-kind">{t(`web.sequence_step.${s.kind}`)}</span>
                  {summary ? <span className="seq-step-summary">{summary}</span> : null}
                  {errs.length ? <span className="seq-step-error">{t('web.sequences.step_errors', { count: errs.length })}</span> : null}
                </button>
                {!props.readOnly ? (
                  <span className="seq-step-tools">
                    <button type="button" className="icon-button" aria-label={t('web.sequences.move_up', { step: s.id })} disabled={i === 0} onClick={() => props.onMove(s.id, -1)}>
                      ↑
                    </button>
                    <button type="button" className="icon-button" aria-label={t('web.sequences.move_down', { step: s.id })} disabled={i === steps.length - 1} onClick={() => props.onMove(s.id, 1)}>
                      ↓
                    </button>
                    <button type="button" className="icon-button" aria-label={t('web.sequences.remove', { step: s.id })} onClick={() => props.onRemove(s.id)}>
                      ×
                    </button>
                  </span>
                ) : null}
              </div>
              {s.kind === 'branch'
                ? (['then', 'else'] as const).map((b) => (
                    <div key={b} className="seq-branch">
                      <p className="seq-branch-title">{t(`web.sequences.branch_${b}`)}</p>
                      <StepList {...props} steps={s[b]} place={{ parentId: s.id, branch: b }} depth={depth + 1} />
                    </div>
                  ))
                : null}
            </li>
          )
        })}
      </ol>
      {!props.readOnly ? <AddStep place={place} depth={depth} onAdd={props.onAdd} /> : null}
    </div>
  )
}

function AddStep({ place, depth, onAdd }: { place: Place; depth: number; onAdd(place: Place, kind: StepKind): void }) {
  const { t } = useI18n()
  const [kind, setKind] = useState<StepKind>('email')
  const where = place.parentId ? t(`web.sequences.add_in_${place.branch}`, { step: place.parentId }) : t('web.sequences.add_root')
  return (
    <div className="seq-add">
      <SelectField<string> label={t('web.sequences.add_kind', { where })} value={kind} options={ADDABLE.filter((k) => k !== 'branch' || depth < 3).map((k) => ({ value: k, label: t(`web.sequence_step.${k}`) }))} onChange={(v) => setKind(v as StepKind)} />
      <Btn variant="secondary" onPress={() => onAdd(place, kind)}>
        {t('web.sequences.add')}
      </Btn>
    </div>
  )
}

function DurationField({ label, value, onChange, readOnly, errors }: { label: string; value: Duration; onChange(d: Duration): void; readOnly: boolean; errors: string[] }) {
  const { t } = useI18n()
  const num = (v: string) => (/^\d{1,3}$/.test(v) ? Number(v) : 0)
  return (
    <fieldset className="duration">
      <legend>{label}</legend>
      <Field label={t('web.sequences.duration_days')} name={`${label}-days`} inputMode="numeric" value={String(value.days)} isReadOnly={readOnly} onChange={(v) => onChange({ ...value, days: num(v) })} />
      <Field label={t('web.sequences.duration_hours')} name={`${label}-hours`} inputMode="numeric" value={String(value.hours)} isReadOnly={readOnly} onChange={(v) => onChange({ ...value, hours: num(v) })} />
      <Field label={t('web.sequences.duration_minutes')} name={`${label}-minutes`} inputMode="numeric" value={String(value.minutes)} isReadOnly={readOnly} onChange={(v) => onChange({ ...value, minutes: num(v) })} />
      <Errors messages={errors} />
    </fieldset>
  )
}

function StepProperties(props: { step: Step; path: string; readOnly: boolean; onChange(fn: (s: Step) => Step): void; errorAt(f: string): string[]; templates: Schemas['TemplateSummary'][]; forms: Schemas['Form'][]; group: Group | undefined; unsupported: boolean; onGroup(g: Group): void; fieldsMeta: ReturnType<typeof useSegmentFields>['fields']; errors: FieldIssue[] }) {
  const api = useApi()
  const i18n = useI18n()
  const { t } = i18n
  const { step, path, readOnly } = props
  const e = (f: string) => props.errorAt(`${path}.${f}`)
  const versions = useQuery({ queryKey: ['template-versions', step.kind === 'email' ? step.template_id : ''], queryFn: () => api.get<{ items: Schemas['TemplateVersionSummary'][] }>(`/v1/templates/${(step as { template_id: string }).template_id}/versions`), enabled: step.kind === 'email' && !!step.template_id })
  const general = props.errorAt(path)
  switch (step.kind) {
    case 'email':
      return (
        <>
          <SelectField<string> label={t('web.sequences.template')} value={step.template_id} isDisabled={readOnly} options={[{ value: '', label: t('web.sequences.choose_template') }, ...props.templates.filter((x) => x.status === 'active').map((x) => ({ value: x.id, label: x.name }))]} onChange={(v) => props.onChange((s) => ({ ...s, template_id: v, template_version: null }) as Step)} />
          <Errors messages={e('template_id')} />
          <SelectField<string> label={t('web.sequences.template_version')} description={t('web.sequences.template_version_hint')} value={step.template_version === null ? '' : String(step.template_version)} isDisabled={readOnly || !step.template_id} options={[{ value: '', label: t('web.sequences.current_version') }, ...(versions.data?.items ?? []).map((v) => ({ value: String(v.version), label: t('web.sequences.version_n', { version: v.version, at: i18n.date(v.created_at) }) }))]} onChange={(v) => props.onChange((s) => ({ ...s, template_version: v ? Number(v) : null }) as Step)} />
          <Errors messages={e('template_version')} />
          <SelectField<string> label={t('web.sequences.reply_to')} value={step.reply_to} isDisabled={readOnly} options={(['owner', 'none'] as const).map((v) => ({ value: v, label: t(`web.sequence_reply_to.${v}`) }))} onChange={(v) => props.onChange((s) => ({ ...s, reply_to: v }) as Step)} />
          <p className="hint">{t('web.sequences.email_hint')}</p>
        </>
      )
    case 'wait':
      return <DurationField label={t('web.sequences.wait_for')} value={step.duration} readOnly={readOnly} errors={e('duration')} onChange={(d) => props.onChange((s) => ({ ...s, duration: d }) as Step)} />
    case 'wait_event':
      return (
        <>
          <SelectField<string>
            label={t('web.sequences.event')}
            value={step.event}
            isDisabled={readOnly}
            options={(['crm_reply', 'lead_status', 'form_submitted'] as const).map((v) => ({ value: v, label: t(`web.sequence_event.${v}`) }))}
            onChange={(v) => props.onChange((s) => {
              const base = { id: s.id, kind: 'wait_event' as const, event: v as 'crm_reply', timeout: (s as { timeout: Duration }).timeout, on_timeout: (s as { on_timeout: 'continue' }).on_timeout }
              return v === 'lead_status' ? { ...base, event: 'lead_status', lead_statuses: ['qualified'] } : v === 'form_submitted' ? { ...base, event: 'form_submitted', form_id: '' } : base
            })}
          />
          <Errors messages={e('event')} />
          {step.event === 'lead_status' ? <StatusChoice label={t('web.sequences.trigger_statuses')} value={step.lead_statuses ?? []} readOnly={readOnly} onChange={(v) => props.onChange((s) => ({ ...s, lead_statuses: v }) as Step)} /> : null}
          {step.event === 'form_submitted' ? <SelectField<string> label={t('web.sequences.form')} value={step.form_id ?? ''} isDisabled={readOnly} options={[{ value: '', label: t('web.sequences.choose_form') }, ...props.forms.map((x) => ({ value: x.id, label: x.name }))]} onChange={(v) => props.onChange((s) => ({ ...s, form_id: v }) as Step)} /> : null}
          <Errors messages={[...e('lead_statuses'), ...e('form_id')]} />
          <DurationField label={t('web.sequences.timeout')} value={step.timeout} readOnly={readOnly} errors={e('timeout')} onChange={(d) => props.onChange((s) => ({ ...s, timeout: d }) as Step)} />
          <SelectField<string> label={t('web.sequences.on_timeout')} value={step.on_timeout} isDisabled={readOnly} options={(['continue', 'exit'] as const).map((v) => ({ value: v, label: t(`web.sequence_on_timeout.${v}`) }))} onChange={(v) => props.onChange((s) => ({ ...s, on_timeout: v }) as Step)} />
        </>
      )
    case 'branch':
      if (props.unsupported || !props.group) return <p className="alert">{t('web.sequences.condition_unsupported')}</p>
      return (
        <>
          <p className="hint">{t('web.sequences.branch_hint')}</p>
          <ConditionEditor legend={t('web.sequences.condition')} value={props.group} fields={props.fieldsMeta} onChange={props.onGroup} {...(() => {
            const b = errorsByItem(props.group!, props.errors, `${path}.condition`)
            return { errors: b.items, general: b.general }
          })()} readOnly={readOnly} />
        </>
      )
    case 'crm_task':
      return (
        <>
          <Errors messages={general} />
          <Field label={t('web.sequences.task_title')} name="task-title" value={step.title} isReadOnly={readOnly} onChange={(v) => props.onChange((s) => ({ ...s, title: v }) as Step)} description={t('web.sequences.task_hint')} {...(e('title').length ? { error: e('title').join(' ') } : {})} />
          <DurationField label={t('web.sequences.due_in')} value={step.due_in} readOnly={readOnly} errors={e('due_in')} onChange={(d) => props.onChange((s) => ({ ...s, due_in: d }) as Step)} />
        </>
      )
    case 'crm_activity':
      return (
        <>
          <Errors messages={general} />
          <Field label={t('web.sequences.note_subject')} name="note-subject" value={step.subject} isReadOnly={readOnly} onChange={(v) => props.onChange((s) => ({ ...s, subject: v }) as Step)} description={t('web.sequences.note_hint')} {...(e('subject').length ? { error: e('subject').join(' ') } : {})} />
        </>
      )
    case 'score':
      return <ScorePoints step={step} readOnly={readOnly} errors={e('points')} general={general} onChange={(points) => props.onChange((s) => ({ ...s, points }) as Step)} />
    case 'exit':
      return <p className="hint">{t('web.sequences.exit_step_hint')}</p>
  }
}

// Body kroku zápisu skóre (ADR-315). Text pole drží rozepsanou hodnotu, do definice jde číslo nebo NaN pro kontrolu.
function ScorePoints({ step, readOnly, errors, general, onChange }: { step: Extract<Step, { kind: 'score' }>; readOnly: boolean; errors: string[]; general: string[]; onChange(points: number): void }) {
  const { t } = useI18n()
  const [text, setText] = useState(Number.isFinite(step.points) ? String(step.points) : '')
  return (
    <>
      <Errors messages={general} />
      <Field label={t('web.sequences.score_points')} name="score-points" inputMode="numeric" value={text} isReadOnly={readOnly} description={t('web.sequences.score_hint')} onChange={(v) => {
        setText(v)
        onChange(parsePoints(v))
      }} {...(errors.length ? { error: errors.join(' ') } : {})} />
    </>
  )
}

function Versions({ sequence, canWrite, onLoad }: { sequence: Sequence; canWrite: boolean; onLoad(d: Definition): void }) {
  const api = useApi()
  const i18n = useI18n()
  const { t } = i18n
  const q = useQuery({ queryKey: ['sequence-versions', sequence.id], queryFn: () => api.get<{ items: Schemas['SequenceVersionSummary'][] }>(`/v1/sequences/${sequence.id}/versions`) })
  const loadVersion = useMutation({ mutationFn: (v: number) => api.get<Schemas['SequenceVersion']>(`/v1/sequences/${sequence.id}/versions/${v}`), onSuccess: (v) => onLoad(v.definition as Definition) })
  return (
    <section className="panel" aria-labelledby="sequence-versions">
      <h2 id="sequence-versions">{t('web.sequences.versions')}</h2>
      <p className="hint">{t('web.sequences.versions_hint')}</p>
      <ProblemAlert error={q.error ?? loadVersion.error} />
      {!q.data?.items.length ? (
        <p className="empty">{t('web.sequences.no_versions')}</p>
      ) : (
        <div className="table-wrap" role="region" tabIndex={0} aria-label={t('web.sequences.versions_table')}>
          <table>
            <thead>
              <tr>
                <th scope="col">{t('web.sequences.version')}</th>
                <th scope="col">{t('web.sequences.published_at')}</th>
                <th scope="col">{t('web.sequences.runs_active')}</th>
                <th scope="col">{t('web.sequences.runs_finished')}</th>
                {canWrite ? <th scope="col">{t('web.sequences.actions')}</th> : null}
              </tr>
            </thead>
            <tbody>
              {q.data.items.map((v) => (
                <tr key={v.version}>
                  <td>{i18n.number(v.version)}</td>
                  <td>{i18n.dateTime(v.published_at)}</td>
                  <td>{i18n.number(v.runs.active)}</td>
                  <td>{i18n.number(v.runs.completed + v.runs.stopped)}</td>
                  {canWrite ? (
                    <td>
                      <Btn variant="secondary" onPress={() => loadVersion.mutate(v.version)}>
                        {t('web.sequences.load_version', { version: v.version })}
                      </Btn>
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}

const OUTCOMES = ['queued', 'sent', 'skipped', 'failed', 'done', 'then', 'else', 'event', 'timeout'] as const

// Historie běhů jen s počty a stavy bez odběratelů (ADR-305).
function History({ sequence, def, summary }: { sequence: Sequence; def: Definition; summary(s: Step): string }) {
  const api = useApi()
  const i18n = useI18n()
  const { t } = i18n
  const [version, setVersion] = useState<number | null>(null)
  const q = useQuery({ queryKey: ['sequence-history', sequence.id, version], queryFn: () => api.get<Schemas['SequenceHistory']>(`/v1/sequences/${sequence.id}/history`, version ? { version } : {}) })
  const steps = new Map(walk(def).map((l) => [l.step.id, l.step]))
  const h = q.data
  return (
    <section className="panel" aria-labelledby="sequence-history">
      <h2 id="sequence-history">{t('web.sequences.history')}</h2>
      <p className="hint">{t('web.sequences.history_hint')}</p>
      {sequence.published_version ? <SelectField<number> label={t('web.sequences.history_version')} value={version ?? 0} options={[{ value: 0, label: t('web.sequences.all_versions') }, ...Array.from({ length: sequence.published_version }, (_, i) => ({ value: i + 1, label: t('web.sequences.version_only', { version: i + 1 }) }))]} onChange={(v) => setVersion(v || null)} /> : null}
      <ProblemAlert error={q.error} />
      {h ? (
        <>
          <dl className="stats">
            {(['active', 'completed', 'stopped'] as const).map((k) => (
              <div key={k}>
                <dt>{t(`web.sequence_run_status.${k}`)}</dt>
                <dd>{i18n.number(h.runs[k])}</dd>
              </div>
            ))}
          </dl>
          <h3>{t('web.sequences.exit_reasons')}</h3>
          {Object.keys(h.exit_reasons).length ? (
            <dl className="stats">
              {Object.entries(h.exit_reasons).map(([k, v]) => (
                <div key={k}>
                  <dt>{t(`web.sequence_exit.${k}`)}</dt>
                  <dd>{i18n.number(v)}</dd>
                </div>
              ))}
            </dl>
          ) : (
            <p className="empty">{t('web.sequences.no_runs')}</p>
          )}
          <h3>{t('web.sequences.by_step')}</h3>
          <div className="table-wrap" role="region" tabIndex={0} aria-label={t('web.sequences.by_step')}>
            <table>
              <thead>
                <tr>
                  <th scope="col">{t('web.sequences.step')}</th>
                  <th scope="col">{t('web.sequences.waiting')}</th>
                  <th scope="col">{t('web.sequences.outcomes')}</th>
                </tr>
              </thead>
              <tbody>
                {h.steps.map((s) => {
                  const st = steps.get(s.step_id)
                  const parts = OUTCOMES.filter((o) => s.outcomes[o]).map((o) => t('web.sequences.outcome_count', { outcome: t(`web.sequence_outcome.${o}`), value: i18n.number(s.outcomes[o]!) }))
                  return (
                    <tr key={s.step_id}>
                      <th scope="row">{st ? t('web.sequences.step_label', { step: s.step_id, kind: t(`web.sequence_step.${st.kind}`), summary: summary(st) }) : s.step_id}</th>
                      <td>{i18n.number(s.waiting)}</td>
                      <td>{parts.length ? i18n.list(parts) : t('web.common.none')}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </>
      ) : null}
    </section>
  )
}
