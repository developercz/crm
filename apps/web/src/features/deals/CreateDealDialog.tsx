import { useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Button, Dialog, FieldError, Form, Heading, Input, Label, ListBox, ListBoxItem, Modal, ModalOverlay, Popover, Select, SelectValue, TextField } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { Deal, DealCreate, Pipeline } from '../../api/types'
import { usePipelines } from '../../api/hooks'
import { localized, useI18n, useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { ProblemAlert } from '../../components/ProblemAlert'
import { AmountField } from './fields'
import { AccountPicker, OwnerField } from '../../components/fields'
import { openStages } from './stages'
import ui from '../../components/ui.module.css'
import { SubmitButton } from '../../components/SubmitButton'
import { useCustomForm } from '../customFields/useCustomForm'
import { LayoutFields, type StandardInputs } from '../layouts/LayoutFields'
import { useFormLayout } from '../layouts/useFormLayout'
import { useRuleCheck, useStableErrors } from '../layouts/useRuleCheck'

// Fáze, ve kterých smí obchod vzniknout: otevřené fáze před první fází s branou, protože brána platí
// pro svou fázi i všechny pozdější (ADR-72).
export function creationStages(p: Pipeline) {
  const stages = openStages(p)
  const firstGated = stages.findIndex((s) => (s.gates ?? []).length > 0)
  return firstGated === -1 ? stages : stages.slice(0, firstGated)
}

// Založení obchodu (UX 6.4). Z pohledu Obchody s výběrem firmy, ze stránky firmy s firmou předvyplněnou.
export function CreateDealDialog({ isOpen, onOpenChange, accountId }: { isOpen: boolean; onOpenChange(open: boolean): void; accountId?: string }) {
  const t = useT()
  const i18n = useI18n()
  const { locale } = i18n
  const api = useApi()
  const { user } = useSession()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { pipelines } = usePipelines(isOpen)
  const [account, setAccount] = useState<string | null>(accountId ?? null)
  const [pipelineId, setPipelineId] = useState<string | null>(null)
  const pipeline = pipelines.find((p) => p.id === pipelineId) ?? pipelines[0]
  const stages = pipeline ? creationStages(pipeline) : []
  // Jeden klíč na jeden pokus o založení (UX 9).
  const idempotencyKey = useRef(crypto.randomUUID())
  const create = useMutation({
    mutationFn: (body: DealCreate) => api.post<Deal>('/v1/deals', body, { idempotencyKey: idempotencyKey.current }),
    onSuccess: async (deal) => {
      idempotencyKey.current = crypto.randomUUID()
      await queryClient.invalidateQueries({ queryKey: ['deals'] })
      onOpenChange(false)
      navigate(`/deals/${deal.id}`)
    },
  })
  const fieldErrors = create.error instanceof ApiError ? create.error.fieldErrors() : {}
  const custom = useCustomForm('deal')
  const rules = useRuleCheck('deal', 'create', null)
  const standard: StandardInputs = {
    name: () => (
      <TextField name="name" isRequired maxLength={200} className={ui.field} autoFocus>
        <Label>{t('deals.field_name')}</Label>
        <Input />
        <FieldError className={ui.fieldError} />
      </TextField>
    ),
    ...(accountId ? {} : { account_id: () => <AccountPicker value={account} onChange={setAccount} /> }),
    pipeline_id: () => (
      <Select name="pipeline_id" isRequired selectedKey={pipeline?.id ?? null} onSelectionChange={(k) => setPipelineId(String(k))} className={ui.field}>
        <Label>{t('deals.field_pipeline')}</Label>
        <Button>
          <SelectValue />
        </Button>
        <Popover className={ui.popover}>
          <ListBox className={ui.listBox}>
            {pipelines.map((p) => (
              <ListBoxItem key={p.id} id={p.id} className={ui.option}>
                {localized(p.name, p.name_translations, locale)}
              </ListBoxItem>
            ))}
          </ListBox>
        </Popover>
      </Select>
    ),
    stage_id: () => (
      <Select key={pipeline?.id} name="stage_id" isRequired defaultSelectedKey={stages[0]?.id} className={ui.field}>
        <Label>{t('deals.field_stage')}</Label>
        <Button>
          <SelectValue />
        </Button>
        <span className={ui.hint}>{t('deals.create_stage_hint')}</span>
        <Popover className={ui.popover}>
          <ListBox className={ui.listBox}>
            {stages.map((s) => (
              <ListBoxItem key={s.id} id={s.id} className={ui.option}>
                {localized(s.name, s.name_translations, locale)}
              </ListBoxItem>
            ))}
          </ListBox>
        </Popover>
      </Select>
    ),
    amount: () => <AmountField />,
    expected_close_date: ({ required }) => (
      <TextField name="expected_close_date" type="date" isRequired={required} className={ui.field}>
        <Label>{t('deals.field_expected_close')}</Label>
        <Input />
        <FieldError className={ui.fieldError} />
      </TextField>
    ),
    owner_id: () => <OwnerField defaultOwner={user.id} />,
  }
  const layout = useFormLayout('deal', Object.keys(standard), custom.fields)
  const build = (data: FormData): DealCreate | null => {
    const collected = custom.collect(data, layout.requiredCustom)
    if (!collected) return null
    const amount = i18n.parseAmount(String(data.get('amount')))
    if (!pipeline || !account || !amount) return null
    const close = String(data.get('expected_close_date') ?? '')
    return {
      name: String(data.get('name')).trim(),
      account_id: account,
      pipeline_id: pipeline.id,
      stage_id: String(data.get('stage_id')),
      amount: { amount, currency: String(data.get('currency')) },
      owner_id: String(data.get('owner_id')),
      ...(close ? { expected_close_date: close } : {}),
      ...(collected.custom ? { custom: collected.custom } : {}),
    }
  }
  const submit = (data: FormData) => {
    const body = build(data)
    if (!body || !rules.check(body)) return
    create.mutate(body)
  }
  const errors = useStableErrors({ ...fieldErrors, ...custom.errors, ...rules.errors })
  return (
    <ModalOverlay className={ui.overlay} isOpen={isOpen} onOpenChange={onOpenChange} isDismissable>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{t('deals.create_title')}</Heading>
          <Form
            validationErrors={errors}
            onSubmit={(e) => {
              e.preventDefault()
              submit(new FormData(e.currentTarget))
            }}
          >
            {create.error && !Object.keys(fieldErrors).length ? <ProblemAlert error={create.error} listErrors /> : null}
            <LayoutFields layout={layout} standard={standard} custom={custom} errors={errors} create onFieldChange={(form) => rules.recheck(build(new FormData(form)))} />
            <div className={ui.actions}>
              <Button className={ui.button} slot="close">
                {t('common.cancel')}
              </Button>
              <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={create.isPending || !pipeline}>
                {t('deals.create_submit')}
              </SubmitButton>
            </div>
          </Form>
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}
