import { useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Checkbox, Dialog, FieldError, Form, Heading, Input, Label, ListBox, ListBoxItem, Modal, ModalOverlay, Popover, Select, SelectValue, TextField } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { Contact, ErasureRequest, ErasureRequestCreate, Lead, RecordLink } from '../../api/types'
import { useT } from '../../i18n/I18n'
import { ProblemAlert } from '../../components/ProblemAlert'
import { contactName } from '../contacts/names'
import ui from '../../components/ui.module.css'
import { SubmitButton } from '../../components/SubmitButton'

type Subject = 'contact' | 'lead'
export const ERASURE_REASONS: ErasureRequestCreate['reason_code'][] = ['subject_request', 'consent_withdrawn', 'objection', 'unlawful_processing', 'retention_expired', 'other']
const TICKET = /^[A-Za-z0-9._/-]{1,64}$/

// Žádost o výmaz osobních údajů ze stránky kontaktu nebo leadu (ADR-59, ADR-83, ADR-89). Žádost nemá volný text,
// jen kód důvodu a odkaz na tiket. Propojené záznamy téže osoby se zahrnou jen po výslovném výběru.
export function ErasureRequestDialog({ subjectType, subjectId, onClose }: { subjectType: Subject; subjectId: string; onClose(): void }) {
  const t = useT()
  const api = useApi()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [reason, setReason] = useState<ErasureRequestCreate['reason_code']>('subject_request')
  const [linked, setLinked] = useState<string[]>([])
  const links = useQuery({
    queryKey: ['record-links', subjectType, subjectId],
    queryFn: () => api.get<{ items: RecordLink[] }>('/v1/record-links', { entity_type: subjectType, record_id: subjectId }),
  })
  const others = (links.data?.items ?? []).filter((l) => l.status === 'active').flatMap((l) => l.record_ids.filter((id) => id !== subjectId))
  const key = useRef(crypto.randomUUID())
  const create = useMutation({
    mutationFn: (body: ErasureRequestCreate) => api.post<ErasureRequest>('/v1/privacy/erasure-requests', body, { idempotencyKey: key.current }),
    onSuccess: async () => {
      key.current = crypto.randomUUID()
      for (const k of [['erasure-requests'], [subjectType, subjectId]]) await queryClient.invalidateQueries({ queryKey: k })
      onClose()
      navigate('/settings/privacy')
    },
  })
  const fieldErrors = create.error instanceof ApiError && create.error.status === 422 ? create.error.fieldErrors() : {}
  return (
    <ModalOverlay className={ui.overlay} isOpen onOpenChange={(o) => !o && onClose()} isDismissable>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog} role="alertdialog">
          <Heading slot="title">{t('privacy.create_title')}</Heading>
          <Form
            validationErrors={fieldErrors}
            onSubmit={(e) => {
              e.preventDefault()
              const ticket = String(new FormData(e.currentTarget).get('ticket_ref') ?? '').trim()
              create.mutate({ subject_type: subjectType, subject_id: subjectId, reason_code: reason, ...(ticket ? { ticket_ref: ticket } : {}), ...(linked.length ? { include_linked_ids: linked } : {}) })
            }}
          >
            {create.error && !Object.keys(fieldErrors).length ? <ProblemAlert error={create.error} listErrors /> : null}
            <p>{t('privacy.create_text')}</p>
            <Select selectedKey={reason} onSelectionChange={(k) => setReason(k as ErasureRequestCreate['reason_code'])} className={ui.field}>
              <Label>{t('privacy.field_reason')}</Label>
              <Button>
                <SelectValue />
              </Button>
              <Popover className={ui.popover}>
                <ListBox className={ui.listBox}>
                  {ERASURE_REASONS.map((r) => (
                    <ListBoxItem key={r} id={r} className={ui.option}>
                      {t('privacy.reason', { reason: r })}
                    </ListBoxItem>
                  ))}
                </ListBox>
              </Popover>
            </Select>
            <TextField
              name="ticket_ref"
              isRequired={reason === 'other'}
              className={ui.field}
              validate={(v) => (v && !TICKET.test(v) ? t('privacy.ticket_invalid') : null)}
            >
              <Label>{t('privacy.field_ticket')}</Label>
              <Input />
              <span className={ui.hint}>{t('privacy.ticket_hint')}</span>
              <FieldError className={ui.fieldError} />
            </TextField>
            {others.length ? (
              <fieldset className={ui.field}>
                <legend>{t('privacy.linked')}</legend>
                <p className={ui.hint}>{t('privacy.linked_hint')}</p>
                {others.map((id) => (
                  <Checkbox key={id} className={ui.checkbox} isSelected={linked.includes(id)} onChange={(v) => setLinked((l) => (v ? [...l, id] : l.filter((x) => x !== id)))}>
                    <LinkedName type={subjectType} id={id} />
                  </Checkbox>
                ))}
              </fieldset>
            ) : null}
            <p className={ui.hint}>{t('privacy.lock_hint')}</p>
            <div className={ui.actions}>
              <Button className={ui.button} slot="close">
                {t('common.cancel')}
              </Button>
              <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={create.isPending}>
                {t('privacy.create_submit')}
              </SubmitButton>
            </div>
          </Form>
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}

export function LinkedName({ type, id }: { type: Subject; id: string }) {
  const t = useT()
  const api = useApi()
  const record = useQuery({ queryKey: [type, id], queryFn: () => api.get<Contact | Lead>(`/v1/${type === 'contact' ? 'contacts' : 'leads'}/${id}`), retry: false })
  return <>{record.data ? contactName(record.data, t) : t('privacy.record', { type })}</>
}
