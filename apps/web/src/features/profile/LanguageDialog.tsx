import { useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { Button, Dialog, Form, Heading, Label, ListBox, ListBoxItem, Modal, ModalOverlay, Popover, Select, SelectValue } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import type { Locale, UserPreferences } from '../../api/types'
import { useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import ui from '../../components/ui.module.css'
import { SubmitButton } from '../../components/SubmitButton'

const COMPANY = 'company'

// Vlastní jazyk uživatele (ADR-96). Nabízí jen zapnuté jazyky, bez volby platí výchozí jazyk firmy.
// Po uložení se znovu načtou texty a formáty bez nového přihlášení.
export function LanguageDialog({ onClose }: { onClose(): void }) {
  const t = useT()
  const api = useApi()
  const { refresh } = useSession()
  const prefs = useQuery({ queryKey: ['preferences'], queryFn: () => api.get<UserPreferences>('/v1/users/me/preferences') })
  const locales = useQuery({ queryKey: ['locales', 'enabled'], queryFn: () => api.get<{ items: Locale[] }>('/v1/settings/locales') })
  const [choice, setChoice] = useState<string | null>(null)
  const save = useMutation({
    mutationFn: (p: UserPreferences) => api.put<UserPreferences>('/v1/users/me/preferences', { locale: choice === COMPANY ? null : choice }, { ifMatch: p.version }),
    onSuccess: () => {
      onClose()
      refresh()
    },
  })
  const current = choice ?? prefs.data?.locale ?? COMPANY
  return (
    <ModalOverlay className={ui.overlay} isOpen onOpenChange={(o) => !o && onClose()} isDismissable>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{t('profile.language_title')}</Heading>
          {!prefs.data || !locales.data ? (
            prefs.error || locales.error ? <ProblemAlert error={prefs.error ?? locales.error} /> : <Skeleton label={t('common.loading')} />
          ) : (
            <Form
              onSubmit={(e) => {
                e.preventDefault()
                save.mutate(prefs.data)
              }}
            >
              <ProblemAlert error={save.error} listErrors />
              <Select selectedKey={current} onSelectionChange={(k) => setChoice(String(k))} className={ui.field}>
                <Label>{t('profile.language')}</Label>
                <Button>
                  <SelectValue />
                </Button>
                <Popover className={ui.popover}>
                  <ListBox className={ui.listBox}>
                    <ListBoxItem id={COMPANY} className={ui.option}>
                      {t('profile.language_company')}
                    </ListBoxItem>
                    {locales.data.items
                      .filter((l) => l.enabled)
                      .map((l) => (
                        <ListBoxItem key={l.code} id={l.code} className={ui.option}>
                          {l.name}
                        </ListBoxItem>
                      ))}
                  </ListBox>
                </Popover>
              </Select>
              <div className={ui.actions}>
                <Button className={ui.button} slot="close">
                  {t('common.cancel')}
                </Button>
                <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={save.isPending}>
                  {t('common.save')}
                </SubmitButton>
              </div>
            </Form>
          )}
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}
