import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Button, ComboBox, FieldError, Input, Label, ListBox, ListBoxItem, Popover, Select, SelectValue } from 'react-aria-components'
import { useApi } from '../api/ApiContext'
import type { Account, Contact, Page } from '../api/types'
import { useUsers } from '../api/hooks'
import { useI18n, useT } from '../i18n/I18n'
import ui from './ui.module.css'

// Společná pole formulářů záznamů: vlastník a firma.
export function OwnerField({ defaultOwner }: { defaultOwner: string }) {
  const t = useT()
  const { users } = useUsers()
  return (
    <Select name="owner_id" defaultSelectedKey={defaultOwner} isRequired className={ui.field}>
      <Label>{t('common.owner')}</Label>
      <Button>
        <SelectValue />
      </Button>
      <FieldError className={ui.fieldError} />
      <Popover className={ui.popover}>
        <ListBox className={ui.listBox} items={users}>
          {(u) => (
            <ListBoxItem id={u.id} className={ui.option}>
              {u.display_name}
            </ListBoxItem>
          )}
        </ListBox>
      </Popover>
    </Select>
  )
}

// Výběr firmy hledáním podle názvu nebo IČO v rozsahu dat uživatele (listAccounts).
export function AccountPicker({ value, onChange, isRequired = true, defaultText }: { value: string | null; onChange(id: string | null): void; isRequired?: boolean; defaultText?: string }) {
  const t = useT()
  const api = useApi()
  const [text, setText] = useState(defaultText ?? '')
  const term = text.trim()
  const accounts = useQuery({
    queryKey: ['account-picker', term],
    enabled: term.length >= 2,
    queryFn: () => api.get<Page<Account>>('/v1/accounts', { q: term, limit: 20 }),
  })
  const items = (accounts.data?.items ?? []).filter((a) => a.status === 'active')
  return (
    <ComboBox
      name="account_id"
      isRequired={isRequired}
      className={ui.field}
      items={items}
      inputValue={text}
      onInputChange={setText}
      selectedKey={value}
      onSelectionChange={(k) => onChange(k === null ? null : String(k))}
      menuTrigger="input"
      allowsEmptyCollection
    >
      <Label>{t('deals.field_account')}</Label>
      <Input placeholder={t('deals.account_placeholder')} />
      <FieldError className={ui.fieldError} />
      <Popover className={ui.popover}>
        <ListBox className={ui.listBox} renderEmptyState={() => <p className={ui.hint}>{term.length < 2 ? t('search.hint', { min: 2 }) : t('search.no_results')}</p>}>
          {(a: Account) => (
            <ListBoxItem id={a.id} textValue={a.name} className={ui.option}>
              {a.name}
              {a.ico ? <span className={ui.hint}> · {a.ico}</span> : null}
            </ListBoxItem>
          )}
        </ListBox>
      </Popover>
    </ComboBox>
  )
}

// Výběr kontaktu hledáním podle příjmení nebo e-mailu, volitelně jen kontakty jedné firmy (listContacts).
export function ContactPicker({ value, onChange, accountId }: { value: string | null; onChange(id: string | null): void; accountId?: string | null }) {
  const t = useT()
  const api = useApi()
  const [text, setText] = useState('')
  const term = text.trim()
  const contacts = useQuery({
    queryKey: ['contact-picker', term, accountId ?? null],
    enabled: term.length >= 2 || !!accountId,
    queryFn: () => api.get<Page<Contact>>('/v1/contacts', { ...(term ? { q: term } : {}), ...(accountId ? { account_id: accountId } : {}), limit: 20 }),
  })
  const items = (contacts.data?.items ?? []).filter((c) => c.status === 'active' && !c.erasure_pending)
  const label = (c: Contact) => [c.first_name, c.last_name].filter(Boolean).join(' ')
  return (
    <ComboBox
      name="contact_id"
      isRequired
      className={ui.field}
      items={items}
      inputValue={text}
      onInputChange={setText}
      selectedKey={value}
      onSelectionChange={(k) => onChange(k === null ? null : String(k))}
      menuTrigger="focus"
      allowsEmptyCollection
    >
      <Label>{t('leads.field_contact')}</Label>
      <Input placeholder={t('contacts.search')} />
      <FieldError className={ui.fieldError} />
      <Popover className={ui.popover}>
        <ListBox className={ui.listBox} renderEmptyState={() => <p className={ui.hint}>{t('search.no_results')}</p>}>
          {(c: Contact) => (
            <ListBoxItem id={c.id} textValue={label(c)} className={ui.option}>
              {label(c)}
              {c.email ? <span className={ui.hint}> · {c.email}</span> : null}
            </ListBoxItem>
          )}
        </ListBox>
      </Popover>
    </ComboBox>
  )
}

// Nabídka jazyků komunikace podle jazykových variant zpráv Marketingu (docs/plan/plan-marketing.md 11). API přijme jakýkoli
// kód BCP 47, uložený kód mimo nabídku se proto ukáže také (ADR-238).
export const COMMUNICATION_LOCALES = ['cs', 'sk', 'de', 'pl', 'es', 'it', 'en', 'en-GB', 'en-US'] as const
const NO_LOCALE = '__none'

// Preferovaný jazyk komunikace kontaktu nebo leadu. Prázdná volba jazyk vymaže.
export function PreferredLocaleField({ defaultValue, isRequired = false }: { defaultValue: string | null | undefined; isRequired?: boolean }) {
  const i18n = useI18n()
  const { t } = i18n
  const codes = [...new Set([...COMMUNICATION_LOCALES, ...(defaultValue ? [defaultValue] : [])])]
  const items = [...(isRequired ? [] : [{ id: NO_LOCALE, name: t('common.preferred_locale_none') }]), ...codes.map((c) => ({ id: c, name: `${i18n.languageName(c)} (${c})` }))]
  return (
    <Select name="preferred_locale" defaultSelectedKey={defaultValue ?? (isRequired ? null : NO_LOCALE)} isRequired={isRequired} className={ui.field}>
      <Label>{t('common.preferred_locale')}</Label>
      <Button>
        <SelectValue />
      </Button>
      <span className={ui.hint}>{t('common.preferred_locale_hint')}</span>
      <FieldError className={ui.fieldError} />
      <Popover className={ui.popover}>
        <ListBox className={ui.listBox} items={items}>
          {(o) => (
            <ListBoxItem id={o.id} className={ui.option}>
              {o.name}
            </ListBoxItem>
          )}
        </ListBox>
      </Popover>
    </Select>
  )
}

// Hodnota pole preferred_locale z formuláře: kód nebo null pro prázdnou volbu, undefined když formulář pole nemá.
export function readPreferredLocale(data: FormData): string | null | undefined {
  if (!data.has('preferred_locale')) return undefined
  const v = String(data.get('preferred_locale') ?? '')
  return v && v !== NO_LOCALE ? v : null
}
