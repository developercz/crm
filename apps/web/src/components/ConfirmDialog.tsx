import { Button, Dialog, Heading, Modal, ModalOverlay } from 'react-aria-components'
import { ApiError } from '../api/client'
import { useT } from '../i18n/I18n'
import { ProblemAlert } from './ProblemAlert'
import { ConflictAlert } from './ConflictAlert'
import { SubmitButton } from './SubmitButton'
import ui from './ui.module.css'

// Potvrzení nevratné akce s popisem důsledku a tlačítkem pojmenovaným podle akce, ne „OK“ (UX 8).
// S onReload ukáže konflikt 412 přes ConflictAlert, aby uživatel záznam načetl znovu a akci potvrdil nad aktuální verzí (UX 9).
export function ConfirmDialog(props: { isOpen: boolean; onOpenChange(open: boolean): void; title: string; text: string; action: string; pending: boolean; error: unknown; onConfirm(): void; onReload?: () => void }) {
  const t = useT()
  const conflict = !!props.onReload && props.error instanceof ApiError && props.error.status === 412
  return (
    <ModalOverlay className={ui.overlay} isOpen={props.isOpen} onOpenChange={props.onOpenChange} isDismissable>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog} role="alertdialog">
          <Heading slot="title">{props.title}</Heading>
          {conflict ? <ConflictAlert onReload={props.onReload!} /> : <ProblemAlert error={props.error} />}
          <p>{props.text}</p>
          <div className={ui.actions}>
            <Button className={ui.button} slot="close" autoFocus>
              {t('common.cancel')}
            </Button>
            <SubmitButton className={`${ui.button} ${ui.primary}`} isDisabled={props.pending} onPress={props.onConfirm}>
              {props.action}
            </SubmitButton>
          </div>
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}
