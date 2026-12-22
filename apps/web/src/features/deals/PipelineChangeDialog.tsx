import { useState } from 'react'
import { Button, Dialog, FieldError, Form, Heading, Label, ListBox, ListBoxItem, Modal, ModalOverlay, Popover, Select, SelectValue, TextArea, TextField } from 'react-aria-components'
import { ApiError } from '../../api/client'
import type { Deal, DealPipelineChange } from '../../api/types'
import { usePipelines } from '../../api/hooks'
import { localized, useI18n, useT } from '../../i18n/I18n'
import { ProblemAlert } from '../../components/ProblemAlert'
import { creationStages } from './CreateDealDialog'
import ui from '../../components/ui.module.css'
import { SubmitButton } from '../../components/SubmitButton'

// Změna pipeline otevřeného obchodu (UX 6.4, ADR-87). Nabídne jen otevřené fáze cílové pipeline bez bran, stejně jako
// při založení obchodu. Podprocesy a schválení zůstávají a brány nové pipeline se kontrolují při dalším přechodu vpřed.
export function PipelineChangeDialog({ deal, isOpen, onOpenChange, pending, error, onSubmit }: { deal: Deal; isOpen: boolean; onOpenChange(open: boolean): void; pending: boolean; error: unknown; onSubmit(b: DealPipelineChange): void }) {
  const t = useT()
  const { locale } = useI18n()
  const { pipelines } = usePipelines(isOpen)
  const others = pipelines.filter((p) => p.id !== deal.pipeline_id)
  const [pipelineId, setPipelineId] = useState<string | null>(null)
  const target = others.find((p) => p.id === pipelineId) ?? others[0]
  const stages = target ? creationStages(target) : []
  const [stageId, setStageId] = useState<string | null>(null)
  const stage = stages.find((s) => s.id === stageId) ?? stages[0]
  const fieldErrors = error instanceof ApiError && error.status === 422 ? error.fieldErrors() : {}
  return (
    <ModalOverlay className={ui.overlay} isOpen={isOpen} onOpenChange={onOpenChange} isDismissable>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{t('deals.pipeline_change_title')}</Heading>
          <Form
            validationErrors={fieldErrors}
            onSubmit={(e) => {
              e.preventDefault()
              if (!target || !stage) return
              onSubmit({ pipeline_id: target.id, stage_id: stage.id, reason: String(new FormData(e.currentTarget).get('reason')).trim() })
            }}
          >
            {error && !Object.keys(fieldErrors).length ? <ProblemAlert error={error} listErrors /> : null}
            {!others.length ? (
              <p className={ui.hint}>{t('deals.pipeline_change_none')}</p>
            ) : (
              <>
                <Select selectedKey={target?.id ?? null} onSelectionChange={(k) => { setPipelineId(String(k)); setStageId(null) }} className={ui.field}>
                  <Label>{t('deals.field_pipeline')}</Label>
                  <Button>
                    <SelectValue />
                  </Button>
                  <Popover className={ui.popover}>
                    <ListBox className={ui.listBox}>
                      {others.map((p) => (
                        <ListBoxItem key={p.id} id={p.id} className={ui.option}>
                          {localized(p.name, p.name_translations, locale)}
                        </ListBoxItem>
                      ))}
                    </ListBox>
                  </Popover>
                </Select>
                <Select selectedKey={stage?.id ?? null} onSelectionChange={(k) => setStageId(String(k))} className={ui.field}>
                  <Label>{t('deals.field_stage')}</Label>
                  <Button>
                    <SelectValue />
                  </Button>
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
                <p className={ui.hint}>{t('deals.pipeline_change_hint')}</p>
                <TextField name="reason" isRequired maxLength={500} className={ui.field}>
                  <Label>{t('deals.field_reason')}</Label>
                  <TextArea rows={2} />
                  <FieldError className={ui.fieldError} />
                </TextField>
              </>
            )}
            <div className={ui.actions}>
              <Button className={ui.button} slot="close">
                {t('common.cancel')}
              </Button>
              <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={pending || !target || !stage}>
                {t('deals.pipeline_change')}
              </SubmitButton>
            </div>
          </Form>
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}
