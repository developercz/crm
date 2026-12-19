import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Cell, Column, Dialog, FieldError, Form, Heading, Label, Modal, ModalOverlay, Row, Table, TableBody, TableHeader, TextArea, TextField } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { FeatureFlag, FeatureFlagUpdate } from '../../api/types'
import { useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { ProblemAlert } from '../../components/ProblemAlert'
import { ConflictAlert } from '../../components/ConflictAlert'
import { Skeleton } from '../../components/Skeleton'
import { Changed } from './ChangedCell'
import ui from '../../components/ui.module.css'

// Moduly a funkce (UX 12, ADR-34, ADR-137, ADR-151). Kill switch každého modulu a funkční flagy. Moduly, které vypnout
// nejde, mají štítek a žádnou akci. Změna vyžaduje důvod, který se zapíše do auditu, a projeví se během několika sekund.
export function FeaturesPage() {
  const t = useT()
  const api = useApi()
  const flags = useQuery({ queryKey: ['features'], queryFn: () => api.get<{ items: FeatureFlag[] }>('/v1/settings/features') })
  const [edited, setEdited] = useState<FeatureFlag | null>(null)
  const name = (f: FeatureFlag) => (f.kind === 'module' ? t('features.module_name', { module: f.module_id }) : t('features.feature_name', { feature: f.key.slice('feature.'.length) }))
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
      {edited ? <FeatureDialog flag={edited} name={name(edited)} onClose={() => setEdited(null)} /> : null}
    </section>
  )
}

// Potvrzení změny s povinným důvodem. Vypnutí modulu vyjmenuje důsledky, zapnutí pravidel podle marže varuje,
// že bez nákupních cen z ERP se podmínka marže splní u každého obchodu se slevou (ADR-81).
function FeatureDialog({ flag, name, onClose }: { flag: FeatureFlag; name: string; onClose(): void }) {
  const t = useT()
  const api = useApi()
  const session = useSession()
  const queryClient = useQueryClient()
  const enabling = !flag.enabled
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
            {flag.kind === 'module' && !enabling ? (
              <>
                <p>{t('features.disable_consequences')}</p>
                <ul>
                  <li>{t('features.consequence_operations')}</li>
                  <li>{t('features.consequence_handlers')}</li>
                  <li>{t('features.consequence_erasure')}</li>
                </ul>
              </>
            ) : null}
            {flag.key === 'feature.margin_rules' && enabling ? (
              <p role="note" className={ui.alert}>
                {t('features.margin_warning')}
              </p>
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
              <Button type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={save.isPending}>
                {enabling ? t('features.enable') : t('features.disable')}
              </Button>
            </div>
          </Form>
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}
