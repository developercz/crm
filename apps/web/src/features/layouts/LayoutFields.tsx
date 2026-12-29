import type { ReactNode } from 'react'
import type { CustomValue, CustomValues } from '../../api/types'
import { CustomFieldInput, CustomFieldInputs, ManagedValue } from '../customFields/CustomFieldInputs'
import { fieldName, type Limits } from '../customFields/model'
import type { FormLayout } from './useFormLayout'
import type { useCustomForm } from '../customFields/useCustomForm'
import styles from './Layouts.module.css'

export type StandardInputs = Record<string, (o: { required: boolean }) => ReactNode>

// Pole formuláře v sekcích rozložení (ADR-202). Standardní pole vykreslí formulář svou komponentou, vlastní pole společný vstup.
// Povinnost z rozložení platí jen v UI. Vlastní pole, která rozložení nezná, zůstávají v sekci Další údaje.
export function LayoutFields(props: {
  layout: FormLayout
  standard: StandardInputs
  custom: ReturnType<typeof useCustomForm>
  current?: CustomValues
  errors: Record<string, string>
  create: boolean
  limits?: Limits
  // Změna hodnoty v poli formuláře, například pro nové vyhodnocení validačních pravidel (ADR-200).
  onFieldChange?(form: HTMLFormElement): void
}) {
  const { layout, standard, custom, current, errors, create } = props
  const byKey = new Map(custom.fields.map((f) => [f.key, f]))
  const changed = (el: HTMLElement) => {
    const form = el.closest('form')
    if (form && props.onFieldChange) setTimeout(() => props.onFieldChange?.(form), 0)
  }
  return (
    <div
      className={styles.contents}
      // Změna textového pole vyvolá change, výběr ve vlastních prvcích React Aria (seznam v překryvné vrstvě) jen klik nebo
      // klávesu. Události z překryvné vrstvy probublají stromem Reactu i přes portál. Hodnota skrytého prvku formuláře se
      // propíše až po vykreslení, proto se formulář čte v další úloze.
      onChange={(e) => changed(e.currentTarget)}
      onClickCapture={(e) => changed(e.currentTarget)}
      onKeyUpCapture={(e) => changed(e.currentTarget)}
    >
      {layout.sections.map((s) => {
        const items = s.items.map((item) => {
              if (!item.field.startsWith('custom.')) return <div key={item.field}>{standard[item.field]?.({ required: item.required })}</div>
              const f = byKey.get(item.field.slice('custom.'.length))
              if (!f) return null
              // Pole spravované integrací rozložení ukáže jen ke čtení, při založení vůbec (ADR-235).
              if (f.writable === false) return current ? <div key={item.field}><ManagedValue field={f} values={current} /></div> : null
              const value = current ? current[f.key] : create && f.default_value !== null ? (f.default_value as CustomValue) : undefined
              const error = errors[fieldName(f.key)] ?? Object.entries(errors).find(([k]) => k.startsWith(`${fieldName(f.key)}.`))?.[1]
              const required = item.required || (f.required && (create || current?.[f.key] !== undefined))
              return (
                <div key={item.field}>
                  <CustomFieldInput field={f} limits={props.limits ?? custom.limits} value={value} error={error} required={required} />
                </div>
              )
            })
        // Vestavěné rozložení nemá vlastní sekce ani sloupce, formulář vypadá jako bez rozložení.
        if (layout.builtin) return <div key={s.key}>{items}</div>
        // Šířka sekce se řídí šířkou formuláře (dialog je užší než okno), ne oknem, proto dotaz na kontejner.
        const body = (
          <div className={styles.container}>
            <div className={`${styles.grid} ${s.columns === 2 ? styles.two : ''}`}>{items}</div>
          </div>
        )
        return !s.label ? (
          <div key={s.key}>{body}</div>
        ) : (
          <fieldset key={s.key} className={styles.section}>
            <legend className={styles.legend}>{s.label}</legend>
            {body}
          </fieldset>
        )
      })}
      <CustomFieldInputs fields={layout.unplacedCustom} limits={props.limits ?? custom.limits} {...(current ? { current } : {})} errors={errors} create={create} />
    </div>
  )
}
