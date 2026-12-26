import { useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { useNavigate, useParams, useSearchParams } from 'react-router'
import { Button, Checkbox, FieldError, Input, Label, Radio, RadioGroup, TextField } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { Report, ReportCatalog, ReportEntity, ReportResult } from '../../api/types'
import { useI18n } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { SubmitButton } from '../../components/SubmitButton'
import ui from '../../components/ui.module.css'
import { Choice, ItemRow, TextInput } from './controls'
import { FilterRow } from './FilterRow'
import { entityLabel, fieldLabel, useReportCatalog } from './labels'
import {
  MAX_AGGREGATES,
  MAX_COLUMNS,
  MAX_FILTERS,
  MAX_GROUPINGS,
  MAX_SORT,
  displayOptions,
  emptyDraft,
  entityOf,
  fieldOf,
  fromDefinition,
  isDated,
  toDefinition,
  usesMoney,
  validateDraft,
  withEntity,
  withKind,
  type CatalogEntity,
  type Draft,
  type Fn,
  type Period,
  type ShownErrors,
} from './model'
import { ReportResultView } from './ReportResultView'
import { SaveReportDialog, canManage } from './SaveReportDialog'
import styles from './Reports.module.css'

const PERIODS: Period[] = ['day', 'week', 'month', 'quarter', 'year']
const FNS: Fn[] = ['count', 'sum', 'avg', 'min', 'max']
const ANY_PERIOD = 'all'

// Obrazovka nového reportu (/reports/new) a úpravy uloženého (/reports/:id/edit). Úprava jen pro toho, kdo report smí
// měnit (ADR-184), ostatním zůstane spuštění. Náhled i uložení vyžadují crm:reports:write.
export function ReportEditorPage() {
  const { id } = useParams()
  const api = useApi()
  const { t } = useI18n()
  const session = useSession()
  const catalog = useReportCatalog()
  const report = useQuery({ queryKey: ['reports', 'detail', id], enabled: !!id, queryFn: () => api.get<Report>(`/v1/reports/${id}`) })
  const denied = (
    <div role="alert" className={ui.alert}>
      <strong>{t('error.forbidden')}</strong>
    </div>
  )
  if (!session.can('crm:reports:write')) return denied
  if (catalog.error || report.error) return <ProblemAlert error={catalog.error ?? report.error} />
  if (!catalog.data || (id && !report.data)) return <Skeleton lines={6} label={t('common.loading')} />
  if (report.data && !canManage(session, report.data)) return denied
  return <ReportEditor key={`${id ?? 'new'}:${report.data?.version ?? 0}`} catalog={catalog.data} report={report.data ?? null} onReload={() => void report.refetch()} />
}

function ReportEditor({ catalog, report, onReload }: { catalog: ReportCatalog; report: Report | null; onReload(): void }) {
  const i18n = useI18n()
  const { t } = i18n
  const api = useApi()
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const parse = (s: string) => i18n.parseDecimal(s, { negative: true, maxFraction: 6 })
  const [draft, setDraft] = useState<Draft>(() => {
    if (report) return fromDefinition(report.definition, catalog, (v) => i18n.decimalInput(v))
    const wanted = params.get('entity') as ReportEntity | null
    const entity = (entityOf(catalog, wanted)?.entity ?? catalog.entities[0]?.entity) as ReportEntity | undefined
    return entity ? withEntity(emptyDraft(), entity, catalog) : emptyDraft()
  })
  const [shown, setShown] = useState<ShownErrors>({})
  const [saving, setSaving] = useState<null | 'save' | 'new'>(null)
  const entity = entityOf(catalog, draft.entity)
  const update = (next: Draft) => {
    setDraft(next)
    // Opravená chyba zmizí hned, ostatní zůstanou do dalšího pokusu.
    if (Object.keys(shown).length) setShown(validateDraft(next, catalog, parse, { saved: false, maxRows: catalog.limits.max_rows }))
  }
  const preview = useMutation({
    mutationFn: async () => (await api.versioned<ReportResult>('POST', '/v1/reports/preview', { body: { definition: toDefinition(draft, catalog, parse) } })).body,
    onError: (e) => {
      if (e instanceof ApiError && e.status === 422) setShown(e.fieldErrors())
    },
  })
  const check = (saved: boolean) => {
    const errors = validateDraft(draft, catalog, parse, { saved, maxRows: catalog.limits.max_rows })
    setShown(errors)
    return Object.keys(errors).length === 0
  }
  const err = (path: string) => {
    const e = shown[path]
    return e === undefined ? null : typeof e === 'string' ? e : t(e.key, e.params)
  }
  const title = report ? t('reports.edit_title', { name: report.name }) : t('reports.new_title')
  return (
    <section aria-labelledby="report-editor-title">
      <div className={ui.toolbar}>
        <h1 id="report-editor-title" className={styles.heading}>
          {title}
        </h1>
        <div className={ui.rowActions}>
          <SubmitButton className={ui.button} isDisabled={preview.isPending} onPress={() => check(false) && preview.mutate()}>
            {t('reports.preview')}
          </SubmitButton>
          <SubmitButton className={`${ui.button} ${ui.primary}`} onPress={() => check(true) && setSaving('save')}>
            {report ? t('reports.save_changes') : t('reports.save')}
          </SubmitButton>
          {report ? (
            <SubmitButton className={ui.button} onPress={() => check(true) && setSaving('new')}>
              {t('reports.save_as_new')}
            </SubmitButton>
          ) : null}
          <Button className={ui.button} onPress={() => void navigate(report ? `/reports/${report.id}` : '/reports')}>
            {t('common.cancel')}
          </Button>
        </div>
      </div>
      {Object.keys(shown).length ? (
        <p role="alert" className={ui.alert}>
          {t('reports.fix_errors', { count: Object.keys(shown).length })}
        </p>
      ) : null}
      <div className={styles.layout}>
        <div className={styles.panel}>
          <BasicsSection catalog={catalog} draft={draft} locked={!!report} onChange={update} err={err} />
          {entity ? (
            <>
              {draft.kind === 'tabular' ? <ColumnsSection entity={entity} draft={draft} onChange={update} err={err} /> : <GroupingsSection entity={entity} draft={draft} onChange={update} err={err} />}
              <AggregatesSection entity={entity} draft={draft} onChange={update} err={err} />
              <DisplaySection entity={entity} draft={draft} onChange={update} err={err} />
              <fieldset className={styles.section}>
                <legend>{t('reports.section_filters')}</legend>
                <p className={ui.hint}>{t('reports.filters_hint')}</p>
                {draft.filters.map((f, i) => (
                  <FilterRow
                    key={i}
                    catalog={catalog}
                    entity={entity}
                    filter={f}
                    index={i}
                    errors={shown}
                    onChange={(nf) => update({ ...draft, filters: draft.filters.map((x, j) => (j === i ? nf : x)) })}
                    onRemove={() => update({ ...draft, filters: draft.filters.filter((_, j) => j !== i) })}
                  />
                ))}
                {draft.filters.length < MAX_FILTERS ? (
                  <Button className={ui.button} onPress={() => update({ ...draft, filters: [...draft.filters, { field: '', refField: null, operator: null, value: undefined }] })}>
                    {t('reports.add_filter')}
                  </Button>
                ) : null}
              </fieldset>
              <PeriodSection entity={entity} draft={draft} onChange={update} err={err} />
              <SortSection entity={entity} draft={draft} onChange={update} err={err} />
              <OptionsSection entity={entity} draft={draft} max={catalog.limits.max_rows} onChange={update} err={err} />
            </>
          ) : null}
        </div>
        <div className={styles.panel} aria-live="polite">
          <ProblemAlert error={preview.error} listErrors />
          {preview.isPending ? <Skeleton lines={6} label={t('reports.running')} /> : null}
          {preview.data && !preview.isPending ? (
            <ReportResultView result={preview.data} caption={t('reports.preview_caption', { entity: entityLabel(t, preview.data.entity) })} display={draft.display ?? undefined} />
          ) : !preview.isPending && !preview.error ? (
            <p className={styles.muted}>{t('reports.preview_hint')}</p>
          ) : null}
        </div>
      </div>
      {saving ? (
        <SaveReportDialog
          report={report}
          asNew={saving === 'new'}
          definition={toDefinition(draft, catalog, parse)}
          onClose={() => setSaving(null)}
          onSaved={(r) => void navigate(`/reports/${r.id}`)}
          onReload={onReload}
        />
      ) : null}
    </section>
  )
}

type SectionProps = { entity: CatalogEntity; draft: Draft; onChange(d: Draft): void; err(path: string): string | null }

function BasicsSection({ catalog, draft, locked, onChange, err }: { catalog: ReportCatalog; draft: Draft; locked: boolean; onChange(d: Draft): void; err(path: string): string | null }) {
  const { t } = useI18n()
  return (
    <fieldset className={styles.section}>
      <legend>{t('reports.section_basics')}</legend>
      <Choice
        label={t('reports.entity_label')}
        value={draft.entity}
        isDisabled={locked}
        onChange={(e) => onChange(withEntity(draft, e as ReportEntity, catalog))}
        options={catalog.entities.map((e) => ({ id: e.entity, label: entityLabel(t, e.entity) }))}
        error={err('definition.entity')}
      />
      {locked ? <p className={ui.hint}>{t('reports.entity_locked')}</p> : null}
      <RadioGroup className={ui.field} value={draft.kind} onChange={(k) => onChange(withKind(draft, k as Draft['kind'], catalog))}>
        <Label>{t('reports.kind_label')}</Label>
        <Radio value="summary" className={ui.radio}>
          {t('reports.kind', { kind: 'summary' })}
        </Radio>
        <Radio value="tabular" className={ui.radio}>
          {t('reports.kind', { kind: 'tabular' })}
        </Radio>
      </RadioGroup>
    </fieldset>
  )
}

function ColumnsSection({ entity, draft, onChange, err }: SectionProps) {
  const { t } = useI18n()
  const label = (k: string) => fieldLabel(t, entity.entity, k)
  const move = (i: number, by: number) => {
    const next = [...draft.columns]
    const [c] = next.splice(i, 1)
    next.splice(i + by, 0, c!)
    onChange({ ...draft, columns: next })
  }
  const rest = entity.fields.filter((f) => !draft.columns.includes(f.key))
  return (
    <fieldset className={styles.section}>
      <legend>{t('reports.section_columns')}</legend>
      <ul className={styles.chosen}>
        {draft.columns.map((c, i) => (
          <li key={c}>
            <span>{label(c)}</span>
            <span className={ui.rowActions}>
              <Button className={ui.button} isDisabled={i === 0} onPress={() => move(i, -1)} aria-label={t('reports.move_up', { name: label(c) })}>
                ↑
              </Button>
              <Button className={ui.button} isDisabled={i === draft.columns.length - 1} onPress={() => move(i, 1)} aria-label={t('reports.move_down', { name: label(c) })}>
                ↓
              </Button>
              <Button className={ui.button} onPress={() => onChange({ ...draft, columns: draft.columns.filter((x) => x !== c), sort: draft.sort.filter((s) => !('field' in s.by && s.by.field === c)) })} aria-label={t('reports.remove_named', { name: label(c) })}>
                {t('reports.remove')}
              </Button>
            </span>
          </li>
        ))}
      </ul>
      {err('definition.columns') ? <p className={styles.error}>{err('definition.columns')}</p> : null}
      {draft.columns.length < MAX_COLUMNS && rest.length ? (
        <Choice label={t('reports.add_column')} value={null} onChange={(k) => onChange({ ...draft, columns: [...draft.columns, k] })} options={rest.map((f) => ({ id: f.key, label: label(f.key) }))} />
      ) : null}
    </fieldset>
  )
}

function GroupingsSection({ entity, draft, onChange, err }: SectionProps) {
  const { t } = useI18n()
  const groupable = entity.fields.filter((f) => f.groupable)
  const set = (i: number, g: Draft['groupings'][number]) => onChange({ ...draft, groupings: draft.groupings.map((x, j) => (j === i ? g : x)), sort: [] })
  return (
    <fieldset className={styles.section}>
      <legend>{t('reports.section_groupings')}</legend>
      <p className={ui.hint}>{t('reports.groupings_hint')}</p>
      {draft.groupings.map((g, i) => {
        const f = fieldOf(entity, g.field)
        return (
          <ItemRow key={i} error={err(`definition.groupings.${i}`)}>
            <Choice
              label={t('reports.grouping_level', { level: i + 1 })}
              className={styles.grow}
              value={g.field || null}
              onChange={(k) => set(i, { field: k, period: isDated(fieldOf(entity, k)) ? 'month' : null })}
              options={groupable.map((x) => ({ id: x.key, label: fieldLabel(t, entity.entity, x.key) }))}
              error={err(`definition.groupings.${i}.field`)}
            />
            {isDated(f) ? <Choice label={t('reports.period_label')} value={g.period} onChange={(p) => set(i, { ...g, period: p as Period })} options={PERIODS.map((p) => ({ id: p, label: t('reports.period_unit', { unit: p }) }))} error={err(`definition.groupings.${i}.period`)} /> : null}
            <Button className={ui.button} onPress={() => onChange({ ...draft, groupings: draft.groupings.filter((_, j) => j !== i), sort: [] })} aria-label={t('reports.remove_named', { name: g.field ? fieldLabel(t, entity.entity, g.field) : t('reports.grouping_level', { level: i + 1 }) })}>
              {t('reports.remove')}
            </Button>
          </ItemRow>
        )
      })}
      {draft.groupings.length < MAX_GROUPINGS ? (
        <Button className={ui.button} onPress={() => onChange({ ...draft, groupings: [...draft.groupings, { field: groupable[0]?.key ?? '', period: isDated(groupable[0]) ? 'month' : null }] })}>
          {t('reports.add_grouping')}
        </Button>
      ) : null}
    </fieldset>
  )
}

function AggregatesSection({ entity, draft, onChange, err }: SectionProps) {
  const { t } = useI18n()
  const fieldsFor = (fn: Fn) => entity.fields.filter((f) => (f.aggregations as string[]).includes(fn))
  const set = (i: number, a: Draft['aggregates'][number]) => onChange({ ...draft, aggregates: draft.aggregates.map((x, j) => (j === i ? a : x)) })
  const name = (a: Draft['aggregates'][number]) => (a.function === 'count' ? t('reports.fn_count') : t('reports.column_aggregate', { function: a.function, field: a.field ? fieldLabel(t, entity.entity, a.field) : '' }))
  return (
    <fieldset className={styles.section}>
      <legend>{draft.kind === 'tabular' ? t('reports.section_totals') : t('reports.section_aggregates')}</legend>
      {err('definition.aggregates') ? <p className={styles.error}>{err('definition.aggregates')}</p> : null}
      {draft.aggregates.map((a, i) => (
        <ItemRow key={i}>
          <Choice
            label={t('reports.aggregate_function')}
            value={a.function}
            onChange={(k) => {
              const fn = k as Fn
              const keep = a.field && fieldsFor(fn).some((f) => f.key === a.field)
              set(i, { function: fn, field: fn === 'count' ? null : keep ? a.field : (fieldsFor(fn)[0]?.key ?? null) })
            }}
            options={FNS.filter((fn) => fn === 'count' || fieldsFor(fn).length).map((fn) => ({ id: fn, label: t('reports.fn', { function: fn }) }))}
            error={err(`definition.aggregates.${i}.function`)}
          />
          {a.function !== 'count' ? <Choice label={t('reports.aggregate_field')} className={styles.grow} value={a.field} onChange={(k) => set(i, { ...a, field: k })} options={fieldsFor(a.function).map((f) => ({ id: f.key, label: fieldLabel(t, entity.entity, f.key) }))} error={err(`definition.aggregates.${i}.field`)} /> : null}
          <Button className={ui.button} onPress={() => onChange({ ...draft, aggregates: draft.aggregates.filter((_, j) => j !== i), sort: draft.sort.filter((s) => !('aggregate' in s.by)) })} aria-label={t('reports.remove_named', { name: name(a) })}>
            {t('reports.remove')}
          </Button>
        </ItemRow>
      ))}
      {draft.aggregates.length < MAX_AGGREGATES ? (
        <Button className={ui.button} onPress={() => onChange({ ...draft, aggregates: [...draft.aggregates, { function: 'count', field: null }] })}>
          {t('reports.add_aggregate')}
        </Button>
      ) : null}
    </fieldset>
  )
}

// Zobrazení výsledku jako součást definice (ADR-189). Nabízí jen grafy, které tvar souhrnu dovolí, ostatní pravidla
// hlídá validace se stejnými cestami chyb jako API.
function DisplaySection({ entity, draft, onChange, err }: SectionProps) {
  const { t } = useI18n()
  const options = displayOptions(draft)
  const d = draft.display ?? { type: 'table' as const }
  type Display = NonNullable<Draft['display']>
  // Volby, které k novému typu nepatří (skládání, srovnání), se při změně typu odeberou.
  const set = (next: Partial<Display>, drop: (keyof Display)[] = []) => {
    const merged: Display = { ...d, ...next }
    for (const k of drop) delete merged[k]
    onChange({ ...draft, display: merged.type === 'table' ? null : merged })
  }
  const name = (a: Draft['aggregates'][number]) => (a.function === 'count' ? t('reports.fn_count') : t('reports.column_aggregate', { function: a.function, field: a.field ? fieldLabel(t, entity.entity, a.field) : '' }))
  return (
    <fieldset className={styles.section}>
      <legend>{t('reports.section_display')}</legend>
      <Choice
        label={t('reports.display_type_label')}
        value={d.type}
        onChange={(k) => set({ type: k as Display['type'] }, [...(k !== 'bar' ? (['stacked'] as const) : []), ...(k !== 'metric' ? (['compare'] as const) : [])])}
        options={[...new Set([...options, d.type])].map((o) => ({ id: o, label: t('reports.display_type', { type: o }) }))}
        error={err('definition.display.type')}
      />
      {d.type !== 'table' && draft.aggregates.length > 1 ? (
        <Choice label={t('reports.display_aggregate')} value={String(d.aggregate ?? 0)} onChange={(k) => set({ aggregate: Number(k) })} options={draft.aggregates.map((a, i) => ({ id: String(i), label: name(a) }))} error={err('definition.display.aggregate')} />
      ) : null}
      {d.type === 'bar' && draft.groupings.length === 2 ? (
        <Checkbox className={ui.checkbox} isSelected={!!d.stacked} onChange={(v) => (v ? set({ stacked: true }) : set({}, ['stacked']))}>
          {t('reports.display_stacked')}
        </Checkbox>
      ) : null}
      {d.type === 'metric' ? (
        <Checkbox className={ui.checkbox} isSelected={d.compare === 'previous_period'} onChange={(v) => (v ? set({ compare: 'previous_period' }) : set({}, ['compare']))}>
          {t('reports.display_compare')}
        </Checkbox>
      ) : null}
      {err('definition.display.stacked') ? <p className={styles.error}>{err('definition.display.stacked')}</p> : null}
      <p className={ui.hint}>{t('reports.display_hint', { type: d.type })}</p>
    </fieldset>
  )
}

// Období jako filtr nad polem data (in_period v pásmu firmy): relativní, takže uložený report ukazuje vždy aktuální měsíc,
// nebo pevné od a do (ADR-195).
const FIXED_PERIOD = 'fixed'
function PeriodSection({ entity, draft, onChange, err }: SectionProps) {
  const { t } = useI18n()
  const dated = entity.fields.filter((f) => isDated(f) && (f.operators as string[]).includes('in_period'))
  if (!dated.length) return null
  const p = draft.period
  const index = draft.filters.length
  return (
    <fieldset className={styles.section}>
      <legend>{t('reports.section_period')}</legend>
      <div className={styles.inline}>
        <Choice
          label={t('reports.period_field')}
          className={styles.grow}
          value={p?.field ?? ANY_PERIOD}
          onChange={(k) => onChange({ ...draft, period: k === ANY_PERIOD ? null : { field: k, unit: p?.unit ?? 'month', offset: p?.offset ?? 0 } })}
          options={[{ id: ANY_PERIOD, label: t('reports.period_any') }, ...dated.map((f) => ({ id: f.key, label: fieldLabel(t, entity.entity, f.key) }))]}
          error={err(`definition.filters.${index}.field`)}
        />
        {p ? (
          <Choice
            label={t('reports.period_label')}
            className={styles.grow}
            value={p.range ? FIXED_PERIOD : `${p.unit}:${p.offset}`}
            onChange={(k) => {
              if (k === FIXED_PERIOD) return onChange({ ...draft, period: { ...p, range: p.range ?? { from: '', to: '' } } })
              const [unit, offset] = k.split(':')
              onChange({ ...draft, period: { field: p.field, unit: unit as Period, offset: Number(offset), range: null } })
            }}
            options={[...PERIODS.flatMap((u) => [0, -1, 1].map((o) => ({ id: `${u}:${o}`, label: t('reports.relative_period', { unit: u, offset: o < 0 ? 'previous' : o > 0 ? 'next' : 'current' }) }))), { id: FIXED_PERIOD, label: t('dashboards.filter_fixed') }]}
            error={p.range ? null : err(`definition.filters.${index}.value`)}
          />
        ) : null}
      </div>
      {p?.range ? (
        // Pevné období od a do (ADR-195): kalendářní dny, které se podle pásma neposouvají.
        <div className={styles.inline}>
          <TextField type="date" className={`${ui.field} ${styles.grow}`} value={p.range.from} onChange={(from) => onChange({ ...draft, period: { ...p, range: { ...p.range!, from } } })} isInvalid={!!err(`definition.filters.${index}.value`)}>
            <Label>{t('dashboards.filter_from')}</Label>
            <Input />
          </TextField>
          <TextField type="date" className={`${ui.field} ${styles.grow}`} value={p.range.to} onChange={(to) => onChange({ ...draft, period: { ...p, range: { ...p.range!, to } } })} isInvalid={!!err(`definition.filters.${index}.value`)}>
            <Label>{t('dashboards.filter_to')}</Label>
            <Input />
            <FieldError className={ui.fieldError}>{err(`definition.filters.${index}.value`)}</FieldError>
          </TextField>
        </div>
      ) : null}
      <p className={ui.hint}>{t('reports.period_hint')}</p>
    </fieldset>
  )
}

function SortSection({ entity, draft, onChange, err }: SectionProps) {
  const { t } = useI18n()
  const label = (k: string) => fieldLabel(t, entity.entity, k)
  const options =
    draft.kind === 'tabular'
      ? draft.columns.map((c) => ({ id: `f:${c}`, label: label(c) }))
      : [
          ...draft.groupings.filter((g) => g.field).map((g) => ({ id: `f:${g.field}`, label: label(g.field) })),
          ...draft.aggregates.map((a, i) => ({ id: `a:${i}`, label: a.function === 'count' ? t('reports.fn_count') : t('reports.column_aggregate', { function: a.function, field: a.field ? label(a.field) : '' }) })),
        ]
  if (!options.length) return null
  const idOf = (s: Draft['sort'][number]) => ('field' in s.by ? `f:${s.by.field}` : `a:${s.by.aggregate}`)
  const byOf = (id: string): Draft['sort'][number]['by'] => (id.startsWith('f:') ? { field: id.slice(2) } : { aggregate: Number(id.slice(2)) })
  const set = (i: number, s: Draft['sort'][number]) => onChange({ ...draft, sort: draft.sort.map((x, j) => (j === i ? s : x)) })
  return (
    <fieldset className={styles.section}>
      <legend>{t('reports.section_sort')}</legend>
      {draft.sort.map((s, i) => (
        <ItemRow key={i}>
          <Choice label={t('reports.sort_by')} className={styles.grow} value={idOf(s)} onChange={(k) => set(i, { ...s, by: byOf(k) })} options={options} error={err(`definition.sort.${i}.field`) ?? err(`definition.sort.${i}.aggregate`)} />
          <Choice label={t('reports.sort_direction')} value={s.direction} onChange={(k) => set(i, { ...s, direction: k as 'asc' | 'desc' })} options={(['asc', 'desc'] as const).map((d) => ({ id: d, label: t('reports.direction', { direction: d }) }))} />
          <Button className={ui.button} onPress={() => onChange({ ...draft, sort: draft.sort.filter((_, j) => j !== i) })} aria-label={t('reports.remove_named', { name: options.find((o) => o.id === idOf(s))?.label ?? '' })}>
            {t('reports.remove')}
          </Button>
        </ItemRow>
      ))}
      {draft.sort.length < MAX_SORT ? (
        <Button className={ui.button} onPress={() => onChange({ ...draft, sort: [...draft.sort, { by: byOf(options[0]!.id), direction: 'asc' }] })}>
          {t('reports.add_sort')}
        </Button>
      ) : null}
    </fieldset>
  )
}

function OptionsSection({ entity, draft, max, onChange, err }: SectionProps & { max: number }) {
  const i18n = useI18n()
  const { t } = i18n
  const [text, setText] = useState(draft.limit ? String(draft.limit) : '')
  return (
    <fieldset className={styles.section}>
      <legend>{t('reports.section_options')}</legend>
      <TextInput
        label={t('reports.limit', { max })}
        value={text}
        inputMode="numeric"
        onChange={(s) => {
          setText(s)
          const n = i18n.parseDecimal(s, { maxFraction: 0 })
          onChange({ ...draft, limit: s.trim() === '' ? null : n === null ? Number.NaN : Number(n) })
        }}
        error={err('definition.limit')}
      />
      {usesMoney(draft, entity) ? (
        <RadioGroup className={ui.field} value={draft.currencyMode} onChange={(v) => onChange({ ...draft, currencyMode: v as Draft['currencyMode'] })}>
          <Label>{t('reports.currency_mode_label')}</Label>
          <Radio value="legal_entity" className={ui.radio}>
            {t('reports.currency_mode', { mode: 'legal_entity' })}
          </Radio>
          <Radio value="group" className={ui.radio}>
            {t('reports.currency_mode', { mode: 'group' })}
          </Radio>
        </RadioGroup>
      ) : null}
    </fieldset>
  )
}
