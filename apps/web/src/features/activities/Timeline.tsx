import { useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Button, Dialog, FieldError, FileTrigger, Form, Heading, Input, Label, Modal, ModalOverlay, Radio, RadioGroup, TextArea, TextField } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { Activity, ActivityCreate } from '../../api/types'
import { usePaged, useUsers } from '../../api/hooks'
import { useI18n, useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { EmptyState } from '../../components/EmptyState'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import ui from '../../components/ui.module.css'
import styles from './Timeline.module.css'
import { SubmitButton } from '../../components/SubmitButton'
import { ActivityAttachments } from './ActivityAttachments'
import { VoiceRecorder } from './VoiceRecorder'
import { MAX_BYTES, uploadAttachment } from '../attachments/upload'
import { UploadProblem, useFileSize } from '../attachments/shared'

export type RecordRef = { account_id?: string; contact_id?: string; deal_id?: string; lead_id?: string }
type Kind = ActivityCreate['kind']
const KINDS: Kind[] = ['call', 'meeting', 'note']
const ICONS: Record<Activity['kind'], string> = { call: '☎', email: '✉', meeting: '◷', note: '✎', order_status: '▣' }

// Průběh záznamu (UX 6): aktivity od nejnovější a rychlé zápisy hovoru, schůzky a poznámky.
// E-maily z M365 ukazují jen metadata a úryvek. Plné tělo je zvláštní operace s auditem (ADR-27).
export function Timeline({ record, writable = true }: { record: RecordRef; writable?: boolean }) {
  const t = useT()
  const i18n = useI18n()
  const { can, moduleEnabled } = useSession()
  const { nameOf } = useUsers()
  const [kind, setKind] = useState<Kind | null>(null)
  const list = usePaged<Activity>(['activities', record], '/v1/activities', record)
  // Přílohy aktivit podle oprávnění a zapnutého modulu (ADR-137). O zámku záznamu rozhoduje writable stránky, API ho hlídá taky (ADR-89, ADR-129).
  const canReadFiles = can('crm:attachments:read') && moduleEnabled('attachments')
  const canAttach = writable && canReadFiles && can('crm:attachments:write')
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
                  {a.direction ? ` · ${t('activities.direction', { direction: a.direction })}` : ''}
                </p>
                {a.body_snippet ? <p className={styles.snippet}>{a.body_snippet}</p> : null}
                {canReadFiles ? <ActivityAttachments activity={a} canAttach={canAttach && a.source_system === 'crm' && a.kind !== 'email'} /> : null}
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
      {kind ? <LogDialog kind={kind} record={record} canAttach={canAttach} onClose={() => setKind(null)} /> : null}
    </section>
  )
}

// Zápis aktivity s volitelnými soubory. Soubory se nahrají až po založení aktivity jako přílohy s parent_type activity
// (ADR-51, ADR-106). Když nahrání selže, aktivita zůstane uložená, dialog ukáže chybu a nabídne nahrát zbylé soubory
// znovu ke stejné aktivitě, aby nevznikla druhá aktivita.
function LogDialog({ kind, record, canAttach, onClose }: { kind: Kind; record: RecordRef; canAttach: boolean; onClose(): void }) {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const queryClient = useQueryClient()
  const size = useFileSize()
  // Jeden klíč na jeden pokus o zápis (UX 9).
  const idempotencyKey = useRef(crypto.randomUUID())
  const [files, setFiles] = useState<File[]>([])
  const [tooLarge, setTooLarge] = useState<string[]>([])
  const [saved, setSaved] = useState<Activity | null>(null)
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  // Rozpracovaná hlasová poznámka. Dokud ji uživatel nepřidá nebo nezahodí, poznámka se neuloží, aby se neztratila (ADR-169).
  const [voicePending, setVoicePending] = useState(false)
  const refresh = async () => {
    // Zápis kontaktu může posunout lead do contacted (ADR-44), proto se obnoví i lead.
    for (const k of [['activities'], ['lead'], ['leads'], ['attachments', 'activity']]) await queryClient.invalidateQueries({ queryKey: k })
  }
  const uploadAll = useMutation({
    mutationFn: async (activity: Activity) => {
      const queue = [...files]
      setProgress({ done: 0, total: queue.length })
      for (const [i, file] of queue.entries()) {
        await uploadAttachment(api, file, { parent_type: 'activity', parent_id: activity.id })
        // Nahraný soubor zmizí ze seznamu, opakování po chybě pošle jen zbylé.
        setFiles((f) => f.filter((x) => x !== file))
        setProgress({ done: i + 1, total: queue.length })
      }
    },
    onSettled: () => {
      setProgress(null)
      void refresh()
    },
    onSuccess: onClose,
  })
  const log = useMutation({
    mutationFn: (body: ActivityCreate) => api.post<Activity>('/v1/activities', body, { idempotencyKey: idempotencyKey.current }),
    onSuccess: async (activity) => {
      idempotencyKey.current = crypto.randomUUID()
      if (files.length) {
        setSaved(activity)
        uploadAll.mutate(activity)
      } else {
        await refresh()
        onClose()
      }
    },
  })
  const pick = (list: FileList | null) => {
    const picked = [...(list ?? [])]
    setTooLarge(picked.filter((f) => f.size > MAX_BYTES).map((f) => f.name))
    setFiles((f) => [...f, ...picked.filter((x) => x.size <= MAX_BYTES)])
  }
  const busy = log.isPending || uploadAll.isPending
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
              if (saved) {
                uploadAll.mutate(saved)
                return
              }
              const data = new FormData(e.currentTarget)
              const subject = String(data.get('subject') ?? '').trim()
              const body = String(data.get('body_snippet') ?? '').trim()
              const direction = String(data.get('direction') ?? '')
              log.mutate({
                kind,
                occurred_at: i18n.instant(String(data.get('occurred_at'))),
                ...record,
                ...(subject ? { subject } : {}),
                ...(body ? { body_snippet: body } : {}),
                ...(direction === 'inbound' || direction === 'outbound' ? { direction } : {}),
              })
            }}
          >
            {log.error && !Object.keys(fieldErrors).length ? <ProblemAlert error={log.error} /> : null}
            <TextField isReadOnly={!!saved} name="occurred_at" type="datetime-local" isRequired defaultValue={i18n.zonedInput(new Date())} className={ui.field}>
              <Label>{t('activities.field_when')}</Label>
              <Input />
              <FieldError className={ui.fieldError} />
            </TextField>
            {kind !== 'note' ? (
              // Směr hovoru nebo schůzky z pohledu firmy. Integrace podle příchozího pozná odpověď kontaktu (ADR-236).
              <RadioGroup name="direction" isDisabled={!!saved} className={ui.field}>
                <Label>{t('activities.field_direction')}</Label>
                {(['inbound', 'outbound'] as const).map((d) => (
                  <Radio key={d} value={d} className={ui.radio}>
                    {t('activities.direction', { direction: d })}
                  </Radio>
                ))}
                <span className={ui.hint}>{t('activities.direction_hint')}</span>
              </RadioGroup>
            ) : null}
            <TextField isReadOnly={!!saved} name="subject" maxLength={300} className={ui.field} autoFocus>
              <Label>{t('activities.field_subject')}</Label>
              <Input />
            </TextField>
            <TextField isReadOnly={!!saved} name="body_snippet" maxLength={1000} className={ui.field}>
              <Label>{t('activities.field_body')}</Label>
              <TextArea rows={4} />
              <span className={ui.hint}>{t('activities.body_hint')}</span>
            </TextField>
            {canAttach ? (
              <section aria-labelledby="log-files" className={styles.pending}>
                <div className={ui.toolbar}>
                  <h3 id="log-files">{t('attachments.title')}</h3>
                  <FileTrigger allowsMultiple onSelect={pick}>
                    <Button className={ui.button} isDisabled={busy}>
                      {t('activities.add_file')}
                    </Button>
                  </FileTrigger>
                </div>
                {kind === 'note' ? <VoiceRecorder disabled={busy || !!saved} onPendingChange={setVoicePending} onUse={(file) => setFiles((f) => [...f, file])} /> : null}
                {files.length ? (
                  <ul className={styles.files} aria-labelledby="log-files">
                    {files.map((f, i) => (
                      <li key={`${f.name}-${i}`}>
                        <span className={styles.fileName}>{f.name}</span> <span className={styles.meta}>{size(f.size)}</span>{' '}
                        <Button className={styles.attach} isDisabled={busy} onPress={() => setFiles((x) => x.filter((y) => y !== f))} aria-label={t('activities.remove_file_named', { name: f.name })}>
                          {t('activities.remove_file')}
                        </Button>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className={ui.hint}>{t('activities.files_hint')}</p>
                )}
                {tooLarge.length ? (
                  <p role="alert" className={ui.alert}>
                    {t('activities.files_too_large', { names: i18n.list(tooLarge) })}
                  </p>
                ) : null}
              </section>
            ) : null}
            {voicePending ? <p className={ui.hint}>{t('voice.pending')}</p> : null}
            <p role="status" className="visually-hidden">
              {progress ? t('activities.uploading_files', { done: progress.done, total: progress.total }) : ''}
            </p>
            {saved && uploadAll.error ? (
              <>
                <p role="alert" className={ui.alert}>
                  <strong>{t('activities.saved_upload_failed')}</strong>
                </p>
                <UploadProblem error={uploadAll.error} />
              </>
            ) : null}
            <div className={ui.actions}>
              <Button className={ui.button} slot="close" isDisabled={uploadAll.isPending}>
                {saved ? t('common.close') : t('common.cancel')}
              </Button>
              <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={busy || voicePending || (!!saved && !files.length)}>
                {progress ? t('activities.uploading_files', { done: progress.done, total: progress.total }) : saved ? t('activities.retry_upload') : t('activities.save')}
              </SubmitButton>
            </div>
          </Form>
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}
