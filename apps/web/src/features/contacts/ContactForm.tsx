import { useState } from 'react'
import { Button, FieldError, Form, Input, Label, TextField } from 'react-aria-components'
import { ApiError } from '../../api/client'
import type { Contact, ContactCreate, ContactUpdate } from '../../api/types'
import { useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { ProblemAlert } from '../../components/ProblemAlert'
import { AccountPicker, OwnerField } from '../../components/fields'
import { normalizePhone } from './phone'
import ui from '../../components/ui.module.css'
import { SubmitButton } from '../../components/SubmitButton'
import { CustomFieldInputs } from '../customFields/CustomFieldInputs'
import { useCustomForm } from '../customFields/useCustomForm'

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
  const submit = (data: FormData) => {
    const collected = custom.collect(data)
    if (!collected) return
    const v: Values = {
      first_name: String(data.get('first_name') ?? '').trim(),
      last_name: String(data.get('last_name')).trim(),
      email: String(data.get('email') ?? '').trim(),
      phone: normalizePhone(String(data.get('phone') ?? '')) ?? '',
      account_id: account,
      owner_id: String(data.get('owner_id')),
    }
    if (!contact) {
      props.onCreate?.({
        last_name: v.last_name,
        owner_id: v.owner_id,
        ...(v.first_name ? { first_name: v.first_name } : {}),
        ...(v.email ? { email: v.email } : {}),
        ...(v.phone ? { phone: v.phone } : {}),
        ...(v.account_id ? { account_id: v.account_id } : {}),
        ...(collected.custom ? { custom: collected.custom } : {}),
      })
      return
    }
    const changes: ContactUpdate = {}
    if (collected.custom) changes.custom = collected.custom
    if (v.first_name !== (contact.first_name ?? '')) changes.first_name = v.first_name
    if (v.last_name !== (contact.last_name ?? '')) changes.last_name = v.last_name
    if (v.email !== (contact.email ?? '')) changes.email = v.email || null
    if (v.phone !== (contact.phone ?? '')) changes.phone = v.phone || null
    if (v.account_id !== (contact.account_id ?? null)) changes.account_id = v.account_id
    if (v.owner_id && v.owner_id !== contact.owner_id) changes.owner_id = v.owner_id
    props.onUpdate?.(changes)
  }
  return (
    <Form
      validationErrors={fieldErrors}
      onSubmit={(e) => {
        e.preventDefault()
        submit(new FormData(e.currentTarget))
      }}
    >
      {props.error && !Object.keys(fieldErrors).length ? <ProblemAlert error={props.error} listErrors /> : null}
      <TextField name="first_name" defaultValue={contact?.first_name ?? ''} maxLength={100} className={ui.field} autoFocus>
        <Label>{t('contacts.field_first_name')}</Label>
        <Input />
        <FieldError className={ui.fieldError} />
      </TextField>
      <TextField name="last_name" defaultValue={contact?.last_name ?? ''} isRequired maxLength={100} className={ui.field}>
        <Label>{t('contacts.field_last_name')}</Label>
        <Input />
        <FieldError className={ui.fieldError} />
      </TextField>
      <TextField name="email" type="email" defaultValue={contact?.email ?? ''} className={ui.field}>
        <Label>{t('contacts.field_email')}</Label>
        <Input />
        <FieldError className={ui.fieldError} />
      </TextField>
      <TextField name="phone" type="tel" defaultValue={contact?.phone ?? ''} className={ui.field} validate={(v) => (v && normalizePhone(v) === null ? t('contacts.phone_invalid') : null)}>
        <Label>{t('contacts.field_phone')}</Label>
        <Input />
        <span className={ui.hint}>{t('contacts.phone_hint')}</span>
        <FieldError className={ui.fieldError} />
      </TextField>
      {props.fixedAccountId ? null : <AccountPicker value={account} onChange={setAccount} isRequired={false} defaultText={props.accountName ?? ''} />}
      <OwnerField defaultOwner={contact?.owner_id ?? user.id} />
      <CustomFieldInputs fields={custom.fields} limits={custom.limits} {...(contact ? { current: contact.custom ?? {} } : {})} errors={{ ...fieldErrors, ...custom.errors }} create={!contact} />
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
