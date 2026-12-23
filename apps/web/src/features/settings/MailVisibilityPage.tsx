import { useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Cell, Column, Dialog, FieldError, Form, Heading, Label, Modal, ModalOverlay, Row, Switch, Table, TableBody, TableHeader, TextArea, TextField } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import type { MailVisibilitySetting, Team } from '../../api/types'
import { useUsers } from '../../api/hooks'
import { useI18n, useT } from '../../i18n/I18n'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import ui from '../../components/ui.module.css'
import styles from './Settings.module.css'
import { SubmitButton } from '../../components/SubmitButton'

type Scope = { scope_type: 'company' | 'team'; scope_id: string | null; name: string }

// Náhled metadat e-mailů podřízených (UX 12, ADR-42, ADR-109). Výchozí stav je vypnuto. Nastavení týmu má přednost
// před nastavením firmy a změna se projeví do 60 sekund. Zapnutí v pilotu podmiňuje stanovisko právníka.
export function MailVisibilityPage() {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const { nameOf } = useUsers()
  const settings = useQuery({ queryKey: ['mail-visibility'], queryFn: () => api.get<{ items: MailVisibilitySetting[] }>('/v1/settings/mail-visibility') })
  const teams = useQuery({ queryKey: ['teams'], queryFn: () => api.get<{ items: Team[] }>('/v1/org/teams', { include_archived: true }) })
  const [edited, setEdited] = useState<Scope | null>(null)
  if (settings.isPending || teams.isPending) return <Skeleton lines={4} label={t('common.loading')} />
  if (settings.error || teams.error) return <ProblemAlert error={settings.error ?? teams.error} />
  const find = (s: Scope) => settings.data.items.find((x) => x.scope_type === s.scope_type && (x.scope_id ?? null) === s.scope_id)
  const company = find({ scope_type: 'company', scope_id: null, name: '' })
  const scopes: Scope[] = [
    { scope_type: 'company', scope_id: null, name: t('mail.company') },
    ...teams.data.items.filter((x) => x.status === 'active').map((x) => ({ scope_type: 'team' as const, scope_id: x.id, name: x.name })),
  ]
  const effective = (s: Scope) => {
    const own = find(s)
    if (own) return { visible: own.manager_metadata_visible, source: 'own' as const, setting: own }
    if (s.scope_type === 'team' && company) return { visible: company.manager_metadata_visible, source: 'company' as const, setting: undefined }
    return { visible: false, source: 'default' as const, setting: undefined }
  }
  return (
    <section aria-labelledby="mail-title">
      <h2 id="mail-title">{t('settings.mail')}</h2>
      <p className={styles.pending} role="note">
        {t('mail.legal_note')}
      </p>
      <p className={ui.hint}>{t('mail.intro')}</p>
      <div className={ui.tableContainer}>
        <Table aria-labelledby="mail-title" className={ui.table}>
          <TableHeader>
            <Column isRowHeader>{t('mail.scope')}</Column>
            <Column>{t('mail.preview')}</Column>
            <Column>{t('mail.source')}</Column>
            <Column>{t('mail.changed')}</Column>
            <Column>{t('attachments.field_actions')}</Column>
          </TableHeader>
          <TableBody items={scopes.map((s) => ({ ...s, id: s.scope_id ?? 'company' }))} dependencies={[settings.data, nameOf]}>
            {(s) => {
              const e = effective(s)
              return (
                <Row id={s.id}>
                  <Cell>{s.name}</Cell>
                  <Cell>{e.visible ? t('mail.on') : t('mail.off')}</Cell>
                  <Cell>{t('mail.source_value', { source: e.source })}</Cell>
                  <Cell>{e.setting?.changed_at ? `${i18n.dateTime(e.setting.changed_at)} · ${nameOf(e.setting.changed_by)}` : '—'}</Cell>
                  <Cell>
                    <Button className={ui.button} onPress={() => setEdited(s)} aria-label={t('mail.edit_named', { name: s.name })}>
                      {t('common.edit')}
                    </Button>
                  </Cell>
                </Row>
              )
            }}
          </TableBody>
        </Table>
      </div>
      {edited ? <MailDialog scope={edited} current={find(edited)} onClose={() => setEdited(null)} /> : null}
    </section>
  )
}

function MailDialog({ scope, current, onClose }: { scope: Scope; current?: MailVisibilitySetting; onClose(): void }) {
  const t = useT()
  const api = useApi()
  const queryClient = useQueryClient()
  const [visible, setVisible] = useState(current?.manager_metadata_visible ?? false)
  const key = useRef(crypto.randomUUID())
  const save = useMutation({
    mutationFn: (reason: string) =>
      api.post<MailVisibilitySetting>(
        '/v1/settings/mail-visibility',
        { scope_type: scope.scope_type, scope_id: scope.scope_id, manager_metadata_visible: visible, ...(reason ? { reason } : {}) },
        { idempotencyKey: key.current, ...(current?.version ? { ifMatch: current.version } : {}) },
      ),
    onSuccess: async () => {
      key.current = crypto.randomUUID()
      await queryClient.invalidateQueries({ queryKey: ['mail-visibility'] })
      onClose()
    },
  })
  return (
    <ModalOverlay className={ui.overlay} isOpen onOpenChange={(o) => !o && onClose()} isDismissable>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{t('mail.edit_title', { name: scope.name })}</Heading>
          <Form
            onSubmit={(e) => {
              e.preventDefault()
              save.mutate(String(new FormData(e.currentTarget).get('reason') ?? '').trim())
            }}
          >
            <ProblemAlert error={save.error} listErrors />
            <Switch isSelected={visible} onChange={setVisible} className={ui.switch}>
              <span className={ui.switchTrack} aria-hidden="true" />
              {t('mail.switch')}
            </Switch>
            <TextField name="reason" isRequired={visible} maxLength={500} className={ui.field}>
              <Label>{t('settings.reason')}</Label>
              <TextArea rows={2} />
              <span className={ui.hint}>{visible ? t('mail.reason_hint') : t('settings.reason_hint')}</span>
              <FieldError className={ui.fieldError} />
            </TextField>
            <div className={ui.actions}>
              <Button className={ui.button} slot="close">
                {t('common.cancel')}
              </Button>
              <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={save.isPending}>
                {t('common.save')}
              </SubmitButton>
            </div>
          </Form>
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}
