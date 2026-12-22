import { useState } from 'react'
import { Button, Dialog, FieldError, Form, Heading, Input, Label, ListBox, ListBoxItem, Modal, ModalOverlay, Popover, Radio, RadioGroup, Select, SelectValue, Text, TextArea, TextField } from 'react-aria-components'
import { ApiError } from '../../api/client'
import type { Deal, DealStageChange, Pipeline } from '../../api/types'
import { useReasonCodes } from '../../api/hooks'
import { localized, useI18n, useT } from '../../i18n/I18n'
import { ProblemAlert } from '../../components/ProblemAlert'
import { lostStage, today, wonStage } from './stages'
import ui from '../../components/ui.module.css'
import styles from './Deal.module.css'
import { SubmitButton } from '../../components/SubmitButton'

type DialogProps = {
  deal: Deal
  pipeline: Pipeline
  isOpen: boolean
  onOpenChange(open: boolean): void
  pending: boolean
  error: unknown
  onSubmit(change: DealStageChange): void
}

const fieldErrorsOf = (error: unknown) => (error instanceof ApiError && error.status === 422 ? error.fieldErrors() : {})

// Uzavření obchodu výhrou nebo prohrou (UX 6.4, ADR-46, ADR-47, ADR-91). U uzavřeného obchodu je to změna výsledku,
// tedy znovuotevření a nové uzavření, a vyžaduje důvod (ADR-69).
export function CloseDialog({ deal, pipeline, isOpen, onOpenChange, pending, error, onSubmit }: DialogProps) {
  const t = useT()
  const i18n = useI18n()
  const changing = deal.status !== 'open'
  const [outcome, setOutcome] = useState<'won' | 'lost'>(deal.status === 'won' ? 'lost' : 'won')
  const [reasonCode, setReasonCode] = useState<string | null>(null)
  const reasons = useReasonCodes('deal_loss', isOpen)
  const won = wonStage(pipeline)
  const lost = lostStage(pipeline)
  const submit = (data: FormData) => {
    const stage = outcome === 'won' ? won : lost
    if (!stage) return
    const note = String(data.get('loss_note') ?? '').trim()
    const reason = String(data.get('reason') ?? '').trim()
    onSubmit({
      stage_id: stage.id,
      closed_at: String(data.get('closed_at')),
      ...(outcome === 'lost' ? { loss_reason_code: reasonCode ?? '', ...(note ? { loss_note: note } : {}) } : {}),
      ...(changing ? { reason } : {}),
    })
  }
  const fieldErrors = fieldErrorsOf(error)
  return (
    <ModalOverlay className={ui.overlay} isOpen={isOpen} onOpenChange={onOpenChange} isDismissable>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{changing ? t('deals.change_outcome_title') : t('deals.close_title')}</Heading>
          <Form
            validationErrors={fieldErrors}
            onSubmit={(e) => {
              e.preventDefault()
              submit(new FormData(e.currentTarget))
            }}
          >
            {error && !Object.keys(fieldErrors).length ? <ProblemAlert error={error} listErrors /> : null}
            <RadioGroup className={ui.field} value={outcome} onChange={(v) => setOutcome(v as 'won' | 'lost')}>
              <Label>{t('deals.outcome')}</Label>
              <div className={styles.radios}>
                <Radio value="won" className={styles.radio} isDisabled={!won || deal.status === 'won'}>
                  {t('deals.outcome_won')}
                </Radio>
                <Radio value="lost" className={styles.radio} isDisabled={!lost || deal.status === 'lost'}>
                  {t('deals.outcome_lost')}
                </Radio>
              </div>
            </RadioGroup>
            <TextField name="closed_at" type="date" isRequired defaultValue={today(i18n.timeZone)} className={ui.field}>
              <Label>{t('deals.field_closed_at')}</Label>
              <Input />
              <FieldError className={ui.fieldError} />
            </TextField>
            {outcome === 'won' ? (
              // Skutečná částka výhry je částka obchodu, jinou zapíše jen oprava (ADR-91).
              <p className={ui.hint}>{t('deals.actual_amount_hint', { amount: i18n.money(deal.amount.amount, deal.amount.currency) })}</p>
            ) : (
              <>
                <Select name="loss_reason_code" isRequired selectedKey={reasonCode} onSelectionChange={(k) => setReasonCode(k === null ? null : String(k))} className={ui.field}>
                  <Label>{t('deals.field_loss_reason')}</Label>
                  <Button>
                    <SelectValue />
                  </Button>
                  <FieldError className={ui.fieldError} />
                  <Popover className={ui.popover}>
                    <ListBox className={ui.listBox}>
                      {reasons.codes.map((c) => (
                        <ListBoxItem key={c.code} id={c.code} className={ui.option}>
                          {localized(c.label, c.label_translations, i18n.locale)}
                        </ListBoxItem>
                      ))}
                    </ListBox>
                  </Popover>
                </Select>
                <TextField name="loss_note" maxLength={500} className={ui.field}>
                  <Label>{t('deals.field_loss_note')}</Label>
                  <TextArea rows={3} />
                </TextField>
              </>
            )}
            {changing ? <ReasonField /> : null}
            <div className={ui.actions}>
              <Button className={ui.button} slot="close">
                {t('common.cancel')}
              </Button>
              <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={pending}>
                {outcome === 'won' ? t('deals.close_won_submit') : t('deals.close_lost_submit')}
              </SubmitButton>
            </div>
          </Form>
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}

// Znovuotevření uzavřeného obchodu do otevřené fáze s povinným důvodem (ADR-41, ADR-84).
export function ReopenDialog({ deal, pipeline, stageId, isOpen, onOpenChange, pending, error, onSubmit }: DialogProps & { stageId: string }) {
  const t = useT()
  const { locale } = useI18n()
  const stage = pipeline.stages.find((s) => s.id === stageId)
  const fieldErrors = fieldErrorsOf(error)
  return (
    <ModalOverlay className={ui.overlay} isOpen={isOpen} onOpenChange={onOpenChange} isDismissable>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{t('deals.reopen_title')}</Heading>
          <Form
            validationErrors={fieldErrors}
            onSubmit={(e) => {
              e.preventDefault()
              onSubmit({ stage_id: stageId, reason: String(new FormData(e.currentTarget).get('reason')).trim() })
            }}
          >
            {error && !Object.keys(fieldErrors).length ? <ProblemAlert error={error} listErrors /> : null}
            <p>{t('deals.reopen_text', { stage: stage ? localized(stage.name, stage.name_translations, locale) : '', name: deal.name })}</p>
            <ReasonField />
            <div className={ui.actions}>
              <Button className={ui.button} slot="close">
                {t('common.cancel')}
              </Button>
              <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={pending}>
                {t('deals.reopen_submit')}
              </SubmitButton>
            </div>
          </Form>
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}

function ReasonField() {
  const t = useT()
  return (
    <TextField name="reason" isRequired maxLength={500} className={ui.field}>
      <Label>{t('deals.field_reason')}</Label>
      <TextArea rows={2} />
      <Text slot="description" className={ui.hint}>
        {t('deals.reason_hint')}
      </Text>
      <FieldError className={ui.fieldError} />
    </TextField>
  )
}
