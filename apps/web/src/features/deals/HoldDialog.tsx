import { Button, Dialog, FieldError, Form, Heading, Input, Label, Modal, ModalOverlay, TextArea, TextField } from 'react-aria-components'
import { ApiError } from '../../api/client'
import type { Deal, DealHold } from '../../api/types'
import { useI18n, useT } from '../../i18n/I18n'
import { ProblemAlert } from '../../components/ProblemAlert'
import { today } from './stages'
import ui from '../../components/ui.module.css'
import { SubmitButton } from '../../components/SubmitButton'

// Pozastavení nebo prodloužení pozastavení s datem obnovení v budoucnosti a důvodem (ADR-48, ADR-84).
export function HoldDialog({ deal, isOpen, onOpenChange, pending, error, onSubmit }: { deal: Deal; isOpen: boolean; onOpenChange(open: boolean): void; pending: boolean; error: unknown; onSubmit(body: DealHold): void }) {
  const t = useT()
  const { timeZone } = useI18n()
  const extending = deal.on_hold === true
  const min = today(timeZone)
  const fieldErrors = error instanceof ApiError && error.status === 422 ? error.fieldErrors() : {}
  return (
    <ModalOverlay className={ui.overlay} isOpen={isOpen} onOpenChange={onOpenChange} isDismissable>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{extending ? t('deals.hold_extend_title') : t('deals.hold_title')}</Heading>
          <Form
            validationErrors={fieldErrors}
            onSubmit={(e) => {
              e.preventDefault()
              const data = new FormData(e.currentTarget)
              onSubmit({ on_hold: true, on_hold_until: String(data.get('on_hold_until')), reason: String(data.get('reason')).trim() })
            }}
          >
            {error && !Object.keys(fieldErrors).length ? <ProblemAlert error={error} /> : null}
            <p>{t('deals.hold_text')}</p>
            <TextField
              name="on_hold_until"
              type="date"
              isRequired
              defaultValue={deal.on_hold_until ?? ''}
              className={ui.field}
              validate={(v) => (v && v <= min ? t('deals.hold_date_future') : null)}
            >
              <Label>{t('deals.field_hold_until')}</Label>
              <Input min={min} />
              <FieldError className={ui.fieldError} />
            </TextField>
            <TextField name="reason" isRequired maxLength={500} className={ui.field}>
              <Label>{t('deals.field_hold_reason')}</Label>
              <TextArea rows={2} />
              <FieldError className={ui.fieldError} />
            </TextField>
            <div className={ui.actions}>
              <Button className={ui.button} slot="close">
                {t('common.cancel')}
              </Button>
              <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={pending}>
                {extending ? t('deals.hold_extend_submit') : t('deals.hold_submit')}
              </SubmitButton>
            </div>
          </Form>
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}
