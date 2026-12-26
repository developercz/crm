import { Button, FieldError, Form, Input, Label, TextField } from 'react-aria-components'
import { ApiError } from '../../api/client'
import type { Deal, DealUpdate } from '../../api/types'
import { useI18n, useT } from '../../i18n/I18n'
import { ProblemAlert } from '../../components/ProblemAlert'
import { AmountField } from './fields'
import { OwnerField } from '../../components/fields'
import ui from '../../components/ui.module.css'
import { SubmitButton } from '../../components/SubmitButton'
import { CustomFieldInputs } from '../customFields/CustomFieldInputs'
import { useCustomForm } from '../customFields/useCustomForm'

// Úprava obchodu jedním uložením, posílají se jen změněná pole (UX 6). Fáze se mění pruhem fází.
// Částku lze měnit jen u otevřeného obchodu bez položek, s položkami je jejich součtem (ADR-53).
export function DealForm(props: { deal: Deal; pending: boolean; error: unknown; onCancel(): void; onSave(changes: DealUpdate): void }) {
  const t = useT()
  const i18n = useI18n()
  const { deal } = props
  const amountLocked = deal.has_line_items === true || deal.status !== 'open'
  const fieldErrors = props.error instanceof ApiError ? props.error.fieldErrors() : {}
  const custom = useCustomForm('deal', deal.custom ?? {})
  return (
    <Form
      validationErrors={fieldErrors}
      onSubmit={(e) => {
        e.preventDefault()
        const data = new FormData(e.currentTarget)
        const collected = custom.collect(data)
        if (!collected) return
        const changes: DealUpdate = {}
        if (collected.custom) changes.custom = collected.custom
        const name = String(data.get('name')).trim()
        if (name !== deal.name) changes.name = name
        if (!amountLocked) {
          const amount = i18n.parseAmount(String(data.get('amount')))
          const currency = String(data.get('currency'))
          if (amount && (amount !== deal.amount.amount || currency !== deal.amount.currency)) changes.amount = { amount, currency }
        }
        const close = String(data.get('expected_close_date') ?? '')
        if (close && close !== deal.expected_close_date) changes.expected_close_date = close
        const owner = String(data.get('owner_id'))
        if (owner && owner !== deal.owner_id) changes.owner_id = owner
        props.onSave(changes)
      }}
    >
      {props.error && !Object.keys(fieldErrors).length ? <ProblemAlert error={props.error} listErrors /> : null}
      <TextField name="name" defaultValue={deal.name} isRequired maxLength={200} className={ui.field} autoFocus>
        <Label>{t('deals.field_name')}</Label>
        <Input />
        <FieldError className={ui.fieldError} />
      </TextField>
      <AmountField
        defaultAmount={i18n.decimalInput(deal.amount.amount)}
        defaultCurrency={deal.amount.currency}
        isDisabled={amountLocked}
        {...(amountLocked ? { description: deal.has_line_items ? t('deals.amount_from_items') : t('deals.amount_closed') } : {})}
      />
      <TextField name="expected_close_date" type="date" defaultValue={deal.expected_close_date ?? ''} className={ui.field}>
        <Label>{t('deals.field_expected_close')}</Label>
        <Input />
        <FieldError className={ui.fieldError} />
      </TextField>
      <OwnerField defaultOwner={deal.owner_id ?? ''} />
      <CustomFieldInputs fields={custom.fields} limits={custom.limits} current={deal.custom ?? {}} errors={{ ...fieldErrors, ...custom.errors }} create={false} />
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
