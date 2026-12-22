import { useState } from 'react'
import { Button, Dialog, FieldError, Form, Heading, Label, ListBox, ListBoxItem, Modal, ModalOverlay, Popover, Select, SelectValue, TextArea, TextField } from 'react-aria-components'
import { ApiError } from '../../api/client'
import type { LeadStatusChange } from '../../api/types'
import { useReasonCodes } from '../../api/hooks'
import { localized, useI18n, useT } from '../../i18n/I18n'
import { ProblemAlert } from '../../components/ProblemAlert'
import ui from '../../components/ui.module.css'
import { SubmitButton } from '../../components/SubmitButton'

// Diskvalifikace s povinným důvodem z číselníku lead_disqualification (ADR-47, UX 6.3).
export function DisqualifyDialog({ isOpen, onOpenChange, pending, error, onSubmit }: { isOpen: boolean; onOpenChange(open: boolean): void; pending: boolean; error: unknown; onSubmit(b: LeadStatusChange): void }) {
  const t = useT()
  const { locale } = useI18n()
  const reasons = useReasonCodes('lead_disqualification', isOpen)
  const [code, setCode] = useState<string | null>(null)
  const fieldErrors = error instanceof ApiError && error.status === 422 ? error.fieldErrors() : {}
  return (
    <ModalOverlay className={ui.overlay} isOpen={isOpen} onOpenChange={onOpenChange} isDismissable>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{t('leads.disqualify_title')}</Heading>
          <Form
            validationErrors={fieldErrors}
            onSubmit={(e) => {
              e.preventDefault()
              const note = String(new FormData(e.currentTarget).get('reason') ?? '').trim()
              onSubmit({ status: 'disqualified', reason_code: code ?? '', ...(note ? { reason: note } : {}) })
            }}
          >
            {error && !Object.keys(fieldErrors).length ? <ProblemAlert error={error} /> : null}
            <Select name="reason_code" isRequired selectedKey={code} onSelectionChange={(k) => setCode(k === null ? null : String(k))} className={ui.field}>
              <Label>{t('leads.field_disqualification_reason')}</Label>
              <Button>
                <SelectValue />
              </Button>
              <FieldError className={ui.fieldError} />
              <Popover className={ui.popover}>
                <ListBox className={ui.listBox}>
                  {reasons.codes.map((c) => (
                    <ListBoxItem key={c.code} id={c.code} className={ui.option}>
                      {localized(c.label, c.label_translations, locale)}
                    </ListBoxItem>
                  ))}
                </ListBox>
              </Popover>
            </Select>
            <TextField name="reason" maxLength={500} className={ui.field}>
              <Label>{t('leads.field_disqualification_note')}</Label>
              <TextArea rows={2} />
            </TextField>
            <div className={ui.actions}>
              <Button className={ui.button} slot="close">
                {t('common.cancel')}
              </Button>
              <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={pending}>
                {t('leads.disqualify')}
              </SubmitButton>
            </div>
          </Form>
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}
