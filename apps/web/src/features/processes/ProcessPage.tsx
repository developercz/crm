import { useEffect, useState } from 'react'
import { Link, useParams } from 'react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Cell, Column, Dialog, FieldError, Form, Heading, Label, ListBox, ListBoxItem, Modal, ModalOverlay, Popover, Row, Select, SelectValue, Table, TableBody, TableHeader, TextArea, TextField } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { ApprovalDecision, Attachment, ProcessCancel, ProcessDefinition, ProcessHistoryEntry, ProcessInstance, ProcessReassign, ProcessTransition } from '../../api/types'
import { usePaged, useUsers } from '../../api/hooks'
import { useRecordChange } from '../../api/useRecordChange'
import { localized, useI18n, useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { NotFound } from '../../components/NotFound'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { ConflictAlert } from '../../components/ConflictAlert'
import ui from '../../components/ui.module.css'
import record from '../../components/record.module.css'
import steps from '../../components/steps.module.css'
import styles from './Process.module.css'
import { SubmitButton } from '../../components/SubmitButton'
import { useAttachmentDownload } from '../attachments/shared'
import { AccessEnded } from '../../components/AccessEnded'
import { queueMember, resolverCandidates } from './resolvers'

type Stage = ProcessDefinition['stages'][number]

// Posuzovaná verze smlouvy právní kontroly (ADR-63). Přidělený řešitel a člen fronty ji stáhnou i mimo svůj rozsah dat,
// protože seznam příloh obchodu výjimku nemá (ADR-99). Po skončení přidělení API odpoví 404 jako u neexistující přílohy
// a sekce zmizí, ostatní chyby ukáže (ADR-174).
function SubjectAttachment({ id }: { id: string }) {
  const t = useT()
  const api = useApi()
  const download = useAttachmentDownload()
  const attachment = useQuery({ queryKey: ['attachment', id], queryFn: () => api.get<Attachment>(`/v1/attachments/${id}`) })
  if (attachment.error instanceof ApiError && attachment.error.status === 404) return null
  if (attachment.error) return <ProblemAlert error={attachment.error} />
  const a = attachment.data
  return (
    <section aria-labelledby="subject-title" className={styles.subject}>
      <h2 id="subject-title">{t('processes.subject_attachment')}</h2>
      {!a ? (
        <Skeleton label={t('common.loading')} />
      ) : (
        <p>
          <span>
            {a.filename} · {t('attachments.version', { version: a.version })}
          </span>{' '}
          <Button className={ui.button} onPress={() => download.start(a)} aria-label={t('attachments.download_named', { name: a.filename })}>
            {t('attachments.download')}
          </Button>
        </p>
      )}
      <ProblemAlert error={download.error} />
    </section>
  )
}
type Step = NonNullable<NonNullable<ProcessInstance['approval']>['steps']>[number]

// Detail podprocesu (UX 7): průběh fází, řešitel, lhůta, akce a historie. Schválení slevy ukazuje úrovně a snapshot žádosti.
// Akce, které stav nebo role nedovolují, se nezobrazí. Pravidla řešitelů a bran kontroluje API (ADR-76, ADR-86, ADR-97).
export function ProcessPage() {
  const { id } = useParams<{ id: string }>()
  const t = useT()
  const api = useApi()
  // Podproces, ke kterému uživatel krokem ztratil přístup (access none), se už nenačítá, API by vrátilo 404 (ADR-175).
  const process = useQuery({ queryKey: ['process', id], enabled: (q) => q.state.data?.access !== 'none', queryFn: () => api.get<ProcessInstance>(`/v1/processes/${id}`) })
  const definition = useQuery({
    queryKey: ['process-definition', process.data?.definition_id, process.data?.definition_version],
    enabled: !!process.data,
    staleTime: Infinity,
    queryFn: () => api.get<ProcessDefinition>(`/v1/process-definitions/${process.data!.definition_id}`, { version: process.data!.definition_version }),
  })
  if (process.isPending || (process.data && definition.isPending)) return <Skeleton lines={6} label={t('common.loading')} />
  // Podproces viděný jen výjimkou řešitele po zániku přidělení, například když ho mezitím posunul nebo přeřadil někdo jiný.
  if (process.error instanceof ApiError && process.error.status === 404 && process.data && process.data.access !== 'scope') return <AccessEnded />
  if (process.error instanceof ApiError && process.error.status === 404) return <NotFound />
  if (process.error || definition.error) return <ProblemAlert error={process.error ?? definition.error} />
  return <ProcessDetail process={process.data!} definition={definition.data!} />
}

type DialogKind = 'reject' | 'cancel' | 'reassign' | 'approve' | 'deny' | null

function ProcessDetail({ process, definition }: { process: ProcessInstance; definition: ProcessDefinition }) {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const { user, can } = useSession()
  const { nameOf } = useUsers()
  const [dialog, setDialog] = useState<DialogKind>(null)
  const stages = [...definition.stages].sort((a, b) => a.order - b.order)
  const current = stages.find((s) => s.id === process.stage_id)
  const next = current ? stages.find((s) => s.order > current.order) : undefined
  const active = process.status === 'active'
  const actor = active && !process.unassigned && (process.assignee_id ? process.assignee_id === user.id : queueMember(user, process.assignee_role))
  const writer = can('crm:processes:write')
  const manager = can('crm:processes:manage')
  const approval = process.type === 'discount_approval' ? process.approval : undefined
  const pendingStep = approval?.steps?.find((s) => s.decision === 'pending')
  const myDecision = active && writer && !!pendingStep && pendingStep.approver_id === user.id

  const send = (path: string) => (body: unknown, o: { idempotencyKey: string; ifMatch: number }) => api.post<ProcessInstance>(`/v1/processes/${process.id}/${path}`, body, o)
  // Stav podprocesu mění stav bran rodičovského obchodu, pruh fází ho jinak ukazuje z cache až do vypršení (ADR-119).
  // Krok, kterým uživatel přístup ztratil (access none), obnoví jen seznamy. Historie a stav bran by vrátily 404 (ADR-175).
  const related = (result: ProcessInstance) =>
    result.access === 'none' ? [['processes']] : [['processes'], ['process-history', process.id], ...(process.parent_type === 'deal' ? [['deal-gates', process.parent_id]] : [])]
  const done = () => setDialog(null)
  const transition = useRecordChange<ProcessInstance, ProcessTransition>({ key: ['process', process.id], version: process.version, send: send('transition'), related, onDone: done })
  const decide = useRecordChange<ProcessInstance, ApprovalDecision>({ key: ['process', process.id], version: process.version, send: send('decision'), related, onDone: done })
  const cancel = useRecordChange<ProcessInstance, ProcessCancel>({ key: ['process', process.id], version: process.version, send: send('cancel'), related, onDone: done })
  const reassign = useRecordChange<ProcessInstance, ProcessReassign>({ key: ['process', process.id], version: process.version, send: send('assignee'), related, onDone: done })
  const changes = [transition, decide, cancel, reassign]
  const conflict = changes.find((c) => c.conflict)
  const failed = changes.find((c) => c.mutation.error && !c.conflict)
  const pending = changes.some((c) => c.mutation.isPending)
  const reset = () => changes.forEach((c) => c.mutation.reset())

  const parentPath = process.parent_type === 'deal' ? `/deals/${process.parent_id}` : `/leads/${process.parent_id}`
  const stageName = (s: Stage | undefined) => (s ? localized(s.name, s.name_translations, i18n.locale) : '')

  // Akce nad podprocesem, ke kterému mezitím přístup výjimkou řešitele skončil, například ho posunul nebo přeřadil
  // někdo jiný, vrátí 404. Stránka to oznámí místo chyby (ADR-175).
  if (process.access !== 'scope' && changes.some((c) => c.mutation.error instanceof ApiError && c.mutation.error.status === 404)) return <AccessEnded />

  if (process.access === 'none') {
    return (
      <article aria-labelledby="process-title">
        <header className={record.summary}>
          <p className={record.kind}>{t('processes.kind')}</p>
          <h1 id="process-title">{t('processes.type', { type: process.type })}</h1>
          <p className={record.facts}>
            <span>{process.parent_name ?? t('common.anonymized')}</span>
            <span className={ui.badge}>{t('processes.status', { status: process.status })}</span>
          </p>
        </header>
        <p role="status">{t('processes.access_ended')}</p>
        <p>
          <Link to="/work">{t('processes.back_to_work')}</Link>
        </p>
      </article>
    )
  }

  return (
    <article aria-labelledby="process-title">
      <header className={record.summary}>
        <p className={record.kind}>{t('processes.kind')}</p>
        <h1 id="process-title">{t('processes.type', { type: process.type })}</h1>
        <p className={record.facts}>
          <Link to={parentPath}>{process.parent_name ?? t('common.anonymized')}</Link>
          <span className={ui.badge}>{t('processes.status', { status: process.status })}</span>
          {active ? (
            <span>
              {process.unassigned
                ? t('processes.unassigned')
                : process.assignee_id
                  ? t('processes.assignee_value', { name: nameOf(process.assignee_id) })
                  : t('processes.role_queue', { role: t('roles.role', { role: process.assignee_role ?? '' }) })}
            </span>
          ) : null}
          {active && process.due_at ? <span>{t('processes.due_value', { date: i18n.dateTime(process.due_at) })}</span> : null}
        </p>
        <p className={ui.hint}>{t('processes.audit_hint')}</p>
      </header>

      <nav aria-label={t('processes.stage_bar')}>
        <ol className={steps.bar}>
          {stages.map((s) => {
            const state = !current ? 'future' : s.order < current.order ? 'done' : s.id === current.id ? 'current' : 'future'
            return (
              <li key={s.id} className={steps.step} data-state={state}>
                <span className={`${steps.stepButton} ${steps.static}`} aria-current={state === 'current' ? 'step' : undefined}>
                  <span aria-hidden="true">{state === 'done' ? '✓' : state === 'current' ? '●' : '○'}</span> {stageName(s)}
                  <span className="visually-hidden">, {t(`deals.stage_state_${state}`)}</span>
                </span>
              </li>
            )
          })}
        </ol>
      </nav>

      {process.subject_attachment_id && can('crm:attachments:read') ? <SubjectAttachment id={process.subject_attachment_id} /> : null}

      {approval ? <ApprovalLevels process={process} /> : null}

      <div className={record.actions}>
        {myDecision ? (
          <>
            <Button className={`${ui.button} ${ui.primary} ${styles.big}`} onPress={() => setDialog('approve')}>
              {t('processes.approve')}
            </Button>
            <Button className={`${ui.button} ${styles.big}`} onPress={() => setDialog('deny')}>
              {t('processes.deny')}
            </Button>
          </>
        ) : null}
        {actor && writer && !approval && next ? (
          current?.completion === 'signature' ? (
            <p className={ui.hint}>{t('processes.signature_wait')}</p>
          ) : (
            <Button className={`${ui.button} ${ui.primary}`} isDisabled={pending} onPress={() => transition.submit({ stage_id: next.id })}>
              {t('processes.advance', { stage: stageName(next) })}
            </Button>
          )
        ) : null}
        {actor && writer && !approval && current?.can_reject ? (
          <Button className={ui.button} onPress={() => setDialog('reject')}>
            {t('processes.reject')}
          </Button>
        ) : null}
        {active && writer && (actor || manager) ? (
          <Button className={ui.button} onPress={() => setDialog('cancel')}>
            {t('processes.cancel')}
          </Button>
        ) : null}
        {active && manager ? (
          <Button className={ui.button} onPress={() => setDialog('reassign')}>
            {t('processes.reassign')}
          </Button>
        ) : null}
      </div>
      {conflict ? <ConflictAlert onReload={() => void conflict.reload()} /> : dialog === null && failed ? <ProblemAlert error={failed.mutation.error} listErrors /> : null}

      <CommentDialog
        isOpen={dialog === 'reject' || dialog === 'deny'}
        title={dialog === 'deny' ? t('processes.deny_title') : t('processes.reject_title')}
        action={dialog === 'deny' ? t('processes.deny') : t('processes.reject')}
        required
        pending={pending}
        error={dialog === 'deny' ? decide.mutation.error : transition.mutation.error}
        onClose={() => {
          setDialog(null)
          reset()
        }}
        onSubmit={(comment) => (dialog === 'deny' ? decide.submit({ decision: 'reject', comment }) : transition.submit({ outcome: 'rejected', comment }))}
      />
      <CommentDialog
        isOpen={dialog === 'approve'}
        title={t('processes.approve_title')}
        action={t('processes.approve')}
        required={false}
        pending={pending}
        error={decide.mutation.error}
        onClose={() => {
          setDialog(null)
          reset()
        }}
        onSubmit={(comment) => decide.submit({ decision: 'approve', ...(comment ? { comment } : {}) })}
      />
      <CommentDialog
        isOpen={dialog === 'cancel'}
        title={t('processes.cancel_title')}
        action={t('processes.cancel')}
        label={t('processes.field_reason')}
        required
        pending={pending}
        error={cancel.mutation.error}
        onClose={() => {
          setDialog(null)
          reset()
        }}
        onSubmit={(reason) => cancel.submit({ reason })}
      />
      <ReassignDialog
        isOpen={dialog === 'reassign'}
        excluded={reassignExcluded(process)}
        definition={approval ? undefined : definition}
        stage={current}
        pending={pending}
        error={reassign.mutation.error}
        onClose={() => {
          setDialog(null)
          reset()
        }}
        onSubmit={(b) => reassign.submit(b)}
      />

      <h2 id="process-history" className={styles.history}>
        {t('record.tab_history')}
      </h2>
      <History process={process} stages={stages} />
    </article>
  )
}

// Úrovně schválení pod sebou se stavem a snapshot žádosti (UX 7, ADR-50, ADR-81).
function ApprovalLevels({ process }: { process: ProcessInstance }) {
  const t = useT()
  const i18n = useI18n()
  const { nameOf } = useUsers()
  const approval = process.approval!
  const snap = approval.snapshot
  const who = (s: Step) => (s.approver_id ? nameOf(s.approver_id) : s.approver_role ? t('processes.role_queue', { role: t('roles.role', { role: s.approver_role }) }) : s.unassigned ? t('processes.unassigned') : '—')
  return (
    <section aria-labelledby="approval-title" className={styles.approval}>
      <h2 id="approval-title">{t('processes.approval_title')}</h2>
      {snap ? (
        <p className={record.facts}>
          {snap.amount ? <span>{t('processes.snapshot_amount', { amount: i18n.money(snap.amount.amount, snap.amount.currency) })}</span> : null}
          {snap.list_amount ? <span>{t('processes.snapshot_list', { amount: i18n.money(snap.list_amount.amount, snap.list_amount.currency) })}</span> : null}
          {snap.discount_percent !== undefined ? <span>{t('processes.snapshot_discount', { value: snap.discount_percent / 100 })}</span> : null}
        </p>
      ) : null}
      <ol className={styles.levels}>
        {(approval.steps ?? []).map((s) => (
          <li key={s.level} data-decision={s.decision}>
            <strong>{t('processes.level', { level: s.level })}</strong> · {t('processes.decision', { decision: s.decision })} · {who(s)}
            {s.comment ? <p className={ui.hint}>{s.comment}</p> : null}
          </li>
        ))}
      </ol>
    </section>
  )
}

function History({ process, stages }: { process: ProcessInstance; stages: Stage[] }) {
  const t = useT()
  const i18n = useI18n()
  const { nameOf, users } = useUsers()
  const queryClient = useQueryClient()
  const history = usePaged<ProcessHistoryEntry>(['process-history', process.id], `/v1/processes/${process.id}/history`)
  const gone = history.error instanceof ApiError && history.error.status === 404
  // 404 historie znamená, že přístup výjimkou řešitele mezitím skončil. Stránka to oznámí po novém načtení podprocesu
  // a historie se znovu nenačítá (ADR-175).
  useEffect(() => {
    if (gone) void queryClient.invalidateQueries({ queryKey: ['process', process.id], exact: true })
  }, [gone, process.id, queryClient])
  const stageName = (id: string | null | undefined) => {
    const s = stages.find((x) => x.id === id)
    return s ? localized(s.name, s.name_translations, i18n.locale) : ''
  }
  if (history.isPending) return <Skeleton label={t('common.loading')} />
  if (gone) return null
  if (history.error) return <ProblemAlert error={history.error} />
  return (
    <div className={ui.tableContainer}>
      <Table aria-labelledby="process-history" className={ui.table}>
        <TableHeader>
          <Column isRowHeader>{t('deals.history_when')}</Column>
          <Column>{t('deals.history_change')}</Column>
          <Column>{t('processes.history_detail')}</Column>
          <Column>{t('deals.history_who')}</Column>
        </TableHeader>
        <TableBody items={history.items} dependencies={[users, stages]}>
          {(h) => (
            <Row id={h.id}>
              <Cell>{i18n.dateTime(h.occurred_at)}</Cell>
              <Cell>{t('processes.history_type', { type: h.change_type })}</Cell>
              <Cell>
                {[
                  h.from_stage_id || h.to_stage_id ? [stageName(h.from_stage_id), stageName(h.to_stage_id)].filter(Boolean).join(' → ') : '',
                  h.assignee_id ? nameOf(h.assignee_id) : '',
                  h.level ? t('processes.level', { level: h.level }) : '',
                  h.comment ?? '',
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </Cell>
              <Cell>{h.actor_id ? nameOf(h.actor_id) : t('deals.history_system')}</Cell>
            </Row>
          )}
        </TableBody>
      </Table>
    </div>
  )
}

// Dialog s komentářem nebo důvodem. Komentář se ukládá do historie, UI připomíná, že nemá obsahovat osobní údaje (ADR-83).
function CommentDialog(props: { isOpen: boolean; title: string; action: string; label?: string; required: boolean; pending: boolean; error: unknown; onClose(): void; onSubmit(text: string): void }) {
  const t = useT()
  const fieldErrors = props.error instanceof ApiError && props.error.status === 422 ? props.error.fieldErrors() : {}
  return (
    <ModalOverlay className={ui.overlay} isOpen={props.isOpen} onOpenChange={(o) => !o && props.onClose()} isDismissable>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{props.title}</Heading>
          <Form
            validationErrors={fieldErrors}
            onSubmit={(e) => {
              e.preventDefault()
              props.onSubmit(String(new FormData(e.currentTarget).get('comment') ?? '').trim())
            }}
          >
            {props.error && !Object.keys(fieldErrors).length ? <ProblemAlert error={props.error} listErrors /> : null}
            <TextField name="comment" isRequired={props.required} maxLength={2000} className={ui.field} autoFocus>
              <Label>{props.label ?? t('processes.field_comment')}</Label>
              <TextArea rows={3} />
              <span className={ui.hint}>{t('processes.comment_hint')}</span>
              <FieldError className={ui.fieldError} />
            </TextField>
            <div className={ui.actions}>
              <Button className={ui.button} slot="close">
                {t('common.cancel')}
              </Button>
              <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={props.pending}>
                {props.action}
              </SubmitButton>
            </div>
          </Form>
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}

// Koho přeřazení nenabízí: vlastníka rodiče, který nesmí být řešitelem ani schvalovatelem (ADR-76, ADR-97), a u schválení
// slevy žadatele a schvalovatele jiných úrovní téhož schválení (ADR-86). Hierarchii vlastníka a role zná jen API.
function reassignExcluded(p: ProcessInstance): ReadonlySet<string> {
  const out = new Set<string>()
  if (p.parent_owner_id) out.add(p.parent_owner_id)
  if (p.type === 'discount_approval') {
    if (p.requested_by) out.add(p.requested_by)
    const steps = p.approval?.steps ?? []
    const current = steps.find((s) => s.decision === 'pending')?.level
    for (const s of steps) {
      if (s.level === current) continue
      if (s.approver_id) out.add(s.approver_id)
      if (s.decided_by) out.add(s.decided_by)
    }
  }
  return out
}

// Přeřazení řešitele s důvodem. Zbylá pravidla, kdo smí být řešitelem, kontroluje API a odmítnutí ukáže u pole (ADR-86, ADR-97).
// Předprodej a právní kontrola nabízí jen uživatele s rolí povolenou pro aktuální fázi (ADR-175). Schvalovatele slev
// omezuje hierarchie a role úrovně, které zná jen API, proto dialog nabízí všechny, kdo smí podprocesy řešit.
function ReassignDialog(props: { isOpen: boolean; excluded: ReadonlySet<string>; definition: ProcessDefinition | undefined; stage: Stage | undefined; pending: boolean; error: unknown; onClose(): void; onSubmit(b: ProcessReassign): void }) {
  const t = useT()
  const { users } = useUsers()
  const candidates = props.definition ? resolverCandidates(users, props.definition, props.stage, props.excluded) : users.filter((u) => !props.excluded.has(u.id) && !!u.permissions?.includes('crm:processes:write'))
  const [assignee, setAssignee] = useState<string | null>(null)
  const fieldErrors = props.error instanceof ApiError && props.error.status === 422 ? props.error.fieldErrors() : {}
  return (
    <ModalOverlay className={ui.overlay} isOpen={props.isOpen} onOpenChange={(o) => !o && props.onClose()} isDismissable>
      <Modal className={ui.modal}>
        <Dialog className={ui.dialog}>
          <Heading slot="title">{t('processes.reassign_title')}</Heading>
          <Form
            validationErrors={fieldErrors}
            onSubmit={(e) => {
              e.preventDefault()
              props.onSubmit({ assignee_id: assignee ?? '', reason: String(new FormData(e.currentTarget).get('reason')).trim() })
            }}
          >
            {props.error && !Object.keys(fieldErrors).length ? <ProblemAlert error={props.error} listErrors /> : null}
            <Select name="assignee_id" isRequired selectedKey={assignee} onSelectionChange={(k) => setAssignee(k === null ? null : String(k))} className={ui.field}>
              <Label>{t('processes.field_assignee')}</Label>
              <Button>
                <SelectValue />
              </Button>
              <FieldError className={ui.fieldError} />
              <Popover className={ui.popover}>
                <ListBox className={ui.listBox} items={candidates}>
                  {(u) => (
                    <ListBoxItem id={u.id} className={ui.option}>
                      {u.display_name}
                    </ListBoxItem>
                  )}
                </ListBox>
              </Popover>
            </Select>
            <TextField name="reason" isRequired maxLength={500} className={ui.field}>
              <Label>{t('processes.field_reason')}</Label>
              <TextArea rows={2} />
              <FieldError className={ui.fieldError} />
            </TextField>
            <div className={ui.actions}>
              <Button className={ui.button} slot="close">
                {t('common.cancel')}
              </Button>
              <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={props.pending}>
                {t('processes.reassign')}
              </SubmitButton>
            </div>
          </Form>
        </Dialog>
      </Modal>
    </ModalOverlay>
  )
}
