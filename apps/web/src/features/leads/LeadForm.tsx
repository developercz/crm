import { Button, FieldError, Form, Input, Label, ListBox, ListBoxItem, Popover, Select, SelectValue, TextField } from 'react-aria-components'
import { ApiError } from '../../api/client'
import type { Lead, LeadCreate, LeadUpdate } from '../../api/types'
import { useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { ProblemAlert } from '../../components/ProblemAlert'
import { OwnerField } from '../../components/fields'
import { normalizePhone } from '../contacts/phone'
import ui from '../../components/ui.module.css'
import { SubmitButton } from '../../components/SubmitButton'
import { CustomFieldInputs } from '../customFields/CustomFieldInputs'
import { useCustomForm } from '../customFields/useCustomForm'

export const SOURCES = ['manual', 'web', 'eshop', 'import', 'referral'] as const

// Formulář leadu pro založení i úpravu. Při úpravě se posílají jen změněná pole, prázdný e-mail a telefon jako null.
export function LeadForm(props: { lead?: Lead; pending: boolean; error: unknown; submitLabel: string; onCancel(): void; onCreate?(b: LeadCreate): void; onUpdate?(c: LeadUpdate): void }) {
  const t = useT()
  const { user } = useSession()
  const { lead } = props
  const fieldErrors = props.error instanceof ApiError ? props.error.fieldErrors() : {}
  const custom = useCustomForm('lead', lead ? (lead.custom ?? {}) : undefined)
  const submit = (data: FormData) => {
    const collected = custom.collect(data)
    if (!collected) return
    const extra = collected.custom ? { custom: collected.custom } : {}
    // Telefon v kontraktu je E.164 jako u kontaktu, aby z leadu šel při konverzi založit kontakt (ADR-128).
    const v = (k: string) => (k === 'phone' ? (normalizePhone(String(data.get(k) ?? '')) ?? '') : String(data.get(k) ?? '').trim())
    if (!lead) {
      const opt = (k: 'first_name' | 'company_name' | 'email' | 'phone') => (v(k) ? { [k]: v(k) } : {})
      props.onCreate?.({ last_name: v('last_name'), source: v('source') as LeadCreate['source'], owner_id: v('owner_id'), ...opt('first_name'), ...opt('company_name'), ...opt('email'), ...opt('phone'), ...extra })
      return
    }
    const changes: LeadUpdate = { ...extra }
    if (v('first_name') !== (lead.first_name ?? '')) changes.first_name = v('first_name')
    if (v('last_name') !== (lead.last_name ?? '')) changes.last_name = v('last_name')
    if (v('company_name') !== (lead.company_name ?? '')) changes.company_name = v('company_name')
    if (v('email') !== (lead.email ?? '')) changes.email = v('email') || null
    if (v('phone') !== (lead.phone ?? '')) changes.phone = v('phone') || null
    if (v('owner_id') && v('owner_id') !== lead.owner_id) changes.owner_id = v('owner_id')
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
      <TextField name="first_name" defaultValue={lead?.first_name ?? ''} maxLength={100} className={ui.field} autoFocus>
        <Label>{t('contacts.field_first_name')}</Label>
        <Input />
      </TextField>
      <TextField name="last_name" defaultValue={lead?.last_name ?? ''} isRequired maxLength={100} className={ui.field}>
        <Label>{t('contacts.field_last_name')}</Label>
        <Input />
        <FieldError className={ui.fieldError} />
      </TextField>
      <TextField name="company_name" defaultValue={lead?.company_name ?? ''} maxLength={200} className={ui.field}>
        <Label>{t('leads.field_company')}</Label>
        <Input />
        <span className={ui.hint}>{t('leads.company_hint')}</span>
      </TextField>
      <TextField name="email" type="email" defaultValue={lead?.email ?? ''} className={ui.field}>
        <Label>{t('contacts.field_email')}</Label>
        <Input />
        <FieldError className={ui.fieldError} />
      </TextField>
      <TextField
        name="phone"
        type="tel"
        defaultValue={lead?.phone ?? ''}
        className={ui.field}
        validate={(value) => (value && normalizePhone(value) === null ? t('contacts.phone_invalid') : null)}
      >
        <Label>{t('contacts.field_phone')}</Label>
        <Input />
        <span className={ui.hint}>{t('contacts.phone_hint')}</span>
        <FieldError className={ui.fieldError} />
      </TextField>
      {lead ? null : (
        <Select name="source" defaultSelectedKey="manual" isRequired className={ui.field}>
          <Label>{t('leads.field_source')}</Label>
          <Button>
            <SelectValue />
          </Button>
          <Popover className={ui.popover}>
            <ListBox className={ui.listBox}>
              {SOURCES.map((s) => (
                <ListBoxItem key={s} id={s} className={ui.option}>
                  {t('leads.source', { source: s })}
                </ListBoxItem>
              ))}
            </ListBox>
          </Popover>
        </Select>
      )}
      <OwnerField defaultOwner={lead?.owner_id ?? user.id} />
      <CustomFieldInputs fields={custom.fields} limits={custom.limits} {...(lead ? { current: lead.custom ?? {} } : {})} errors={{ ...fieldErrors, ...custom.errors }} create={!lead} />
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
