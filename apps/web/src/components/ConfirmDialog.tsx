import { Button, Dialog, Heading, Modal, ModalOverlay } from 'react-aria-components'
import { useT } from '../i18n/I18n'
import { ProblemAlert } from './ProblemAlert'
import ui from './ui.module.css'

// Potvrzení nevratné akce s popisem důsledku a tlačítkem pojmenovaným podle akce, ne „OK“ (UX 8).
export function ConfirmDialog(props: { isOpen: boolean; onOpenChange(open: boolean): void; title: string; text: string; action: string; pending: boolean; error: unknown; onConfirm(): void }) {
  const t = useT()
  return (
    <ModalOverlay className={ui.overlay} isOpen={props.isOpen} onOpenChange={props.onOpenChange} isDismissable>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog} role="alertdialog">
          <Heading slot="title">{props.title}</Heading>
          <ProblemAlert error={props.error} />
          <p>{props.text}</p>
          <div className={ui.actions}>
            <Button className={ui.button} slot="close" autoFocus>
              {t('common.cancel')}
            </Button>
            <Button className={`${ui.button} ${ui.primary}`} isDisabled={props.pending} onPress={props.onConfirm}>
              {props.action}
            </Button>
          </div>
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}
