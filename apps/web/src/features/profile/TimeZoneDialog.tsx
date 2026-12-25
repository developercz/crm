import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, ComboBox, Dialog, Form, Heading, Input, Label, ListBox, ListBoxItem, Modal, ModalOverlay, Popover } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import type { LegalEntity, UserPreferences } from '../../api/types'
import { useT } from '../../i18n/I18n'
import { ProblemAlert } from '../../components/ProblemAlert'
import { useSession } from '../../app/Session'
import { Skeleton } from '../../components/Skeleton'
import ui from '../../components/ui.module.css'
import { SubmitButton } from '../../components/SubmitButton'

const ENTITY = 'entity'

// Pásma IANA, která zná prohlížeč. Starší prohlížeč bez Intl.supportedValuesOf nabídne jen pásmo subjektu a vlastní pásmo.
function zones(current: string | null): string[] {
  const all = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : []
  return current && !all.includes(current) ? [current, ...all] : all
}

// Časové pásmo uživatele (ADR-178, ADR-180). Pásmo určuje pracovní den a pracovní dobu lhůt, které uživatel řeší, a zobrazení
// času v aplikaci. Bez volby platí pásmo právního subjektu, dnes výchozího subjektu. Uloží se s verzí nastavení a jazyk se
// nemění. Po uložení se relace načte znovu, aby se časy hned ukázaly v novém efektivním pásmu z /v1/users/me.
export function TimeZoneDialog({ onClose }: { onClose(): void }) {
  const t = useT()
  const api = useApi()
  const queryClient = useQueryClient()
  const session = useSession()
  const prefs = useQuery({ queryKey: ['preferences'], queryFn: () => api.get<UserPreferences>('/v1/users/me/preferences') })
  const entities = useQuery({ queryKey: ['legal-entities'], queryFn: () => api.get<{ items: LegalEntity[] }>('/v1/legal-entities') })
  const [choice, setChoice] = useState<string | null>(null)
  const current = choice ?? prefs.data?.time_zone ?? ENTITY
  const entityZone = entities.data?.items.find((e) => e.is_default)?.time_zone ?? ''
  const items = useMemo(() => [{ id: ENTITY, label: t('profile.time_zone_entity', { zone: entityZone }) }, ...zones(prefs.data?.time_zone ?? null).map((z) => ({ id: z, label: z }))], [prefs.data?.time_zone, entityZone, t])
  const save = useMutation({
    mutationFn: (p: UserPreferences) => api.put<UserPreferences>('/v1/users/me/preferences', { locale: p.locale, time_zone: current === ENTITY ? null : current }, { ifMatch: p.version }),
    onSuccess: (saved) => {
      queryClient.setQueryData(['preferences'], saved)
      onClose()
      if (saved.time_zone !== prefs.data?.time_zone) session.refresh()
    },
  })
  return (
    <ModalOverlay className={ui.overlay} isOpen onOpenChange={(o) => !o && onClose()} isDismissable>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{t('profile.time_zone_title')}</Heading>
          {!prefs.data || !entities.data ? (
            prefs.error || entities.error ? <ProblemAlert error={prefs.error ?? entities.error} /> : <Skeleton label={t('common.loading')} />
          ) : (
            <Form
              onSubmit={(e) => {
                e.preventDefault()
                save.mutate(prefs.data)
              }}
            >
              <ProblemAlert error={save.error} listErrors />
              <p className={ui.hint}>{t('profile.time_zone_hint')}</p>
              <ComboBox defaultItems={items} selectedKey={current} onSelectionChange={(k) => k !== null && setChoice(String(k))} className={ui.field}>
                <Label>{t('profile.time_zone')}</Label>
                <Input />
                <Popover className={ui.popover}>
                  <ListBox className={ui.listBox}>
                    {(z: { id: string; label: string }) => (
                      <ListBoxItem id={z.id} textValue={z.label} className={ui.option}>
                        {z.label}
                      </ListBoxItem>
                    )}
                  </ListBox>
                </Popover>
              </ComboBox>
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
