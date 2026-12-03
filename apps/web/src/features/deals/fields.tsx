import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Button, ComboBox, FieldError, Input, Label, ListBox, ListBoxItem, Popover, Select, SelectValue, TextField } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import type { Account, Page } from '../../api/types'
import { useUsers } from '../../api/hooks'
import { useT } from '../../i18n/I18n'
import { CURRENCIES, parseAmount } from './money'
import ui from '../../components/ui.module.css'
import styles from './Deal.module.css'

// Částka s měnou. Hodnota se posílá jako řetězec s dvěma desetinnými místy (Money).
export function AmountField({ defaultAmount, defaultCurrency, isDisabled, description }: { defaultAmount?: string; defaultCurrency: string; isDisabled?: boolean; description?: string }) {
  const t = useT()
  return (
    <div className={styles.amount}>
      <TextField name="amount" defaultValue={defaultAmount} isRequired isDisabled={isDisabled} className={ui.field} validate={(v) => (v && parseAmount(v) === null ? t('deals.amount_invalid') : null)}>
        <Label>{t('deals.field_amount')}</Label>
        <Input inputMode="decimal" />
        {description ? <span className={ui.hint}>{description}</span> : null}
        <FieldError className={ui.fieldError} />
      </TextField>
      <Select name="currency" defaultSelectedKey={defaultCurrency} isRequired isDisabled={isDisabled} className={ui.field}>
        <Label>{t('deals.field_currency')}</Label>
        <Button>
          <SelectValue />
        </Button>
        <Popover className={ui.popover}>
          <ListBox className={ui.listBox}>
            {CURRENCIES.map((c) => (
              <ListBoxItem key={c} id={c} className={ui.option}>
                {c}
              </ListBoxItem>
            ))}
          </ListBox>
        </Popover>
      </Select>
    </div>
  )
}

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
export function AccountPicker({ value, onChange }: { value: string | null; onChange(id: string | null): void }) {
  const t = useT()
  const api = useApi()
  const [text, setText] = useState('')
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
      isRequired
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
