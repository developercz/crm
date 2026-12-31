import { useId } from 'react'
import { Checkbox, CheckboxGroup, Label } from 'react-aria-components'
import type { Operator } from '@crm/conditions'
import { Btn, Field } from '../../components/ui'
import { useI18n, type I18n } from '../../i18n/I18n'
import { SelectField } from '../templates/fields'
import { newGroup, newRow, NO_VALUE_OPS, operatorsOf, updateItem, type EditorField, type Group, type Mode, type Row } from './conditionModel'

// Editor podmínky segmentu a podmínky zobrazení bloku šablony (ADR-288). Skupina řádků s volbou všechny nebo kterákoli
// a nejvýš jednou úrovní podskupin, chyby u řádku podle cesty jako v API. Nativní výběry a pole formuláře s popisky,
// takže editor jde ovládat klávesnicí i čtečkou a na úzké obrazovce se řádek skládá pod sebe.

export function fieldLabel(i18n: I18n, f: EditorField): string {
  if (f.label) return f.group === 'consent' ? i18n.t('web.segment_field.consent', { purpose: f.label }) : f.label
  const key = `web.segment_field.${f.key}`
  return i18n.has(key) ? i18n.t(key) : f.key
}

function valueLabel(i18n: I18n, f: EditorField, v: string): string {
  if (f.group === 'consent') return i18n.t(`web.state.${v}`)
  if (f.key === 'source') return i18n.t(`web.source.${v}`)
  return v
}

function FieldPicker({ fields, value, onChange, isDisabled, label }: { fields: EditorField[]; value: string; onChange(v: string): void; isDisabled: boolean; label: string }) {
  const i18n = useI18n()
  const id = useId()
  const groups = [...new Set(fields.map((f) => f.group))]
  const known = fields.some((f) => f.key === value)
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <select id={id} value={value} disabled={isDisabled} onChange={(e) => onChange(e.target.value)}>
        <option value="">{i18n.t('web.conditions.choose_field')}</option>
        {!known && value ? <option value={value}>{value}</option> : null}
        {groups.map((g) => (
          <optgroup key={g} label={i18n.t(`web.segment_group.${g}`)}>
            {fields
              .filter((f) => f.group === g)
              .map((f) => (
                <option key={f.key} value={f.key}>
                  {fieldLabel(i18n, f)}
                </option>
              ))}
          </optgroup>
        ))}
      </select>
    </div>
  )
}

function ValueInput({ row, field, onChange, readOnly, n }: { row: Row; field: EditorField | undefined; onChange(r: Row): void; readOnly: boolean; n: number }) {
  const i18n = useI18n()
  const { t } = i18n
  if (!field || !row.op || NO_VALUE_OPS.includes(row.op as Operator)) return null
  const set = (patch: Partial<Row>) => onChange({ ...row, ...patch })
  const list = row.op === 'in' || row.op === 'not_in'
  if ((field.type === 'enum' && field.values?.length) || field.type === 'boolean') {
    const options = field.type === 'boolean' ? [{ value: 'true', label: t('web.common.yes') }, { value: 'false', label: t('web.common.no') }] : field.values!.map((v) => ({ value: v, label: valueLabel(i18n, field, v) }))
    if (list)
      return (
        <CheckboxGroup className="field checkbox-group" value={row.value.split('\n').filter(Boolean)} onChange={(v) => set({ value: v.join('\n') })} isDisabled={readOnly}>
          <Label>{t('web.conditions.values', { n })}</Label>
          {options.map((o) => (
            <Checkbox key={o.value} value={o.value}>
              {o.label}
            </Checkbox>
          ))}
        </CheckboxGroup>
      )
    return <SelectField<string> label={t('web.conditions.value', { n })} value={row.value} isDisabled={readOnly} options={[{ value: '', label: t('web.conditions.choose_value') }, ...options]} onChange={(v) => set({ value: v })} />
  }
  if (list) return <Field label={t('web.conditions.values', { n })} name={`value-${row.id}`} value={row.value} multiline isReadOnly={readOnly} description={t('web.conditions.values_hint')} onChange={(v) => set({ value: v })} />
  const input = (label: string, value: string, key: 'value' | 'value2') => {
    if (field.type === 'date' && row.relative) return <Field label={label} name={`${key}-${row.id}`} value={value} inputMode="numeric" isReadOnly={readOnly} description={t('web.conditions.relative_hint')} onChange={(v) => set({ [key]: v })} />
    const type = field.type === 'date' ? 'date' : field.type === 'datetime' ? 'datetime-local' : 'text'
    return <Field label={label} name={`${key}-${row.id}`} value={value} type={type} isReadOnly={readOnly} {...(field.type === 'number' ? { inputMode: 'text' as const, description: t('web.conditions.number_hint') } : {})} {...(field.type === 'datetime' ? { description: t('web.conditions.datetime_hint', { time_zone: i18n.timeZone }) } : {})} onChange={(v) => set({ [key]: v })} />
  }
  return (
    <>
      {field.type === 'date' ? (
        <Checkbox isSelected={row.relative} isDisabled={readOnly} onChange={(relative) => set({ relative, value: '', value2: '' })}>
          {t('web.conditions.relative')}
        </Checkbox>
      ) : null}
      {input(row.op === 'between' ? t('web.conditions.from', { n }) : t('web.conditions.value', { n }), row.value, 'value')}
      {row.op === 'between' ? input(t('web.conditions.to', { n }), row.value2, 'value2') : null}
    </>
  )
}

function RowEditor({ row, n, fields, errors, readOnly, onChange, onRemove }: { row: Row; n: number; fields: EditorField[]; errors: string[]; readOnly: boolean; onChange(r: Row): void; onRemove(): void }) {
  const i18n = useI18n()
  const { t } = i18n
  const field = fields.find((f) => f.key === row.field)
  const ops = operatorsOf(field)
  return (
    <fieldset className={`condition-row${errors.length ? ' invalid' : ''}`} aria-describedby={errors.length ? `${row.id}-err` : undefined}>
      <legend>{t('web.conditions.row', { n })}</legend>
      <FieldPicker fields={fields} value={row.field} isDisabled={readOnly} label={t('web.conditions.field', { n })} onChange={(key) => onChange({ ...row, field: key, op: operatorsOf(fields.find((f) => f.key === key))[0] ?? '', value: '', value2: '', relative: false })} />
      <SelectField<Operator | ''> label={t('web.conditions.operator', { n })} value={row.op} isDisabled={readOnly || !field} options={[{ value: '', label: t('web.conditions.choose_operator') }, ...ops.map((o) => ({ value: o, label: t(`web.operator.${o}`) }))]} onChange={(op) => onChange({ ...row, op, value: '', value2: '' })} />
      <ValueInput row={row} field={field} onChange={onChange} readOnly={readOnly} n={n} />
      {field?.personal ? <p className="hint">{t('web.conditions.personal_hint')}</p> : null}
      {errors.length ? (
        <p className="field-error" id={`${row.id}-err`}>
          {errors.join(' ')}
        </p>
      ) : null}
      {!readOnly ? (
        <Btn variant="secondary" onPress={onRemove} aria-label={t('web.conditions.remove_row', { n })}>
          {t('web.conditions.remove')}
        </Btn>
      ) : null}
    </fieldset>
  )
}

function ModePicker({ mode, onChange, readOnly, label }: { mode: Mode; onChange(m: Mode): void; readOnly: boolean; label: string }) {
  const { t } = useI18n()
  return <SelectField<Mode> label={label} value={mode} isDisabled={readOnly} options={[{ value: 'all', label: t('web.conditions.mode_all') }, { value: 'any', label: t('web.conditions.mode_any') }]} onChange={onChange} />
}

export function ConditionEditor({ value, fields, onChange, errors, general = [], readOnly = false, legend }: { value: Group; fields: EditorField[]; onChange(g: Group): void; errors: Map<string, string[]>; general?: string[]; readOnly?: boolean; legend: string }) {
  const { t } = useI18n()
  let n = 0
  const rows = (g: Group) =>
    g.items.map((item) => {
      if (item.kind === 'group')
        return (
          <fieldset key={item.id} className="condition-group">
            <legend>{t('web.conditions.group')}</legend>
            <ModePicker mode={item.mode} readOnly={readOnly} label={t('web.conditions.group_mode')} onChange={(mode) => onChange(updateItem(value, item.id, (x) => ({ ...(x as Group), mode })))} />
            {(errors.get(item.id) ?? []).length ? <p className="field-error">{errors.get(item.id)!.join(' ')}</p> : null}
            {rows(item)}
            {!readOnly ? (
              <div className="row-actions">
                <Btn variant="secondary" onPress={() => onChange(updateItem(value, item.id, (x) => ({ ...(x as Group), items: [...(x as Group).items, newRow()] })))}>
                  {t('web.conditions.add_row_to_group')}
                </Btn>
                <Btn variant="secondary" onPress={() => onChange(updateItem(value, item.id, () => null))}>
                  {t('web.conditions.remove_group')}
                </Btn>
              </div>
            ) : null}
          </fieldset>
        )
      n += 1
      const index = n
      return <RowEditor key={item.id} row={item} n={index} fields={fields} errors={errors.get(item.id) ?? []} readOnly={readOnly} onChange={(r) => onChange(updateItem(value, item.id, () => r))} onRemove={() => onChange(updateItem(value, item.id, () => null))} />
    })
  return (
    <fieldset className="condition-editor">
      <legend>{legend}</legend>
      <ModePicker mode={value.mode} readOnly={readOnly} label={t('web.conditions.mode')} onChange={(mode) => onChange({ ...value, mode })} />
      {general.length ? (
        <p className="field-error" role="alert">
          {general.join(' ')}
        </p>
      ) : null}
      {rows(value)}
      {!readOnly ? (
        <div className="row-actions">
          <Btn variant="secondary" onPress={() => onChange({ ...value, items: [...value.items, newRow()] })}>
            {t('web.conditions.add_row')}
          </Btn>
          <Btn variant="secondary" onPress={() => onChange({ ...value, items: [...value.items, newGroup(value.mode === 'all' ? 'any' : 'all')] })}>
            {t('web.conditions.add_group')}
          </Btn>
        </div>
      ) : null}
    </fieldset>
  )
}
