import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Button, Checkbox, CheckboxGroup, ComboBox, FieldError, Input, Label, ListBox, ListBoxItem, Popover, Select, SelectValue, Text, TextArea, TextField } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import type { CustomField, CustomFieldEntity, CustomValue, CustomValues, SearchHit, SearchResults } from '../../api/types'
import { useUsers } from '../../api/hooks'
import { useI18n } from '../../i18n/I18n'
import { currencyOptions, useDealCurrencies } from '../deals/currencies'
import { fieldLabel, fieldName, formFields, inputValue, optionLabel, readOnlyFields, selectableOptions, textLimit, type Limits } from './model'
import { CustomValueRow } from './CustomFieldsSection'
import record from '../../components/record.module.css'
import { useCustomRefLabels } from './hooks'
import { refLabelText } from './CustomFieldsSection'
import ui from '../../components/ui.module.css'
import styles from './CustomFields.module.css'

const EMPTY = '__empty__'

// Vstupy vlastních polí ve formuláři záznamu, zatím jedna sekce Další údaje na konci formuláře (P2, rozložení přijde v P4).
// Pole se skládají ze schématu z API. Při založení jsou předvyplněné výchozí hodnotou, při úpravě uloženou hodnotou.
// Chyby se zobrazí podle cesty custom.<klíč> stejně z kontroly v prohlížeči i z API.
export function CustomFieldInputs({ fields, limits, current, errors, create }: { fields: CustomField[]; limits: Limits; current?: CustomValues; errors: Record<string, string>; create: boolean }) {
  const { t } = useI18n()
  const shown = formFields(fields)
  // Pole spravovaná integrací jen ke čtení a jen u existujícího záznamu, při založení je zapíše až integrace (ADR-235).
  const readOnly = current ? readOnlyFields(fields) : []
  if (!shown.length && !readOnly.length) return null
  return (
    <fieldset className={styles.fieldset}>
      <legend className={styles.legend}>{t('custom_fields.section')}</legend>
      {shown.map((f) => {
        const value = current ? current[f.key] : create && f.default_value !== null ? (f.default_value as CustomValue) : undefined
        const error = errors[fieldName(f.key)] ?? Object.entries(errors).find(([k]) => k.startsWith(`${fieldName(f.key)}.`))?.[1]
        return <CustomFieldInput key={f.id} field={f} limits={limits} value={value} error={error} required={f.required && (create || (current?.[f.key] !== undefined))} />
      })}
      {readOnly.map((f) => (
        <ManagedValue key={f.id} field={f} values={current} />
      ))}
    </fieldset>
  )
}

// Hodnota pole spravovaného integrací ve formuláři: jen text s vysvětlením, žádný vstup (ADR-235).
export function ManagedValue({ field, values }: { field: CustomField; values: CustomValues | undefined }) {
  const { t } = useI18n()
  return (
    <div className={ui.field}>
      <dl className={record.fields}>
        <CustomValueRow field={field} values={values} />
      </dl>
      <p className={ui.hint}>{t('custom_fields.read_only_managed')}</p>
    </div>
  )
}

export function CustomFieldInput({ field: f, limits, value, error, required, label: labelOverride }: { field: CustomField; limits: Limits; value: CustomValue | undefined; error: string | undefined; required: boolean; label?: string }) {
  const i18n = useI18n()
  const { t } = i18n
  const name = fieldName(f.key)
  const label = labelOverride ?? fieldLabel(f, i18n.locale)
  const help = f.help_text ? <Text slot="description" className={ui.hint}>{f.help_text_translations[i18n.locale] ?? f.help_text}</Text> : null
  const invalid = error !== undefined
  const err = <FieldError className={ui.fieldError}>{error}</FieldError>
  switch (f.type) {
    case 'text':
    case 'number':
    case 'date':
    case 'datetime':
      return (
        <TextField
          name={name}
          type={f.type === 'date' ? 'date' : f.type === 'datetime' ? 'datetime-local' : 'text'}
          defaultValue={inputValue(f, value, i18n)}
          isRequired={required}
          isInvalid={invalid || undefined}
          maxLength={f.type === 'text' ? textLimit(f, limits) : undefined}
          className={ui.field}
        >
          <Label>{label}</Label>
          <Input inputMode={f.type === 'number' ? 'decimal' : undefined} />
          {help}
          {err}
        </TextField>
      )
    case 'long_text':
      return (
        <TextField name={name} defaultValue={inputValue(f, value, i18n)} isRequired={required} isInvalid={invalid || undefined} maxLength={textLimit(f, limits)} className={ui.field}>
          <Label>{label}</Label>
          <TextArea rows={3} />
          {help}
          {err}
        </TextField>
      )
    case 'money':
      return <MoneyInput field={f} label={label} value={value as { amount: string; currency: string } | undefined} required={required} error={error} help={help} />
    case 'boolean':
      return (
        <ChoiceSelect
          name={name}
          label={label}
          required={required}
          error={error}
          help={help}
          value={value === undefined ? '' : String(value)}
          options={[
            { id: 'true', label: t('custom_fields.bool', { value: 'true' }) },
            { id: 'false', label: t('custom_fields.bool', { value: 'false' }) },
          ]}
        />
      )
    case 'picklist':
      return <ChoiceSelect name={name} label={label} required={required} error={error} help={help} value={value === undefined ? '' : String(value)} options={selectableOptions(f, value).map((o) => ({ id: o.code, label: optionLabel(o, i18n.locale) }))} />
    case 'multi_picklist':
      return (
        <CheckboxGroup name={name} defaultValue={Array.isArray(value) ? value.map(String) : []} isRequired={required} isInvalid={invalid || undefined} className={ui.field}>
          <Label>{label}</Label>
          <div className={styles.checks}>
            {selectableOptions(f, value).map((o) => (
              <Checkbox key={o.code} value={o.code} className={ui.checkbox}>
                {optionLabel(o, i18n.locale)}
              </Checkbox>
            ))}
          </div>
          {help}
          {err}
        </CheckboxGroup>
      )
    case 'user':
      return <UserSelect name={name} label={label} required={required} error={error} help={help} value={value === undefined ? '' : String(value)} />
    case 'record':
      return <RecordInput name={name} kind={f.ref_entity!} label={label} required={required} error={error} value={value === undefined ? null : String(value)} />
  }
}

type Option = { id: string; label: string }

// Výběr s prázdnou volbou, protože vlastní pole nemusí mít hodnotu. Prázdná volba se do formuláře zapíše jako prázdný řetězec.
function ChoiceSelect({ name, label, value, options, required, error, help }: { name: string; label: string; value: string; options: Option[]; required: boolean; error: string | undefined; help: React.ReactNode }) {
  const { t } = useI18n()
  const [selected, setSelected] = useState<string>(value || EMPTY)
  const items = [{ id: EMPTY, label: t('custom_fields.empty_choice') }, ...options]
  return (
    <>
      <input type="hidden" name={name} value={selected === EMPTY ? '' : selected} />
      <Select selectedKey={selected} onSelectionChange={(k) => setSelected(String(k ?? EMPTY))} isRequired={required} isInvalid={error !== undefined || undefined} className={ui.field}>
        <Label>{label}</Label>
        <Button>
          <SelectValue />
        </Button>
        {help}
        <FieldError className={ui.fieldError}>{error}</FieldError>
        <Popover className={ui.popover}>
          <ListBox className={ui.listBox} items={items}>
            {(o) => (
              <ListBoxItem id={o.id} className={ui.option}>
                {o.label}
              </ListBoxItem>
            )}
          </ListBox>
        </Popover>
      </Select>
    </>
  )
}

function UserSelect(props: { name: string; label: string; value: string; required: boolean; error: string | undefined; help: React.ReactNode }) {
  const { users } = useUsers()
  // Neaktivního uživatele jako novou hodnotu odmítne API u pole (ADR-138).
  const options = users.map((u) => ({ id: u.id, label: u.display_name }))
  return <ChoiceSelect {...props} options={options} />
}

function MoneyInput({ field: f, label, value, required, error, help }: { field: CustomField; label: string; value: { amount: string; currency: string } | undefined; required: boolean; error: string | undefined; help: React.ReactNode }) {
  const i18n = useI18n()
  const { allowed, defaultCurrency } = useDealCurrencies()
  const name = fieldName(f.key)
  const [currency, setCurrency] = useState(value?.currency ?? defaultCurrency)
  return (
    <div className={styles.money}>
      <TextField name={`${name}.amount`} defaultValue={value ? i18n.decimalInput(value.amount) : ''} isRequired={required} isInvalid={error !== undefined || undefined} className={ui.field}>
        <Label>{label}</Label>
        <Input inputMode="decimal" />
        {help}
        <FieldError className={ui.fieldError}>{error}</FieldError>
      </TextField>
      <input type="hidden" name={`${name}.currency`} value={currency} />
      <Select selectedKey={currency} onSelectionChange={(k) => setCurrency(String(k))} className={ui.field} aria-label={i18n.t('custom_fields.currency_of', { field: label })}>
        <Label>{i18n.t('custom_fields.currency')}</Label>
        <Button>
          <SelectValue />
        </Button>
        <Popover className={ui.popover}>
          <ListBox className={ui.listBox} items={currencyOptions(allowed, value?.currency)}>
            {(o) => (
              <ListBoxItem id={o.id} className={ui.option} isDisabled={!o.allowed}>
                {o.id}
              </ListBoxItem>
            )}
          </ListBox>
        </Popover>
      </Select>
    </div>
  )
}

// Odkaz na záznam hledáním v rozsahu dat uživatele (globální hledání, ADR-112). Hodnota jde do formuláře přes skryté pole,
// takže uložený odkaz, který uživatel už nevidí, zůstane beze změny a API ho přijme (ADR-198).
function RecordInput({ name, kind, label, value, required, error }: { name: string; kind: CustomFieldEntity; label: string; value: string | null; required: boolean; error: string | undefined }) {
  const i18n = useI18n()
  const { t } = i18n
  const api = useApi()
  const [selected, setSelected] = useState<string | null>(value)
  const labels = useCustomRefLabels(kind, value ? [value] : [])
  const stored = value ? refLabelText(i18n, labels.get(value)) : ''
  const [text, setText] = useState<string | null>(null)
  const shownText = text ?? stored
  const term = shownText.trim()
  const search = useQuery({
    queryKey: ['custom-fields', 'record-search', kind, term],
    enabled: text !== null && term.length >= 2,
    queryFn: () => api.get<SearchResults>('/v1/search', { q: term, type: kind, limit: 8 }),
  })
  const hits = search.data?.groups.find((g) => g.type === kind)?.items ?? []
  return (
    <>
      <input type="hidden" name={name} value={selected ?? ''} />
      <ComboBox
        className={ui.field}
        items={hits}
        inputValue={shownText}
        onInputChange={(v) => {
          setText(v)
          if (!v.trim()) setSelected(null)
        }}
        selectedKey={hits.some((h) => h.id === selected) ? selected : null}
        onSelectionChange={(k) => {
          if (k === null) return
          const hit = hits.find((h) => h.id === String(k))
          if (hit) setText(hit.title)
          setSelected(String(k))
        }}
        menuTrigger="input"
        allowsEmptyCollection
        isRequired={required}
        isInvalid={error !== undefined || undefined}
      >
        <Label>{label}</Label>
        <Input placeholder={t('custom_fields.record_placeholder', { kind })} />
        <FieldError className={ui.fieldError}>{error}</FieldError>
        <Popover className={ui.popover}>
          <ListBox className={ui.listBox} renderEmptyState={() => <p className={ui.hint}>{term.length < 2 ? t('search.hint', { min: 2 }) : t('search.no_results')}</p>}>
            {(h: SearchHit) => (
              <ListBoxItem id={h.id} textValue={h.title} className={ui.option}>
                {h.title}
                {h.subtitle ? <span className={ui.hint}> · {h.subtitle}</span> : null}
              </ListBoxItem>
            )}
          </ListBox>
        </Popover>
      </ComboBox>
    </>
  )
}
