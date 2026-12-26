import { useQuery } from '@tanstack/react-query'
import { Button } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import type { ReasonCode, ReportCatalog, ReportCatalogField, Team } from '../../api/types'
import { useLegalEntities, usePipelines, useReasonCodes, useUsers } from '../../api/hooks'
import { localized, useI18n } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import ui from '../../components/ui.module.css'
import { Choice, ItemRow, MultiChoice, TextInput, type Option, type OptionSection } from './controls'
import { fieldLabel, filterFieldLabel } from './labels'
import { NO_VALUE, entityOf, filterField, isPickable, operatorsFor, refOptions, type CatalogEntity, type FilterDraft, type Operator, type PickableRef, type ShownErrors } from './model'
import { RecordMultiPicker, RecordPicker } from './RecordPicker'
import styles from './Reports.module.css'

const PERIOD_OFFSETS = [-1, 0, 1]
const UNITS = ['day', 'week', 'month', 'quarter', 'year'] as const

// Volby hodnot pro odkazy s číselníkem (fáze, pipeline, důvody, subjekt) a uživatele.
function useRefOptions(field: ReportCatalogField | undefined): Option[] | null {
  const { locale } = useI18n()
  const { can } = useSession()
  const ref = field?.ref ?? ''
  const users = useUsers(field?.type === 'user' && can('crm:users:read'))
  const pipelines = usePipelines(ref === 'stage' || ref === 'pipeline')
  const reasons = useReasonCodes((ref.replace('reason:', '') || 'deal_loss') as ReasonCode['list'], ref.startsWith('reason:'))
  const entities = useLegalEntities()
  if (field?.type === 'user') return users.users.map((u) => ({ id: u.id, label: u.display_name }))
  if (ref === 'stage') return pipelines.pipelines.flatMap((p) => p.stages.map((s) => ({ id: s.id, label: `${localized(p.name, p.name_translations, locale)} › ${localized(s.name, s.name_translations, locale)}` })))
  if (ref === 'pipeline') return pipelines.pipelines.map((p) => ({ id: p.id, label: localized(p.name, p.name_translations, locale) }))
  if (ref.startsWith('reason:')) return reasons.codes.map((c) => ({ id: c.code, label: localized(c.label, c.label_translations, locale) }))
  if (ref === 'legal_entity') return (entities.data?.items ?? []).map((e) => ({ id: e.id, label: e.name }))
  return null
}

function ValueEditor({ entity, field, filter, onChange, error }: { entity: string; field: ReportCatalogField; filter: FilterDraft; onChange(f: FilterDraft): void; error?: string | null }) {
  const i18n = useI18n()
  const { t } = i18n
  const api = useApi()
  const { can } = useSession()
  const op = filter.operator!
  const refOpts = useRefOptions(field)
  const teams = useQuery({ queryKey: ['teams', 'active'], enabled: op === 'in_team' && can('crm:users:read'), queryFn: () => api.get<{ items: Team[] }>('/v1/org/teams') })
  const label = t('reports.filter_value')
  const set = (value: unknown, text?: FilterDraft['text']) => onChange({ ...filter, value, ...(text !== undefined ? { text } : {}) })
  if (NO_VALUE.includes(op)) return null
  if (op === 'in_period') {
    const v = (filter.value ?? { unit: 'month', offset: 0 }) as { unit: string; offset: number }
    return (
      <Choice
        label={label}
        className={styles.grow}
        value={`${v.unit}:${v.offset}`}
        onChange={(k) => {
          const [unit, offset] = k.split(':')
          set({ unit, offset: Number(offset) })
        }}
        options={UNITS.flatMap((u) => PERIOD_OFFSETS.map((o) => ({ id: `${u}:${o}`, label: t('reports.relative_period', { unit: u, offset: o < 0 ? 'previous' : o > 0 ? 'next' : 'current' }) })))}
        error={error ?? null}
      />
    )
  }
  // Konkrétní firma, kontakt, lead nebo obchod hledáním, v definici jen id (ADR-192).
  if (isPickable(field)) {
    const kind = field.ref as PickableRef
    if (op === 'in' || op === 'not_in') return <RecordMultiPicker kind={kind} label={label} value={(filter.value as string[]) ?? []} onChange={(v) => set(v.length ? v : undefined)} error={error ?? null} />
    return <RecordPicker kind={kind} label={label} className={styles.grow} value={typeof filter.value === 'string' ? filter.value : null} onChange={(id) => set(id ?? undefined)} error={error ?? null} />
  }
  if (op === 'in_team') {
    return <Choice label={t('reports.team')} className={styles.grow} value={(filter.value as string) ?? null} onChange={(k) => set(k)} options={(teams.data?.items ?? []).filter((x) => x.status === 'active').map((x) => ({ id: x.id, label: x.name }))} error={error ?? null} />
  }
  const options: Option[] | null = field.type === 'enum' ? (field.values ?? []).map((v) => ({ id: v, label: t(`reports.enum.${entity}.${field.key}`, { value: v }) })) : field.type === 'boolean' ? ['true', 'false'].map((v) => ({ id: v, label: t('reports.bool', { value: v }) })) : refOpts
  if (options) {
    if (op === 'in' || op === 'not_in') return <MultiChoice label={label} value={(filter.value as string[]) ?? []} onChange={(v) => set(v)} options={options} error={error ?? null} />
    return <Choice label={label} className={styles.grow} value={filter.value === undefined || filter.value === null ? null : String(filter.value)} onChange={(k) => set(field.type === 'boolean' ? k === 'true' : k)} options={options} error={error ?? null} />
  }
  const numeric = field.type === 'number' || field.type === 'money'
  const kind = field.type === 'date' ? 'date' : field.type === 'datetime' ? 'datetime-local' : undefined
  // Okamžik se zadává a ukazuje v efektivním pásmu uživatele (ADR-180), do API jde jako ISO 8601 s posunem.
  const toApi = (s: string) => (field.type === 'datetime' ? (s ? i18n.instant(s) : '') : s)
  const fromApi = (v: unknown) => (field.type === 'datetime' && typeof v === 'string' && v ? i18n.zonedInput(v) : typeof v === 'string' ? v : '')
  if (op === 'between') {
    const pair = numeric ? ((Array.isArray(filter.text) ? filter.text : ['', '']) as [string, string]) : ((Array.isArray(filter.value) ? filter.value.map(fromApi) : ['', '']) as [string, string])
    const update = (i: 0 | 1, s: string) => {
      const next: [string, string] = i === 0 ? [s, pair[1]] : [pair[0], s]
      if (numeric) set(undefined, next)
      else set(next.map(toApi))
    }
    return (
      <div className={styles.inline}>
        <TextInput label={t('reports.filter_from')} value={pair[0]} onChange={(s) => update(0, s)} {...(kind ? { type: kind } : {})} {...(numeric ? { inputMode: 'decimal' as const } : {})} error={error ?? null} />
        <TextInput label={t('reports.filter_to')} value={pair[1]} onChange={(s) => update(1, s)} {...(kind ? { type: kind } : {})} {...(numeric ? { inputMode: 'decimal' as const } : {})} />
      </div>
    )
  }
  if (numeric) return <TextInput label={field.type === 'money' ? t('reports.filter_amount') : label} className={styles.grow} value={typeof filter.text === 'string' ? filter.text : ''} onChange={(s) => set(undefined, s)} inputMode="decimal" error={error ?? null} />
  return <TextInput label={label} className={styles.grow} value={fromApi(filter.value)} onChange={(s) => set(toApi(s))} {...(kind ? { type: kind } : {})} error={error ?? null} />
}

// Řádek filtru: pole entity nebo pole přes odkaz (ADR-187), podmínka a hodnota podle typu pole.
export function FilterRow({
  catalog,
  entity,
  filter,
  index,
  errors,
  onChange,
  onRemove,
}: {
  catalog: ReportCatalog | undefined
  entity: CatalogEntity
  filter: FilterDraft
  index: number
  errors: ShownErrors
  onChange(f: FilterDraft): void
  onRemove(): void
}) {
  const { t } = useI18n()
  const path = `definition.filters.${index}`
  const err = (k: string) => {
    const e = errors[`${path}.${k}`]
    return e === undefined ? null : typeof e === 'string' ? e : t(e.key, e.params)
  }
  const field = filterField(catalog, entity, filter)
  const ops = operatorsFor(field, !!filter.refField)
  const sections: OptionSection[] = [
    { id: 'own', title: t('reports.fields_of', { entity: entity.entity }), options: entity.fields.filter((f) => f.key !== 'id' && operatorsFor(f, false).length).map((f) => ({ id: f.key, label: fieldLabel(t, entity.entity, f.key) })) },
    ...refOptions(catalog, entity).map((o) => ({
      id: `via:${o.via.key}`,
      title: t('reports.fields_via', { ref: fieldLabel(t, entity.entity, o.via.key) }),
      options: o.fields.map((f) => ({ id: `${o.via.key}>${f.key}`, label: filterFieldLabel(t, catalog, entity.entity, { field: o.via.key, refField: f.key }) })),
    })),
  ]
  const selected = filter.refField ? `${filter.field}>${filter.refField}` : filter.field || null
  const name = filter.field ? filterFieldLabel(t, catalog, entity.entity, filter) : t('reports.filter_new')
  const targetEntity = filter.refField ? (entityOf(catalog, entity.entity)?.fields.find((f) => f.key === filter.field)?.ref ?? entity.entity) : entity.entity
  return (
    <ItemRow error={err('ref_field')}>
      <Choice
        label={t('reports.filter_field')}
        className={styles.grow}
        value={selected}
        onChange={(k) => {
          const [f, rf] = k.split('>')
          const next = filterField(catalog, entity, { field: f!, refField: rf ?? null })
          const nextOps = operatorsFor(next, !!rf)
          onChange({ field: f!, refField: rf ?? null, operator: (nextOps.includes('eq') ? 'eq' : (nextOps[0] ?? null)) as Operator | null, value: undefined })
        }}
        sections={sections}
        error={err('field')}
      />
      <Choice label={t('reports.filter_operator')} className={styles.grow} value={filter.operator} isDisabled={!field} onChange={(k) => onChange({ ...filter, operator: k as Operator, value: k === 'in_period' ? { unit: 'month', offset: 0 } : undefined, text: '' })} options={ops.map((o) => ({ id: o, label: t('reports.operator', { operator: o }) }))} error={err('operator')} />
      {field && filter.operator ? <ValueEditor entity={targetEntity} field={field} filter={filter} onChange={onChange} error={err('value')} /> : null}
      <Button className={ui.button} onPress={onRemove} aria-label={t('reports.remove_named', { name })}>
        {t('reports.remove')}
      </Button>
    </ItemRow>
  )
}
