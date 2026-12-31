import { useEffect, useRef, type ReactNode } from 'react'
import { Button, Dialog, FieldError, Heading, Input, Label, Modal, ModalOverlay, TextArea, TextField, type ButtonProps } from 'react-aria-components'
import { ApiError } from '../api/client'
import { useI18n } from '../i18n/I18n'

// Sdílené prvky rozhraní Marketingu s vlastním vzhledem (ADR-71, ADR-247). Přístupnost zajišťuje React Aria.

export function PageHeader({ title, actions }: { title: string; actions?: ReactNode }) {
  const ref = useRef<HTMLHeadingElement>(null)
  // Po přechodu na obrazovku jde fokus na nadpis, čtečka tak oznámí novou stránku.
  useEffect(() => ref.current?.focus(), [title])
  return (
    <header className="page-header">
      <h1 tabIndex={-1} ref={ref}>
        {title}
      </h1>
      {actions ? <div className="page-actions">{actions}</div> : null}
    </header>
  )
}

export function Btn({ variant = 'primary', ...props }: ButtonProps & { variant?: 'primary' | 'secondary' | 'danger' }) {
  return <Button {...props} className={`btn btn-${variant}`} />
}

export function Field(props: { label: string; name: string; value: string; onChange(v: string): void; type?: string; description?: string; error?: string; isRequired?: boolean; multiline?: boolean; autoComplete?: string; isReadOnly?: boolean; inputMode?: 'numeric' | 'url' | 'email' | 'text' }) {
  return (
    <TextField className="field" validationBehavior="aria" name={props.name} value={props.value} onChange={props.onChange} type={props.type ?? 'text'} isRequired={props.isRequired ?? false} isReadOnly={props.isReadOnly ?? false} isInvalid={!!props.error} {...(props.autoComplete ? { autoComplete: props.autoComplete } : {})}>
      <Label>{props.label}</Label>
      {props.multiline ? <TextArea rows={3} /> : <Input {...(props.inputMode ? { inputMode: props.inputMode } : {})} />}
      {props.description ? <p className="hint">{props.description}</p> : null}
      <FieldError>{props.error}</FieldError>
    </TextField>
  )
}

export function ProblemAlert({ error }: { error: unknown }) {
  const { t } = useI18n()
  if (!error) return null
  const text = error instanceof ApiError ? [error.problem.title, error.problem.detail].filter(Boolean).join(' ') : t('web.common.error')
  return (
    <div className="alert" role="alert">
      {text}
    </div>
  )
}

export function Loading() {
  const { t } = useI18n()
  return (
    <p className="muted" role="status">
      {t('web.common.loading')}
    </p>
  )
}

export function Empty({ text }: { text: string }) {
  return <p className="empty">{text}</p>
}

export function FormDialog(props: { title: string; isOpen: boolean; onOpenChange(open: boolean): void; children: ReactNode }) {
  return (
    <ModalOverlay className="overlay" isOpen={props.isOpen} onOpenChange={props.onOpenChange} isDismissable>
      <Modal className="modal">
        <Dialog className="dialog">
          <Heading slot="title">{props.title}</Heading>
          {props.children}
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}

export function StateBadge({ state }: { state: string }) {
  const { t } = useI18n()
  return <span className={`badge badge-${state}`}>{t(`web.state.${state}`)}</span>
}

// Kód pro vložení s tlačítkem kopírování. Pole je jen pro čtení a má popisek pro čtečky.
export function CodeBlock({ label, code }: { label: string; code: string }) {
  const { t } = useI18n()
  const id = `code-${label.replace(/\W+/g, '-')}`
  return (
    <div className="code-block">
      <label htmlFor={id}>{label}</label>
      <textarea id={id} readOnly value={code} rows={6} spellCheck={false} />
      <Btn variant="secondary" onPress={() => void navigator.clipboard?.writeText(code)}>
        {t('web.common.copy')}
      </Btn>
    </div>
  )
}
