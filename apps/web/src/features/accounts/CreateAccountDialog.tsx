import { useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Button, Dialog, FieldError, Form, Heading, Input, Label, Modal, ModalOverlay, Text, TextField } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { Account, AccountCreate } from '../../api/types'
import { useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { ProblemAlert } from '../../components/ProblemAlert'
import ui from '../../components/ui.module.css'
import { SubmitButton } from '../../components/SubmitButton'
import { useCustomForm } from '../customFields/useCustomForm'
import { LayoutFields, type StandardInputs } from '../layouts/LayoutFields'
import { useFormLayout } from '../layouts/useFormLayout'
import { useRuleCheck, useStableErrors } from '../layouts/useRuleCheck'

// Založení firmy. IČO se zadává jen teď, později ho spravuje ERP (ADR-55, UX 6.1).
export function CreateAccountDialog({ isOpen, onOpenChange }: { isOpen: boolean; onOpenChange(open: boolean): void }) {
  const t = useT()
  const api = useApi()
  const { user } = useSession()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  // Jeden klíč na jeden pokus o založení, opakované odeslání tedy nezaloží druhou firmu (UX 9).
  const idempotencyKey = useRef(crypto.randomUUID())
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})
  const custom = useCustomForm('account')
  const create = useMutation({
    mutationFn: (body: AccountCreate) => api.post<Account>('/v1/accounts', body, { idempotencyKey: idempotencyKey.current }),
    onSuccess: async (account) => {
      idempotencyKey.current = crypto.randomUUID()
      await queryClient.invalidateQueries({ queryKey: ['accounts'] })
      onOpenChange(false)
      navigate(`/accounts/${account.id}`)
    },
    onError: (e) => {
      setFieldErrors(e instanceof ApiError ? e.fieldErrors() : {})
    },
  })
  const rules = useRuleCheck('account', 'create', null)
  const standard: StandardInputs = {
    name: () => (
      <TextField name="name" isRequired maxLength={200} className={ui.field} autoFocus>
        <Label>{t('accounts.field_name')}</Label>
        <Input />
        <FieldError className={ui.fieldError} />
      </TextField>
    ),
    ico: ({ required }) => (
      <TextField name="ico" isRequired={required} className={ui.field} validate={(v) => (v && !/^\d{8}$/.test(v) ? t('accounts.ico_invalid') : null)}>
        <Label>{t('accounts.field_ico')}</Label>
        <Input inputMode="numeric" />
        <Text slot="description" className={ui.hint}>
          {t('accounts.ico_hint')}
        </Text>
        <FieldError className={ui.fieldError} />
      </TextField>
    ),
  }
  const layout = useFormLayout('account', Object.keys(standard), custom.fields)
  const build = (data: FormData): AccountCreate | null => {
    const ico = String(data.get('ico') ?? '').trim()
    const collected = custom.collect(data, layout.requiredCustom)
    if (!collected) return null
    return { name: String(data.get('name') ?? '').trim(), owner_id: user.id, ...(ico ? { ico } : {}), ...(collected.custom ? { custom: collected.custom } : {}) }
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
          <Heading slot="title">{t('accounts.create_title')}</Heading>
          <Form
            validationErrors={errors}
            onSubmit={(e) => {
              e.preventDefault()
              submit(new FormData(e.currentTarget))
            }}
          >
            {create.error && !Object.keys(fieldErrors).length ? <ProblemAlert error={create.error} /> : null}
            <LayoutFields layout={layout} standard={standard} custom={custom} errors={errors} create onFieldChange={(form) => rules.recheck(build(new FormData(form)))} />
            <div className={ui.actions}>
              <Button className={ui.button} onPress={() => onOpenChange(false)}>
                {t('common.cancel')}
              </Button>
              <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={create.isPending}>
                {t('accounts.create_submit')}
              </SubmitButton>
            </div>
          </Form>
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}
