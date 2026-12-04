import { useState } from 'react'
import { Button, Dialog, Heading, Modal, ModalOverlay, Switch } from 'react-aria-components'
import { useT } from '../../i18n/I18n'
import { setShortcutsEnabled, shortcutsEnabled } from './shortcuts'
import ui from '../../components/ui.module.css'

const ROWS = ['search_global', 'search_view', 'new', 'edit', 'save', 'close', 'rows', 'open', 'go_deals', 'go_leads', 'go_work', 'help'] as const
const KEYS: Record<(typeof ROWS)[number], string> = {
  search_global: 'Ctrl+K',
  search_view: '/',
  new: 'N',
  edit: 'E',
  save: 'Ctrl+S',
  close: 'Esc',
  rows: 'J K',
  open: 'Enter',
  go_deals: 'G O',
  go_leads: 'G L',
  go_work: 'G Z',
  help: '?',
}

// Přehled zkratek s vypnutím kvůli čtečkám obrazovky (UX 11).
export function ShortcutsDialog({ onClose }: { onClose(): void }) {
  const t = useT()
  const [enabled, setEnabled] = useState(shortcutsEnabled())
  return (
    <ModalOverlay className={ui.overlay} isOpen onOpenChange={(o) => !o && onClose()} isDismissable>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{t('shortcuts.title')}</Heading>
          <Switch
            isSelected={enabled}
            onChange={(v) => {
              setEnabled(v)
              setShortcutsEnabled(v)
            }}
            className={ui.switch}
          >
            <span className={ui.switchTrack} aria-hidden="true" />
            {t('shortcuts.enabled')}
          </Switch>
          <p className={ui.hint}>{t('shortcuts.hint')}</p>
          <table className={ui.table}>
            <caption className="visually-hidden">{t('shortcuts.title')}</caption>
            <thead>
              <tr>
                <th scope="col">{t('shortcuts.key')}</th>
                <th scope="col">{t('shortcuts.action')}</th>
              </tr>
            </thead>
            <tbody>
              {ROWS.map((r) => (
                <tr key={r}>
                  <td>
                    <kbd>{KEYS[r]}</kbd>
                  </td>
                  <td>{t('shortcuts.row', { row: r })}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className={ui.actions}>
            <Button className={ui.button} slot="close">
              {t('common.close')}
            </Button>
          </div>
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}
