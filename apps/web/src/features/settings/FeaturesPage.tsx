import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Cell, Column, Dialog, FieldError, Form, Heading, Label, Modal, ModalOverlay, Row, Table, TableBody, TableHeader, TextArea, TextField } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { FeatureFlag, FeatureFlagUpdate } from '../../api/types'
import { useI18n, useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { ProblemAlert } from '../../components/ProblemAlert'
import { ConflictAlert } from '../../components/ConflictAlert'
import { Skeleton } from '../../components/Skeleton'
import { Changed } from './ChangedCell'
import ui from '../../components/ui.module.css'
import { SubmitButton } from '../../components/SubmitButton'

// Moduly a funkce (UX 12, ADR-34, ADR-137, ADR-151, ADR-155). Kill switch každého modulu a funkční flagy. Moduly, které
// vypnout nejde, mají štítek a žádnou akci. Funkce bez předpokladu má vypínač zablokovaný s vysvětlením. Změna vyžaduje
// důvod, který se zapíše do auditu, a projeví se během několika sekund.
export function FeaturesPage() {
  const t = useT()
  const api = useApi()
  const flags = useQuery({ queryKey: ['features'], queryFn: () => api.get<{ items: FeatureFlag[] }>('/v1/settings/features') })
  const [edited, setEdited] = useState<FeatureFlag | null>(null)
  const name = (f: FeatureFlag) => (f.kind === 'module' ? t('features.module_name', { module: f.module_id }) : t('features.feature_name', { feature: f.key.slice('feature.'.length) }))
  // Zapnutí funkce bez předpokladu API odmítne, proto ho UI ani nenabídne (ADR-155).
  const blockedFeature = (f: FeatureFlag) => f.kind === 'feature' && !f.enabled && !f.capability_available
  return (
    <section aria-labelledby="features-title">
      <h2 id="features-title">{t('settings.features')}</h2>
      <p className={ui.hint}>{t('features.intro')}</p>
      {flags.isPending ? (
        <Skeleton lines={6} label={t('common.loading')} />
      ) : flags.error ? (
        <ProblemAlert error={flags.error} />
      ) : (
        <div className={ui.tableContainer}>
          <Table aria-labelledby="features-title" className={ui.table}>
            <TableHeader>
              <Column isRowHeader>{t('features.name')}</Column>
              <Column>{t('features.kind')}</Column>
              <Column>{t('common.status')}</Column>
              <Column>{t('mail.changed')}</Column>
              <Column>{t('attachments.field_actions')}</Column>
            </TableHeader>
            <TableBody items={flags.data.items.map((f) => ({ ...f, id: f.key }))} dependencies={[t]}>
              {(f) => (
                <Row id={f.id}>
                  <Cell>{name(f)}</Cell>
                  <Cell>{t('features.kind_value', { kind: f.kind })}</Cell>
                  <Cell>
                    {f.enabled ? t('features.on') : t('features.off')}
                    {f.locked ? <span className={ui.badge}> {t('features.locked')}</span> : null}
                  </Cell>
                  <Cell>
                    <Changed by={f.changed_by} at={f.changed_at} />
                  </Cell>
                  <Cell>
                    {f.locked ? (
                      '—'
                    ) : blockedFeature(f) ? (
                      <span className={ui.hint}>{t('features.capability_missing', { capability: t('features.capability_name', { capability: f.requires_capability ?? '' }) })}</span>
                    ) : (
                      <Button className={ui.button} onPress={() => setEdited(f)} aria-label={t(f.enabled ? 'features.disable_named' : 'features.enable_named', { name: name(f) })}>
                        {f.enabled ? t('features.disable') : t('features.enable')}
                      </Button>
                    )}
                  </Cell>
                </Row>
              )}
            </TableBody>
          </Table>
        </div>
      )}
      {edited && flags.data ? <FeatureDialog flag={edited} all={flags.data.items} name={name(edited)} onClose={() => setEdited(null)} /> : null}
    </section>
  )
}

// Potvrzení změny s povinným důvodem. Vypnutí modulu vyjmenuje důsledky a závislé moduly. Dokud je některý závislý
// modul zapnutý, nebo je při zapnutí vypnutá některá závislost, dialog změnu nedovolí a řekne, co udělat dřív (ADR-155).
function FeatureDialog({ flag, all, name, onClose }: { flag: FeatureFlag; all: FeatureFlag[]; name: string; onClose(): void }) {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const session = useSession()
  const queryClient = useQueryClient()
  const enabling = !flag.enabled
  const moduleOn = (id: string) => all.find((f) => f.key === `module.${id}`)?.enabled ?? true
  const moduleNames = (ids: string[]) => i18n.list(ids.map((id) => t('features.module_name', { module: id })))
  // Moduly, které změnu blokují: při vypnutí zapnuté závislé moduly, při zapnutí vypnuté závislosti.
  const blocking = flag.kind !== 'module' ? [] : enabling ? flag.depends_on.filter((id) => !moduleOn(id)) : flag.dependents.filter(moduleOn)
  const save = useMutation({
    mutationFn: (reason: string) =>
      api.put<FeatureFlag>(`/v1/settings/features/${flag.key}`, { enabled: enabling, reason } satisfies FeatureFlagUpdate, flag.version > 0 ? { ifMatch: flag.version } : {}),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['features'] })
      onClose()
      // Navigace a sekce se přepočítají podle nových flagů.
      session.refresh()
    },
  })
  const conflict = save.error instanceof ApiError && save.error.status === 412
  const reload = async () => {
    await queryClient.invalidateQueries({ queryKey: ['features'] })
    onClose()
  }
  return (
    <ModalOverlay className={ui.overlay} isOpen onOpenChange={(o) => !o && onClose()} isDismissable>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{t(enabling ? 'features.enable_title' : 'features.disable_title', { name })}</Heading>
          <Form
            onSubmit={(e) => {
              e.preventDefault()
              save.mutate(String(new FormData(e.currentTarget).get('reason') ?? '').trim())
            }}
          >
            {conflict ? <ConflictAlert onReload={() => void reload()} /> : <ProblemAlert error={save.error} listErrors />}
            {blocking.length ? (
              <p role="note" className={ui.alert}>
                {t(enabling ? 'features.requires_blocking' : 'features.dependents_blocking', { modules: moduleNames(blocking) })}
              </p>
            ) : null}
            {flag.kind === 'module' && !enabling ? (
              <>
                <p>{t('features.disable_consequences')}</p>
                <ul>
                  <li>{t('features.consequence_operations')}</li>
                  <li>{t('features.consequence_handlers')}</li>
                  <li>{t('features.consequence_erasure')}</li>
                </ul>
                {flag.dependents.length ? <p className={ui.hint}>{t('features.dependents_list', { modules: moduleNames(flag.dependents) })}</p> : null}
              </>
            ) : null}
            <p className={ui.hint}>{t('features.propagation')}</p>
            <TextField name="reason" isRequired maxLength={500} className={ui.field}>
              <Label>{t('settings.reason')}</Label>
              <TextArea rows={2} />
              <span className={ui.hint}>{t('settings.reason_hint')}</span>
              <FieldError className={ui.fieldError} />
            </TextField>
            <div className={ui.actions}>
              <Button className={ui.button} slot="close">
                {t('common.cancel')}
              </Button>
              <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={save.isPending || blocking.length > 0}>
                {enabling ? t('features.enable') : t('features.disable')}
              </SubmitButton>
            </div>
          </Form>
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}
