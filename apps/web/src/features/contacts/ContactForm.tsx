import { useState } from 'react'
import { Button, FieldError, Form, Input, Label, TextField } from 'react-aria-components'
import { ApiError } from '../../api/client'
import type { Contact, ContactCreate, ContactUpdate } from '../../api/types'
import { useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { ProblemAlert } from '../../components/ProblemAlert'
import { AccountPicker, OwnerField, PreferredLocaleField, readPreferredLocale } from '../../components/fields'
import { normalizePhone } from './phone'
import ui from '../../components/ui.module.css'
import { SubmitButton } from '../../components/SubmitButton'
import { useCustomForm } from '../customFields/useCustomForm'
import { LayoutFields, type StandardInputs } from '../layouts/LayoutFields'
import { useFormLayout } from '../layouts/useFormLayout'
import { useRuleCheck, useStableErrors } from '../layouts/useRuleCheck'

type Values = { first_name: string; last_name: string; email: string; phone: string; account_id: string | null; owner_id: string }

// Formulář kontaktu pro založení i úpravu. Při úpravě se posílají jen změněná pole, prázdná hodnota pole vymaže (null).
export function ContactForm(props: {
  contact?: Contact
  accountName?: string
  fixedAccountId?: string
  pending: boolean
  error: unknown
  submitLabel: string
  onCancel(): void
  onCreate?(body: ContactCreate): void
  onUpdate?(changes: ContactUpdate): void
}) {
  const t = useT()
  const { user } = useSession()
  const { contact } = props
  const [account, setAccount] = useState<string | null>(props.fixedAccountId ?? contact?.account_id ?? null)
  const fieldErrors = props.error instanceof ApiError ? props.error.fieldErrors() : {}
  const custom = useCustomForm('contact', contact ? (contact.custom ?? {}) : undefined)
  const rules = useRuleCheck('contact', contact ? 'update' : 'create', contact ?? null)
  const standard: StandardInputs = {
    first_name: ({ required }) => (
      <TextField name="first_name" defaultValue={contact?.first_name ?? ''} isRequired={required} maxLength={100} className={ui.field} autoFocus>
        <Label>{t('contacts.field_first_name')}</Label>
        <Input />
        <FieldError className={ui.fieldError} />
      </TextField>
    ),
    last_name: () => (
      <TextField name="last_name" defaultValue={contact?.last_name ?? ''} isRequired maxLength={100} className={ui.field}>
        <Label>{t('contacts.field_last_name')}</Label>
        <Input />
        <FieldError className={ui.fieldError} />
      </TextField>
    ),
    email: ({ required }) => (
      <TextField name="email" type="email" defaultValue={contact?.email ?? ''} isRequired={required} className={ui.field}>
        <Label>{t('contacts.field_email')}</Label>
        <Input />
        <FieldError className={ui.fieldError} />
      </TextField>
    ),
    phone: ({ required }) => (
      <TextField name="phone" type="tel" defaultValue={contact?.phone ?? ''} isRequired={required} className={ui.field} validate={(v) => (v && normalizePhone(v) === null ? t('contacts.phone_invalid') : null)}>
        <Label>{t('contacts.field_phone')}</Label>
        <Input />
        <span className={ui.hint}>{t('contacts.phone_hint')}</span>
        <FieldError className={ui.fieldError} />
      </TextField>
    ),
    ...(props.fixedAccountId ? {} : { account_id: ({ required }: { required: boolean }) => <AccountPicker value={account} onChange={setAccount} isRequired={required} defaultText={props.accountName ?? ''} /> }),
    owner_id: () => <OwnerField defaultOwner={contact?.owner_id ?? user.id} />,
    preferred_locale: ({ required }) => <PreferredLocaleField defaultValue={contact?.preferred_locale} isRequired={required} />,
  }
  const layout = useFormLayout('contact', Object.keys(standard), custom.fields)
  // Hodnoty polí, která rozložení ve formuláři nemá, zůstávají podle uloženého kontaktu a neodešlou se.
  const text = (data: FormData, k: 'first_name' | 'last_name' | 'email', stored: string | null | undefined) => (data.has(k) ? String(data.get(k) ?? '').trim() : (stored ?? ''))
  const build = (data: FormData): ContactCreate | ContactUpdate | null => {
    const collected = custom.collect(data, layout.requiredCustom)
    if (!collected) return null
    const v: Values = {
      first_name: text(data, 'first_name', contact?.first_name),
      last_name: text(data, 'last_name', contact?.last_name),
      email: text(data, 'email', contact?.email),
      phone: data.has('phone') ? (normalizePhone(String(data.get('phone') ?? '')) ?? '') : (contact?.phone ?? ''),
      account_id: account,
      owner_id: String(data.get('owner_id') ?? ''),
    }
    const locale = readPreferredLocale(data)
    if (!contact) {
      return {
        ...(locale ? { preferred_locale: locale } : {}),
        last_name: v.last_name,
        owner_id: v.owner_id,
        ...(v.first_name ? { first_name: v.first_name } : {}),
        ...(v.email ? { email: v.email } : {}),
        ...(v.phone ? { phone: v.phone } : {}),
        ...(v.account_id ? { account_id: v.account_id } : {}),
        ...(collected.custom ? { custom: collected.custom } : {}),
      }
    }
    const changes: ContactUpdate = {}
    if (collected.custom) changes.custom = collected.custom
    if (v.first_name !== (contact.first_name ?? '')) changes.first_name = v.first_name
    if (v.last_name !== (contact.last_name ?? '')) changes.last_name = v.last_name
    if (v.email !== (contact.email ?? '')) changes.email = v.email || null
    if (v.phone !== (contact.phone ?? '')) changes.phone = v.phone || null
    if (v.account_id !== (contact.account_id ?? null)) changes.account_id = v.account_id
    if (v.owner_id && v.owner_id !== contact.owner_id) changes.owner_id = v.owner_id
    if (locale !== undefined && locale !== (contact.preferred_locale ?? null)) changes.preferred_locale = locale
    return changes
  }
  const submit = (data: FormData) => {
    const payload = build(data)
    if (!payload || !rules.check(payload)) return
    if (!contact) props.onCreate?.(payload as ContactCreate)
    else props.onUpdate?.(payload as ContactUpdate)
  }
  const errors = useStableErrors({ ...fieldErrors, ...custom.errors, ...rules.errors })
  return (
    <Form
      validationErrors={errors}
      onSubmit={(e) => {
        e.preventDefault()
        submit(new FormData(e.currentTarget))
      }}
    >
      {props.error && !Object.keys(fieldErrors).length ? <ProblemAlert error={props.error} listErrors /> : null}
      <LayoutFields layout={layout} standard={standard} custom={custom} {...(contact ? { current: contact.custom ?? {} } : {})} errors={errors} create={!contact} onFieldChange={(form) => rules.recheck(build(new FormData(form)))} />
      <div className={ui.actions}>
        <Button className={ui.button} onPress={props.onCancel}>
          {t('common.cancel')}
        </Button>
        <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={props.pending}>
          {props.submitLabel}
        </SubmitButton>
      </div>
    </Form>
  )
}
