import { Button, FieldError, Form, Input, Label, ListBox, ListBoxItem, Popover, Select, SelectValue, TextField } from 'react-aria-components'
import { ApiError } from '../../api/client'
import type { Account, AccountUpdate } from '../../api/types'
import { useUsers } from '../../api/hooks'
import { useT } from '../../i18n/I18n'
import { ProblemAlert } from '../../components/ProblemAlert'
import ui from '../../components/ui.module.css'
import { SubmitButton } from '../../components/SubmitButton'
import { CustomFieldInputs } from '../customFields/CustomFieldInputs'
import { useCustomForm } from '../customFields/useCustomForm'

// Úprava firmy jedním uložením celého formuláře, protože PATCH nese If-Match celého záznamu (UX 6).
// Posílají se jen změněná pole. IČO a DIČ spravuje ERP a jsou jen pro čtení (ADR-55).
export function AccountForm(props: { account: Account; pending: boolean; error: unknown; onCancel(): void; onSave(changes: AccountUpdate): void }) {
  const t = useT()
  const { users } = useUsers()
  const { account } = props
  const fieldErrors = props.error instanceof ApiError ? props.error.fieldErrors() : {}
  const custom = useCustomForm('account', account.custom ?? {})
  return (
    <Form
      validationErrors={fieldErrors}
      onSubmit={(e) => {
        e.preventDefault()
        const data = new FormData(e.currentTarget)
        const collected = custom.collect(data)
        if (!collected) return
        const changes: AccountUpdate = {}
        if (collected.custom) changes.custom = collected.custom
        const name = String(data.get('name')).trim()
        const owner = String(data.get('owner_id'))
        if (name !== account.name) changes.name = name
        if (owner && owner !== account.owner_id) changes.owner_id = owner
        props.onSave(changes)
      }}
    >
      {props.error && !Object.keys(fieldErrors).length ? <ProblemAlert error={props.error} /> : null}
      <TextField name="name" defaultValue={account.name} isRequired maxLength={200} className={ui.field} autoFocus>
        <Label>{t('accounts.field_name')}</Label>
        <Input />
        <FieldError className={ui.fieldError} />
      </TextField>
      <Select name="owner_id" defaultSelectedKey={account.owner_id} isRequired className={ui.field}>
        <Label>{t('common.owner')}</Label>
        <Button>
          <SelectValue />
        </Button>
        <FieldError className={ui.fieldError} />
        <Popover>
          <ListBox items={users}>{(u) => <ListBoxItem id={u.id}>{u.display_name}</ListBoxItem>}</ListBox>
        </Popover>
      </Select>
      <CustomFieldInputs fields={custom.fields} limits={custom.limits} current={account.custom ?? {}} errors={{ ...fieldErrors, ...custom.errors }} create={false} />
      <div className={ui.actions}>
        <Button className={ui.button} onPress={props.onCancel}>
          {t('common.cancel')}
        </Button>
        <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={props.pending}>
          {t('common.save')}
        </SubmitButton>
      </div>
    </Form>
  )
}
