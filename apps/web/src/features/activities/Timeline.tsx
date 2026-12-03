import { useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Button, Dialog, FieldError, Form, Heading, Input, Label, Modal, ModalOverlay, TextArea, TextField } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { Activity, ActivityCreate } from '../../api/types'
import { usePaged, useUsers } from '../../api/hooks'
import { useI18n, useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { EmptyState } from '../../components/EmptyState'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { localDateTime, toInstant } from '../../components/time'
import ui from '../../components/ui.module.css'
import styles from './Timeline.module.css'

export type RecordRef = { account_id?: string; contact_id?: string; deal_id?: string; lead_id?: string }
type Kind = ActivityCreate['kind']
const KINDS: Kind[] = ['call', 'meeting', 'note']
const ICONS: Record<Activity['kind'], string> = { call: '☎', email: '✉', meeting: '◷', note: '✎', order_status: '▣' }

// Průběh záznamu (UX 6): aktivity od nejnovější a rychlé zápisy hovoru, schůzky a poznámky.
// E-maily z M365 ukazují jen metadata a úryvek. Plné tělo je zvláštní operace s auditem (ADR-27).
export function Timeline({ record, writable = true }: { record: RecordRef; writable?: boolean }) {
  const t = useT()
  const i18n = useI18n()
  const { can } = useSession()
  const { nameOf } = useUsers()
  const [kind, setKind] = useState<Kind | null>(null)
  const list = usePaged<Activity>(['activities', record], '/v1/activities', record)
  return (
    <section aria-labelledby="timeline-title">
      <div className={ui.toolbar}>
        <h2 id="timeline-title">{t('activities.title')}</h2>
        {writable && can('crm:activities:write') ? (
          <div className={ui.rowActions}>
            {KINDS.map((k) => (
              <Button key={k} className={ui.button} onPress={() => setKind(k)}>
                {t('activities.log', { kind: k })}
              </Button>
            ))}
          </div>
        ) : null}
      </div>
      {list.isPending ? (
        <Skeleton label={t('common.loading')} />
      ) : list.error ? (
        <ProblemAlert error={list.error} />
      ) : !list.items.length ? (
        <EmptyState text={t('activities.empty')} />
      ) : (
        <ol className={styles.timeline}>
          {list.items.map((a) => (
            <li key={a.id} className={styles.item}>
              <span className={styles.icon} aria-hidden="true">
                {ICONS[a.kind]}
              </span>
              <div>
                <p className={styles.head}>
                  <strong>{a.subject || t('activities.kind', { kind: a.kind })}</strong>
                  <span className="visually-hidden">, {t('activities.kind', { kind: a.kind })}</span>
                </p>
                <p className={styles.meta}>
                  {i18n.dateTime(a.occurred_at)} · {nameOf(a.actor_id)}
                  {a.source_system !== 'crm' ? ` · ${t('activities.source', { source: a.source_system })}` : ''}
                </p>
                {a.body_snippet ? <p className={styles.snippet}>{a.body_snippet}</p> : null}
              </div>
            </li>
          ))}
        </ol>
      )}
      {list.hasNextPage ? (
        <Button className={ui.button} onPress={() => void list.fetchNextPage()} isDisabled={list.isFetchingNextPage}>
          {t('common.load_more')}
        </Button>
      ) : null}
      {kind ? <LogDialog kind={kind} record={record} onClose={() => setKind(null)} /> : null}
    </section>
  )
}

function LogDialog({ kind, record, onClose }: { kind: Kind; record: RecordRef; onClose(): void }) {
  const t = useT()
  const api = useApi()
  const queryClient = useQueryClient()
  // Jeden klíč na jeden pokus o zápis (UX 9).
  const idempotencyKey = useRef(crypto.randomUUID())
  const log = useMutation({
    mutationFn: (body: ActivityCreate) => api.post<Activity>('/v1/activities', body, { idempotencyKey: idempotencyKey.current }),
    onSuccess: async () => {
      idempotencyKey.current = crypto.randomUUID()
      // Zápis kontaktu může posunout lead do contacted (ADR-44), proto se obnoví i lead.
      for (const k of [['activities'], ['lead'], ['leads']]) await queryClient.invalidateQueries({ queryKey: k })
      onClose()
    },
    onError: () => {
      idempotencyKey.current = crypto.randomUUID()
    },
  })
  const fieldErrors = log.error instanceof ApiError ? log.error.fieldErrors() : {}
  return (
    <ModalOverlay className={ui.overlay} isOpen onOpenChange={(o) => !o && onClose()} isDismissable>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{t('activities.log_title', { kind })}</Heading>
          <Form
            validationErrors={fieldErrors}
            onSubmit={(e) => {
              e.preventDefault()
              const data = new FormData(e.currentTarget)
              const subject = String(data.get('subject') ?? '').trim()
              const body = String(data.get('body_snippet') ?? '').trim()
              log.mutate({ kind, occurred_at: toInstant(String(data.get('occurred_at'))), ...record, ...(subject ? { subject } : {}), ...(body ? { body_snippet: body } : {}) })
            }}
          >
            {log.error && !Object.keys(fieldErrors).length ? <ProblemAlert error={log.error} /> : null}
            <TextField name="occurred_at" type="datetime-local" isRequired defaultValue={localDateTime()} className={ui.field}>
              <Label>{t('activities.field_when')}</Label>
              <Input />
              <FieldError className={ui.fieldError} />
            </TextField>
            <TextField name="subject" maxLength={300} className={ui.field} autoFocus>
              <Label>{t('activities.field_subject')}</Label>
              <Input />
            </TextField>
            <TextField name="body_snippet" maxLength={1000} className={ui.field}>
              <Label>{t('activities.field_body')}</Label>
              <TextArea rows={4} />
              <span className={ui.hint}>{t('activities.body_hint')}</span>
            </TextField>
            <div className={ui.actions}>
              <Button className={ui.button} slot="close">
                {t('common.cancel')}
              </Button>
              <Button type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={log.isPending}>
                {t('activities.save')}
              </Button>
            </div>
          </Form>
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}
