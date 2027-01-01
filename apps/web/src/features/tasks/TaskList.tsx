import { useRef, useState } from 'react'
import { Link } from 'react-router'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Button, Checkbox, Dialog, FieldError, Form, Heading, Input, Label, Modal, ModalOverlay, TextField } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { Query } from '../../api/client'
import type { Task, TaskCreate } from '../../api/types'
import { usePaged, useUsers } from '../../api/hooks'
import { useI18n, useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { EmptyState } from '../../components/EmptyState'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { ConflictAlert } from '../../components/ConflictAlert'
import { OwnerField } from '../../components/fields'
import { addDays } from '@crm/i18n-runtime'
import ui from '../../components/ui.module.css'
import styles from './Tasks.module.css'
import { SubmitButton } from '../../components/SubmitButton'

export type TaskParent = { deal_id: string } | { account_id: string } | { lead_id: string } | { contact_id: string }

// Otevřené úkoly záznamu nebo uživatele s přímým splněním (UX 6). Splnění posílá If-Match podle verze úkolu.
export function TaskList({ query, parent, showRelated = false, writable = true, title }: { query: Query; parent?: TaskParent; showRelated?: boolean; writable?: boolean; title: string }) {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const { can } = useSession()
  const { nameOf } = useUsers()
  const queryClient = useQueryClient()
  const [creating, setCreating] = useState(false)
  const list = usePaged<Task>(['tasks', query], '/v1/tasks', { status: 'open', ...query })
  const complete = useMutation({
    mutationFn: (task: Task) => api.patch<Task>(`/v1/tasks/${task.id}`, { status: 'done' }, { ifMatch: task.version }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['tasks'] }),
  })
  const conflict = complete.error instanceof ApiError && complete.error.status === 412
  const canWrite = writable && can('crm:tasks:write')
  const now = Date.now()
  const id = `tasks-${Object.values(query).join('-') || 'mine'}`
  return (
    <section aria-labelledby={id}>
      <div className={ui.toolbar}>
        <h2 id={id}>{title}</h2>
        {canWrite ? (
          <Button className={ui.button} onPress={() => setCreating(true)}>
            {t('tasks.create')}
          </Button>
        ) : null}
      </div>
      {conflict ? (
        <ConflictAlert
          onReload={() => {
            complete.reset()
            void queryClient.invalidateQueries({ queryKey: ['tasks'] })
          }}
        />
      ) : (
        <ProblemAlert error={complete.error} />
      )}
      {list.isPending ? (
        <Skeleton label={t('common.loading')} />
      ) : list.error ? (
        <ProblemAlert error={list.error} />
      ) : !list.items.length ? (
        <EmptyState text={t('tasks.empty')} />
      ) : (
        <ul className={styles.list}>
          {list.items.map((task) => {
            const overdue = new Date(task.due_at).getTime() < now
            return (
              <li key={task.id} className={styles.task}>
                <Checkbox className={styles.check} isDisabled={!canWrite || complete.isPending} isSelected={false} onChange={(done) => done && complete.mutate(task)}>
                  <span className={styles.title}>{task.anonymized_at ? t('common.anonymized') : task.title}</span>
                </Checkbox>
                <span className={overdue ? styles.overdue : styles.due}>
                  {overdue ? <span aria-hidden="true">⚠ </span> : null}
                  {i18n.dateTime(task.due_at)}
                  {overdue ? <span className="visually-hidden">, {t('tasks.overdue')}</span> : null}
                </span>
                <span className={styles.meta}>{nameOf(task.assignee_id)}</span>
                {showRelated ? <RelatedLink task={task} /> : null}
              </li>
            )
          })}
        </ul>
      )}
      {list.hasNextPage ? (
        <Button className={ui.button} onPress={() => void list.fetchNextPage()} isDisabled={list.isFetchingNextPage}>
          {t('common.load_more')}
        </Button>
      ) : null}
      {creating ? <CreateTaskDialog {...(parent ? { parent } : {})} onClose={() => setCreating(false)} /> : null}
    </section>
  )
}

function RelatedLink({ task }: { task: Task }) {
  const t = useT()
  const r = task.related ?? {}
  if (r.deal_id) return <Link to={`/deals/${r.deal_id}`}>{t('tasks.related', { type: 'deal' })}</Link>
  if (r.lead_id) return <Link to={`/leads/${r.lead_id}`}>{t('tasks.related', { type: 'lead' })}</Link>
  if (r.account_id) return <Link to={`/accounts/${r.account_id}`}>{t('tasks.related', { type: 'account' })}</Link>
  if (r.contact_id) return <Link to={`/contacts/${r.contact_id}`}>{t('tasks.related', { type: 'contact' })}</Link>
  return <span />
}

function CreateTaskDialog({ parent, onClose }: { parent?: TaskParent; onClose(): void }) {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const { user } = useSession()
  const queryClient = useQueryClient()
  const idempotencyKey = useRef(crypto.randomUUID())
  const create = useMutation({
    mutationFn: (body: TaskCreate) => api.post<Task>('/v1/tasks', body, { idempotencyKey: idempotencyKey.current }),
    onSuccess: async () => {
      idempotencyKey.current = crypto.randomUUID()
      await queryClient.invalidateQueries({ queryKey: ['tasks'] })
      onClose()
    },
  })
  const fieldErrors = create.error instanceof ApiError ? create.error.fieldErrors() : {}
  // Výchozí termín je zítra v 9:00 v pásmu, ve kterém web zobrazuje časy.
  const tomorrow = `${addDays(i18n.today(), 1)}T09:00`
  return (
    <ModalOverlay className={ui.overlay} isOpen onOpenChange={(o) => !o && onClose()} isDismissable>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{t('tasks.create_title')}</Heading>
          <Form
            validationErrors={fieldErrors}
            onSubmit={(e) => {
              e.preventDefault()
              const data = new FormData(e.currentTarget)
              const assignee = String(data.get('owner_id'))
              create.mutate({
                title: String(data.get('title')).trim(),
                due_at: i18n.instant(String(data.get('due_at'))),
                ...(assignee && assignee !== user.id ? { assignee_id: assignee } : {}),
                ...(parent ? { related: parent } : {}),
              })
            }}
          >
            {create.error && !Object.keys(fieldErrors).length ? <ProblemAlert error={create.error} /> : null}
            <TextField name="title" isRequired maxLength={200} className={ui.field} autoFocus>
              <Label>{t('tasks.field_title')}</Label>
              <Input />
              <FieldError className={ui.fieldError} />
            </TextField>
            <TextField name="due_at" type="datetime-local" isRequired defaultValue={tomorrow} className={ui.field}>
              <Label>{t('tasks.field_due')}</Label>
              <Input />
              <FieldError className={ui.fieldError} />
            </TextField>
            <OwnerField defaultOwner={user.id} />
            <div className={ui.actions}>
              <Button className={ui.button} slot="close">
                {t('common.cancel')}
              </Button>
              <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={create.isPending}>
                {t('tasks.create_submit')}
              </SubmitButton>
            </div>
          </Form>
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}
