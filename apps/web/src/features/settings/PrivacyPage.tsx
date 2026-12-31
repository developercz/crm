import { useRef, useState } from 'react'
import { Link } from 'react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Cell, Column, Form, Input, Label, ListBox, ListBoxItem, Popover, Row, Select, SelectValue, Table, TableBody, TableHeader, TextArea, TextField } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { waiverAvailability } from './waiverRules'
import type { ApprovalDecision, ErasureParticipant, ErasureRequest, ErasureWaiverReason, ErasureWithdraw, Page } from '../../api/types'
import { useUsers } from '../../api/hooks'
import { useI18n, useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { EmptyState } from '../../components/EmptyState'
import { LinkedName } from '../privacy/ErasureRequestDialog'
import ui from '../../components/ui.module.css'
import styles from './Settings.module.css'
import { SubmitButton } from '../../components/SubmitButton'

const FILTERS = ['requested', 'processing', 'failed', 'completed', 'all'] as const
type Filter = (typeof FILTERS)[number]
const WITHDRAW_REASONS: ErasureWithdraw['reason_code'][] = ['subject_withdrew', 'duplicate_request', 'wrong_subject', 'other']
const WAIVER_REASONS: ErasureWaiverReason[] = ['client_retired_data_destroyed', 'confirmed_outside_crm', 'no_copy_held']

// Žádosti o výmaz (UX 12, ADR-59, ADR-67, ADR-83, ADR-89). Schvalovatel vidí celý rozsah zahrnutých záznamů před rozhodnutím
// a žadatel tlačítko Schválit nevidí. Průběh po modulech je bez osobních údajů. Selhání jde opakovat.
export function PrivacyPage() {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const { nameOf } = useUsers()
  const [filter, setFilter] = useState<Filter>('requested')
  const [open, setOpen] = useState<string | null>(null)
  const list = useQuery({
    queryKey: ['erasure-requests', filter],
    queryFn: () => api.get<Page<ErasureRequest>>('/v1/privacy/erasure-requests', { ...(filter === 'all' ? {} : { status: filter }), limit: 100 }),
  })
  const items = list.data?.items ?? []
  const selected = items.find((r) => r.id === open)
  return (
    <section aria-labelledby="privacy-title">
      <h2 id="privacy-title">{t('settings.privacy')}</h2>
      <p className={ui.hint}>{t('privacy.intro')}</p>
      <Select selectedKey={filter} onSelectionChange={(k) => setFilter(k as Filter)} className={ui.field}>
        <Label>{t('common.status')}</Label>
        <Button>
          <SelectValue />
        </Button>
        <Popover className={ui.popover}>
          <ListBox className={ui.listBox}>
            {FILTERS.map((f) => (
              <ListBoxItem key={f} id={f} className={ui.option}>
                {t('privacy.filter', { filter: f })}
              </ListBoxItem>
            ))}
          </ListBox>
        </Popover>
      </Select>
      {list.isPending ? (
        <Skeleton label={t('common.loading')} />
      ) : list.error ? (
        <ProblemAlert error={list.error} />
      ) : !items.length ? (
        <EmptyState text={t('privacy.empty')} />
      ) : (
        <div className={ui.tableContainer}>
          <Table aria-label={t('privacy.list')} className={ui.table} selectionMode="single" selectedKeys={open ? [open] : []} onSelectionChange={(keys) => setOpen(keys === 'all' ? null : (String([...keys][0] ?? '') || null))}>
            <TableHeader>
              <Column isRowHeader>{t('privacy.subject')}</Column>
              <Column>{t('privacy.field_reason')}</Column>
              <Column>{t('common.status')}</Column>
              <Column>{t('privacy.requested')}</Column>
              <Column>{t('privacy.due')}</Column>
            </TableHeader>
            <TableBody items={items} dependencies={[nameOf]}>
              {(r) => (
                <Row id={r.id}>
                  <Cell>
                    <LinkedName type={r.subject_type} id={r.subject_id} />
                  </Cell>
                  <Cell>{t('privacy.reason', { reason: r.reason_code ?? 'other' })}</Cell>
                  <Cell>
                    {t('privacy.status', { status: r.status })}
                    {r.participants?.some((p) => p.overdue) ? ` · ${t('privacy.participant_overdue_badge')}` : ''}
                  </Cell>
                  <Cell>{`${i18n.date(r.requested_at)} · ${nameOf(r.requested_by)}`}</Cell>
                  <Cell>{r.status === 'requested' && r.due_at ? i18n.date(r.due_at) : '—'}</Cell>
                </Row>
              )}
            </TableBody>
          </Table>
        </div>
      )}
      {selected ? <RequestDetail key={`${selected.id}-${selected.version}`} request={selected} /> : null}
    </section>
  )
}

function RequestDetail({ request }: { request: ErasureRequest }) {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const { user, can } = useSession()
  const { nameOf } = useUsers()
  const queryClient = useQueryClient()
  const [mode, setMode] = useState<'reject' | 'withdraw' | null>(null)
  const [withdrawReason, setWithdrawReason] = useState<ErasureWithdraw['reason_code']>('subject_withdrew')
  const key = useRef(crypto.randomUUID())
  const act = useMutation({
    mutationFn: (a: { path: 'decision'; body: ApprovalDecision } | { path: 'withdraw'; body: ErasureWithdraw } | { path: 'retry'; body: Record<string, never> }) =>
      api.post<ErasureRequest>(`/v1/privacy/erasure-requests/${request.id}/${a.path}`, a.body, { idempotencyKey: key.current, ifMatch: request.version ?? 1 }),
    onSuccess: async () => {
      key.current = crypto.randomUUID()
      setMode(null)
      await queryClient.invalidateQueries({ queryKey: ['erasure-requests'] })
    },
  })
  const mine = request.requested_by === user.id
  const decidable = request.status === 'requested' && can('crm:privacy:approve') && !mine
  const withdrawable = request.status === 'requested' && mine && can('crm:privacy:request')
  const retryable = request.status === 'failed' && can('crm:privacy:approve')
  const path = (type: string, id: string) => `/${type === 'contact' ? 'contacts' : 'leads'}/${id}`
  return (
    <article className={styles.pending} aria-labelledby="erasure-detail-title">
      <h3 id="erasure-detail-title">{t('privacy.detail_title', { status: t('privacy.status', { status: request.status }) })}</h3>
      <p className={ui.hint}>
        {t('privacy.requested_by', { name: nameOf(request.requested_by), date: i18n.dateTime(request.requested_at) })}
        {request.ticket_ref ? ` · ${t('privacy.ticket_value', { ticket: request.ticket_ref })}` : ''}
      </p>
      <h4>{t('privacy.scope')}</h4>
      <ul>
        {(request.included_records ?? []).map((r) => (
          <li key={r.record_id}>
            <Link to={path(r.record_type, r.record_id)}>
              <LinkedName type={r.record_type} id={r.record_id} />
            </Link>{' '}
            · {t('privacy.inclusion', { inclusion: r.inclusion })}
          </li>
        ))}
      </ul>
      {request.modules?.length ? (
        <>
          <h4>{t('privacy.progress')}</h4>
          {/* Tabulka bez ovládacích prvků se při úzkém okně posouvá v oblasti, která musí jít posunout klávesnicí (WCAG 2.1.1, 1.4.10). */}
          <div className={ui.tableContainer} role="region" aria-label={t('privacy.progress')} tabIndex={0}>
            <table className={ui.table}>
              <thead>
                <tr>
                  <th scope="col">{t('privacy.phase')}</th>
                  <th scope="col">{t('privacy.module')}</th>
                  <th scope="col">{t('common.status')}</th>
                  <th scope="col">{t('privacy.counts')}</th>
                </tr>
              </thead>
              <tbody>
                {[...request.modules]
                  .sort((a, b) => a.phase - b.phase)
                  .map((m) => (
                    <tr key={m.module_id}>
                      <td>{m.phase}</td>
                      <td>
                        <code>{m.module_id}</code>
                      </td>
                      <td>
                        {t('privacy.module_status', { status: m.status })}
                        {m.error_code ? ` · ${m.error_code}` : ''}
                      </td>
                      <td>
                        {i18n.list(
                          Object.entries(m.counts ?? {}).map(([k, v]) => t('privacy.module_count', { table: k, count: v })),
                          'unit',
                        ) || '—'}
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        </>
      ) : null}
      <Participants request={request} />
      <ProblemAlert error={act.error} listErrors />
      {mine && request.status === 'requested' ? <p className={ui.hint}>{t('privacy.own_request')}</p> : null}
      {mode === 'reject' ? (
        <Form
          onSubmit={(e) => {
            e.preventDefault()
            act.mutate({ path: 'decision', body: { decision: 'reject', comment: String(new FormData(e.currentTarget).get('comment')).trim() } })
          }}
        >
          <TextField name="comment" isRequired maxLength={2000} className={ui.field} autoFocus>
            <Label>{t('processes.field_comment')}</Label>
            <TextArea rows={2} />
            <span className={ui.hint}>{t('processes.comment_hint')}</span>
          </TextField>
          <div className={ui.rowActions}>
            <Button className={ui.button} onPress={() => setMode(null)}>
              {t('common.cancel')}
            </Button>
            <SubmitButton type="submit" className={ui.button} isDisabled={act.isPending}>
              {t('processes.deny')}
            </SubmitButton>
          </div>
        </Form>
      ) : mode === 'withdraw' ? (
        <Form
          onSubmit={(e) => {
            e.preventDefault()
            const ticket = String(new FormData(e.currentTarget).get('ticket_ref') ?? '').trim()
            act.mutate({ path: 'withdraw', body: { reason_code: withdrawReason, ...(ticket ? { ticket_ref: ticket } : {}) } })
          }}
        >
          <Select selectedKey={withdrawReason} onSelectionChange={(k) => setWithdrawReason(k as ErasureWithdraw['reason_code'])} className={ui.field}>
            <Label>{t('privacy.withdraw_reason')}</Label>
            <Button>
              <SelectValue />
            </Button>
            <Popover className={ui.popover}>
              <ListBox className={ui.listBox}>
                {WITHDRAW_REASONS.map((r) => (
                  <ListBoxItem key={r} id={r} className={ui.option}>
                    {t('privacy.withdraw_reason_value', { reason: r })}
                  </ListBoxItem>
                ))}
              </ListBox>
            </Popover>
          </Select>
          <TextField name="ticket_ref" isRequired={withdrawReason === 'other'} className={ui.field}>
            <Label>{t('privacy.field_ticket')}</Label>
            <Input />
          </TextField>
          <div className={ui.rowActions}>
            <Button className={ui.button} onPress={() => setMode(null)}>
              {t('common.cancel')}
            </Button>
            <SubmitButton type="submit" className={ui.button} isDisabled={act.isPending}>
              {t('privacy.withdraw')}
            </SubmitButton>
          </div>
        </Form>
      ) : (
        <div className={ui.rowActions}>
          {decidable ? (
            <>
              <Button className={`${ui.button} ${ui.primary}`} isDisabled={act.isPending} onPress={() => act.mutate({ path: 'decision', body: { decision: 'approve' } })}>
                {t('privacy.approve')}
              </Button>
              <Button className={ui.button} onPress={() => setMode('reject')}>
                {t('processes.deny')}
              </Button>
            </>
          ) : null}
          {withdrawable ? (
            <Button className={ui.button} onPress={() => setMode('withdraw')}>
              {t('privacy.withdraw')}
            </Button>
          ) : null}
          {retryable ? (
            <Button className={`${ui.button} ${ui.primary}`} isDisabled={act.isPending} onPress={() => act.mutate({ path: 'retry', body: {} })}>
              {t('privacy.retry')}
            </Button>
          ) : null}
        </div>
      )}
    </article>
  )
}

// Externí účastníci výmazu a stav jejich potvrzení (ADR-233). Výmaz v CRM na potvrzení nečeká, chybějící potvrzení po lhůtě
// je samostatně viditelné. Bez modulu integrations API účastníky nevrací (null) a detail to řekne. Čekající potvrzení
// pozastaveného klienta smí držitel crm:privacy:approve prominout s kódem důvodu (ADR-250).
function Participants({ request }: { request: ErasureRequest }) {
  const t = useT()
  const i18n = useI18n()
  const { can, user } = useSession()
  const { nameOf } = useUsers()
  const [waiving, setWaiving] = useState<string | null>(null)
  if (request.participants === null) return <p className={ui.hint}>{t('privacy.participants_unavailable')}</p>
  if (!request.participants?.length) return null
  // Kdo klienta pozastavil, neprominí, a pozastavení bez záznamu, kdo ho provedl, nedovolí prominout nikomu (ADR-257).
  const waiver = (p: ErasureParticipant) => waiverAvailability(p, user.id, can('crm:privacy:approve'))
  const selected = request.participants.find((p) => p.client_id === waiving)
  return (
    <>
      <h4 id="erasure-participants-title">{t('privacy.participants')}</h4>
      <p className={ui.hint}>{t('privacy.participants_hint')}</p>
      <div className={ui.tableContainer} role="region" aria-labelledby="erasure-participants-title" tabIndex={0}>
        <table className={ui.table}>
          <thead>
            <tr>
              <th scope="col">{t('privacy.participant')}</th>
              <th scope="col">{t('privacy.participant_status_label')}</th>
              <th scope="col">{t('privacy.participant_due')}</th>
              <th scope="col">{t('privacy.participant_counts')}</th>
              <th scope="col">{t('privacy.participant_actions')}</th>
            </tr>
          </thead>
          <tbody>
            {request.participants.map((p) => (
              <tr key={p.client_id}>
                <td>
                  {p.client_name}
                  {p.client_status === 'suspended' ? <span className={ui.badge}> {t('privacy.participant_client_suspended')}</span> : null}
                </td>
                <td>
                  {t('privacy.participant_status', { status: p.status })}
                  {p.overdue ? <strong>{` · ${t('privacy.participant_overdue')}`}</strong> : null}
                  {p.confirmed_at ? ` · ${i18n.dateTime(p.confirmed_at)}` : ''}
                  {p.waiver ? (
                    <span className={`${ui.hint} ${styles.block}`}>
                      {t('privacy.participant_waiver', { reason: p.waiver.reason_code, name: nameOf(p.waiver.waived_by), date: i18n.dateTime(p.waiver.waived_at) })}
                    </span>
                  ) : null}
                </td>
                <td>{p.due_at ? i18n.dateTime(p.due_at) : '—'}</td>
                <td>
                  {i18n.list(
                    Object.entries(p.counts ?? {}).map(([k, v]) => t('privacy.module_count', { table: k, count: v })),
                    'unit',
                  ) || '—'}
                </td>
                <td>
                  {waiver(p) === 'allowed' ? (
                    <Button className={ui.button} onPress={() => setWaiving(p.client_id)} aria-label={t('privacy.waive_for', { client: p.client_name })}>
                      {t('privacy.waive')}
                    </Button>
                  ) : waiver(p) === 'blocked_self' ? (
                    <span className={ui.hint}>{t('privacy.waive_blocked_self')}</span>
                  ) : waiver(p) === 'blocked_unknown' ? (
                    <span className={ui.hint}>{t('privacy.waive_blocked_unknown')}</span>
                  ) : (
                    '—'
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {selected ? <WaiveForm key={selected.client_id} request={request} participant={selected} onDone={() => setWaiving(null)} /> : null}
    </>
  )
}

// Prominutí potvrzení s povinným kódem důvodu. Volný text se nepřijímá, evidence výmazu nesmí nést osobní údaj (ADR-250).
function WaiveForm({ request, participant, onDone }: { request: ErasureRequest; participant: ErasureParticipant; onDone(): void }) {
  const t = useT()
  const api = useApi()
  const queryClient = useQueryClient()
  const [reason, setReason] = useState<ErasureWaiverReason | null>(null)
  const key = useRef(crypto.randomUUID())
  const waive = useMutation({
    mutationFn: (reason_code: ErasureWaiverReason) => api.post<ErasureParticipant>(`/v1/privacy/erasure-requests/${request.id}/participants/${participant.client_id}/waiver`, { reason_code }, { idempotencyKey: key.current }),
    onSuccess: async () => {
      onDone()
      await queryClient.invalidateQueries({ queryKey: ['erasure-requests'] })
    },
  })
  return (
    <Form
      aria-labelledby="erasure-waive-title"
      onSubmit={(e) => {
        e.preventDefault()
        if (reason) waive.mutate(reason)
      }}
    >
      <h4 id="erasure-waive-title">{t('privacy.waive_title', { client: participant.client_name })}</h4>
      <p className={ui.hint}>{t('privacy.waive_hint')}</p>
      <Select selectedKey={reason} onSelectionChange={(k) => setReason(k as ErasureWaiverReason)} isRequired className={ui.field} autoFocus>
        <Label>{t('privacy.waive_reason')}</Label>
        <Button>
          <SelectValue />
        </Button>
        <Popover className={ui.popover}>
          <ListBox className={ui.listBox}>
            {WAIVER_REASONS.map((r) => (
              <ListBoxItem key={r} id={r} className={ui.option}>
                {t('privacy.waiver_reason', { reason: r })}
              </ListBoxItem>
            ))}
          </ListBox>
        </Popover>
      </Select>
      <ProblemAlert error={waive.error} listErrors />
      <div className={ui.rowActions}>
        <Button className={ui.button} onPress={onDone}>
          {t('common.cancel')}
        </Button>
        <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={!reason || waive.isPending}>
          {t('privacy.waive')}
        </SubmitButton>
      </div>
    </Form>
  )
}
