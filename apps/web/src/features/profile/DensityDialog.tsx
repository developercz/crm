import { useState } from 'react'
import { Button, Dialog, Heading, Label, Modal, ModalOverlay, Radio, RadioGroup } from 'react-aria-components'
import { useT } from '../../i18n/I18n'
import { applyDensity, storedDensity, type Density } from './density'
import ui from '../../components/ui.module.css'

// Volba hustoty zobrazení v profilu (UX 14). Projeví se hned.
export function DensityDialog({ onClose }: { onClose(): void }) {
  const t = useT()
  const [density, setDensity] = useState<Density>(storedDensity())
  return (
    <ModalOverlay className={ui.overlay} isOpen onOpenChange={(o) => !o && onClose()} isDismissable>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{t('profile.density_title')}</Heading>
          <RadioGroup
            className={ui.field}
            value={density}
            onChange={(v) => {
              setDensity(v as Density)
              applyDensity(v as Density)
            }}
          >
            <Label>{t('profile.density')}</Label>
            <Radio value="compact" className={ui.radio}>
              {t('profile.density_compact')}
            </Radio>
            <Radio value="comfortable" className={ui.radio}>
              {t('profile.density_comfortable')}
            </Radio>
          </RadioGroup>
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
