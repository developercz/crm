import { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useParams } from 'react-router'
import { DEFAULT_LIMITS } from '@crm/conditions'
import { useApi, useSession } from '../../api/ApiContext'
import { ApiError, type Schemas } from '../../api/client'
import { Btn, Field, Loading, PageHeader, ProblemAlert } from '../../components/ui'
import { useI18n } from '../../i18n/I18n'
import { SelectField } from '../templates/fields'
import { ConditionEditor } from '../conditions/ConditionEditor'
import { check, errorsByItem, fromCondition, newGroup, toCondition, type EditorField, type Group } from '../conditions/conditionModel'

type Segment = Schemas['Segment']
type FieldList = Schemas['SegmentFieldList']

// Pole segmentu z API pro editor a kontrolu podmínky stejným balíčkem jako API (ADR-282).
export function useSegmentFields() {
  const api = useApi()
  const q = useQuery({ queryKey: ['segment-fields'], queryFn: () => api.get<FieldList>('/v1/segment-fields') })
  const fields = useMemo<EditorField[]>(() => (q.data?.items ?? []).map((f) => ({ key: f.key, type: f.type, ...(f.values ? { values: f.values } : {}), group: f.group, label: f.label ?? null, personal: f.personal })), [q.data])
  const limits = useMemo(() => ({ ...DEFAULT_LIMITS, ...(q.data ? { maxNodes: q.data.limits.max_nodes, maxDepth: q.data.limits.max_depth, maxList: q.data.limits.max_list } : {}) }), [q.data])
  return { ...q, fields, limits }
}

// Náhled počtu odběratelů podmínky, jen počty. Spouští se tlačítkem kvůli stropu náhledů (ADR-284).
// fixedPurpose je účel zvolený v průvodci kampaní, náhled pak počítá příjemce právě pro něj.
export function SegmentPreview({ condition, purposes, validate, fixedPurpose }: { condition: () => unknown | null; purposes: Schemas['Purpose'][]; validate(): boolean; fixedPurpose?: string }) {
  const api = useApi()
  const i18n = useI18n()
  const { t } = i18n
  const [chosen, setPurpose] = useState('')
  const purpose = fixedPurpose ?? chosen
  const preview = useMutation({ mutationFn: (body: { condition: unknown; purpose_key?: string }) => api.post<Schemas['SegmentPreview']>('/v1/segment-previews', body) })
  const marketing = purposes.filter((p) => p.type === 'marketing' && p.legal_basis === 'consent' && p.status === 'active')
  const r = preview.data
  return (
    <section className="panel" aria-labelledby="preview-title">
      <h2 id="preview-title">{t('web.segments.preview_title')}</h2>
      {fixedPurpose === undefined ? <SelectField<string> label={t('web.segments.preview_purpose')} value={purpose} options={[{ value: '', label: t('web.segments.preview_no_purpose') }, ...marketing.map((p) => ({ value: p.key, label: p.texts[i18n.locale]?.label ?? Object.values(p.texts)[0]?.label ?? p.key }))]} onChange={setPurpose} /> : null}
      <Btn
        variant="secondary"
        onPress={() => {
          if (!validate()) return
          const c = condition()
          if (c) preview.mutate({ condition: c, ...(purpose ? { purpose_key: purpose } : {}) })
        }}
      >
        {t('web.segments.preview_run')}
      </Btn>
      <ProblemAlert error={preview.error instanceof ApiError && preview.error.problem.errors?.length ? null : preview.error} />
      <div role="status" className="counts">
        {r ? (
          <>
            <p>{t('web.segments.preview_matching', { count: r.matching, value: i18n.number(r.matching) })}</p>
            {r.eligible !== null && r.excluded ? (
              <>
                <p>{t('web.segments.preview_eligible', { count: r.eligible, value: i18n.number(r.eligible) })}</p>
                <p className="hint">{t('web.segments.preview_excluded', { no_consent: i18n.number(r.excluded.no_consent), suppressed: i18n.number(r.excluded.suppressed), locked: i18n.number(r.excluded.locked) })}</p>
              </>
            ) : null}
            <p className="hint">{t('web.segments.preview_at', { at: i18n.dateTime(r.evaluated_at) })}</p>
          </>
        ) : null}
      </div>
    </section>
  )
}

// Editor segmentu (ADR-284, ADR-288). Kontrola podmínky před uložením i před náhledem je stejná funkce jako v API, chyby
// API se ukážou u řádku podle cesty.
export function SegmentEditorPage() {
  const { id } = useParams()
  const api = useApi()
  const session = useSession()
  const i18n = useI18n()
  const { t } = i18n
  const navigate = useNavigate()
  const client = useQueryClient()
  const canWrite = session.can('mk:segments:write')
  const segment = useQuery({ queryKey: ['segment', id], queryFn: () => api.get<Segment>(`/v1/segments/${id}`), enabled: !!id })
  const purposes = useQuery({ queryKey: ['purposes'], queryFn: () => api.get<{ items: Schemas['Purpose'][] }>('/v1/consent-purposes'), enabled: session.can('mk:purposes:read') })
  const meta = useSegmentFields()
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [group, setGroup] = useState<Group | null>(null)
  const [unsupported, setUnsupported] = useState(false)
  const [errors, setErrors] = useState<{ field: string; message: string }[]>([])
  const [notice, setNotice] = useState<string | null>(null)
  const summaryRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (group || !meta.data) return
    if (!id) return setGroup(newGroup())
    if (!segment.data) return
    setName(segment.data.name)
    setDescription(segment.data.description ?? '')
    const g = fromCondition(segment.data.condition as never, meta.fields, { zonedInput: (v) => i18n.zonedInput(v), decimalInput: (v) => i18n.decimalInput(v) })
    if (g) setGroup(g)
    else {
      setUnsupported(true)
      setGroup(newGroup())
    }
  }, [group, id, segment.data, meta.data, meta.fields, i18n])

  const ctx = { parseDecimal: (v: string) => i18n.parseDecimal(v, { negative: true }), instant: (v: string) => i18n.instant(v) }
  const condition = () => (group ? toCondition(group, meta.fields, ctx) : null)
  const validate = () => {
    const c = condition()
    if (!c) return false
    const issues = check(c, meta.fields, t, { limits: meta.limits, list: (x) => i18n.list(x) })
    if (!name.trim()) issues.unshift({ field: 'name', message: t('api.schema.min_length', { limit: 1 }) })
    setErrors(issues)
    if (issues.length) requestAnimationFrame(() => summaryRef.current?.focus())
    return issues.length === 0
  }

  const save = useMutation({
    mutationFn: (body: { name: string; description: string | null; condition: unknown }) => (id ? api.patch<Segment>(`/v1/segments/${id}`, body, { ifMatch: segment.data!.version }) : api.post<Segment>('/v1/segments', body)),
    onSuccess: (s) => {
      client.setQueryData(['segment', s.id], s)
      void client.invalidateQueries({ queryKey: ['segments'] })
      setErrors([])
      setUnsupported(false)
      setNotice(t('web.segments.saved'))
      if (!id) void navigate(`/segments/${s.id}`, { replace: true })
    },
    onError: (e) => {
      if (e instanceof ApiError && e.problem.errors?.length) {
        setErrors(e.problem.errors)
        requestAnimationFrame(() => summaryRef.current?.focus())
      }
    },
  })
  const archive = useMutation({
    mutationFn: (s: Segment) => api.patch<Segment>(`/v1/segments/${s.id}`, { status: s.status === 'active' ? 'archived' : 'active' }, { ifMatch: s.version }),
    onSuccess: (s) => {
      client.setQueryData(['segment', s.id], s)
      void client.invalidateQueries({ queryKey: ['segments'] })
      setNotice(t(s.status === 'active' ? 'web.segments.restored' : 'web.segments.archived'))
    },
  })

  if (id && segment.isPending) return <Loading />
  if (id && segment.error) return <ProblemAlert error={segment.error} />
  if (!group || meta.isPending) return <Loading />
  const byItem = errorsByItem(group, errors)
  const other = errors.filter((e) => !e.field.startsWith('condition'))
  const readOnly = !canWrite

  return (
    <>
      <PageHeader title={id ? (segment.data?.name ?? '') : t('web.segments.new')} />
      <p>
        <Link to="/segments">{t('web.segments.back')}</Link>
      </p>
      <p role="status" className="status">
        {notice}
      </p>
      <ProblemAlert error={meta.error ?? archive.error ?? (save.error instanceof ApiError && save.error.problem.errors?.length ? null : save.error)} />
      <div ref={summaryRef} tabIndex={-1} className={errors.length ? 'alert' : 'sr-only'} role={errors.length ? 'alert' : undefined}>
        {errors.length ? t('web.segments.errors_title', { count: errors.length }) : null}
      </div>
      {unsupported ? <p className="alert">{t('web.segments.unsupported')}</p> : null}
      <form
        onSubmit={(e) => {
          e.preventDefault()
          if (!validate()) return
          save.mutate({ name: name.trim(), description: description.trim() || null, condition: condition() })
        }}
      >
        <Field label={t('web.segments.name')} name="name" value={name} onChange={setName} isRequired isReadOnly={readOnly} {...(other.find((e) => e.field === 'name') ? { error: other.find((e) => e.field === 'name')!.message } : {})} />
        <Field label={t('web.segments.description')} name="description" value={description} onChange={setDescription} multiline isReadOnly={readOnly} />
        <ConditionEditor legend={t('web.segments.condition')} value={group} fields={meta.fields} onChange={setGroup} errors={byItem.items} general={byItem.general} readOnly={readOnly} />
        {canWrite ? (
          <div className="form-actions">
            <Btn type="submit" isDisabled={save.isPending}>
              {t('web.common.save')}
            </Btn>
            {segment.data ? (
              <Btn variant="secondary" onPress={() => archive.mutate(segment.data!)}>
                {t(segment.data.status === 'active' ? 'web.segments.archive' : 'web.segments.restore')}
              </Btn>
            ) : null}
          </div>
        ) : null}
      </form>
      <SegmentPreview condition={condition} purposes={purposes.data?.items ?? []} validate={validate} />
    </>
  )
}
