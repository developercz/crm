import type { ReactNode } from 'react'
import { Button, Checkbox, CheckboxGroup, FieldError, Header, Input, Label, ListBox, ListBoxItem, ListBoxSection, Popover, Select, SelectValue, TextField, type Key } from 'react-aria-components'
import ui from '../../components/ui.module.css'
import styles from './Reports.module.css'

export type Option = { id: string; label: string }
export type OptionSection = { id: string; title: string; options: Option[] }

// Výběr jedné hodnoty s popiskem a chybou u pole (UX 8). Sekce oddělují například pole entity a pole přes odkaz.
export function Choice({
  label,
  value,
  onChange,
  options,
  sections,
  error,
  isDisabled,
  className,
  placeholder,
}: {
  label: string
  value: string | null
  onChange(v: string): void
  options?: Option[]
  sections?: OptionSection[]
  error?: string | null
  isDisabled?: boolean
  className?: string
  placeholder?: string
}) {
  return (
    <Select
      className={`${ui.field} ${className ?? ''}`}
      selectedKey={value}
      onSelectionChange={(k: Key | null) => k !== null && onChange(String(k))}
      isInvalid={!!error}
      isDisabled={isDisabled ?? false}
      {...(placeholder ? { placeholder } : {})}
    >
      <Label>{label}</Label>
      <Button>
        <SelectValue />
      </Button>
      <FieldError className={ui.fieldError}>{error}</FieldError>
      <Popover className={ui.popover}>
        <ListBox className={ui.listBox}>
          {(options ?? []).map((o) => (
            <ListBoxItem key={o.id} id={o.id} className={ui.option} textValue={o.label}>
              {o.label}
            </ListBoxItem>
          ))}
          {(sections ?? []).map((s) => (
            <ListBoxSection key={s.id} id={s.id}>
              <Header className={ui.hint}>{s.title}</Header>
              {s.options.map((o) => (
                <ListBoxItem key={o.id} id={o.id} className={ui.option} textValue={o.label}>
                  {o.label}
                </ListBoxItem>
              ))}
            </ListBoxSection>
          ))}
        </ListBox>
      </Popover>
    </Select>
  )
}

// Výběr více hodnot pro podmínky in a not_in.
export function MultiChoice({ label, value, onChange, options, error }: { label: string; value: string[]; onChange(v: string[]): void; options: Option[]; error?: string | null }) {
  return (
    <CheckboxGroup className={ui.field} value={value} onChange={onChange} isInvalid={!!error}>
      <Label>{label}</Label>
      {options.map((o) => (
        <Checkbox key={o.id} value={o.id} className={ui.checkbox}>
          {o.label}
        </Checkbox>
      ))}
      <FieldError className={ui.fieldError}>{error}</FieldError>
    </CheckboxGroup>
  )
}

export function TextInput({ label, value, onChange, error, type, className, inputMode }: { label: string; value: string; onChange(v: string): void; error?: string | null; type?: string; className?: string; inputMode?: 'decimal' | 'numeric' }) {
  return (
    <TextField className={`${ui.field} ${className ?? ''}`} value={value} onChange={onChange} isInvalid={!!error} {...(type ? { type } : {})}>
      <Label>{label}</Label>
      <Input {...(inputMode ? { inputMode } : {})} />
      <FieldError className={ui.fieldError}>{error}</FieldError>
    </TextField>
  )
}

// Řádek položky (sloupec, seskupení, výpočet, filtr, řazení) s ovládáním vpravo. Chyba bez vlastního pole se ukáže pod řádkem.
export function ItemRow({ children, error }: { children: ReactNode; error?: string | null }) {
  return (
    <div className={styles.itemRow}>
      {children}
      {error ? <p className={styles.error}>{error}</p> : null}
    </div>
  )
}
