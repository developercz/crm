import { Button } from 'react-aria-components'
import { useT } from '../i18n/I18n'
import ui from './ui.module.css'

// Záznam mezitím změnil jiný uživatel (UX 9). Přepsání nabídne jen formulář s rozepsanými hodnotami.
export function ConflictAlert({ onReload, onOverwrite }: { onReload(): void; onOverwrite?: () => void }) {
  const t = useT()
  return (
    <div role="alert" className={ui.alert}>
      <strong>{t('error.conflict')}</strong>
      <div className={ui.actions}>
        <Button className={ui.button} onPress={onReload}>
          {t('record.conflict_reload')}
        </Button>
        {onOverwrite ? (
          <Button className={`${ui.button} ${ui.primary}`} onPress={onOverwrite}>
            {t('record.conflict_overwrite')}
          </Button>
        ) : null}
      </div>
    </div>
  )
}
