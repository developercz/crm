import { useRef, useState } from 'react'
import { Link, useParams } from 'react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Cell, Column, Row, Tab, TabList, TabPanel, Table, TableBody, TableHeader, Tabs } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { Deal, DealHistoryEntry, DealHold, DealStageChange, DealUpdate, Pipeline } from '../../api/types'
import { usePaged, usePipelines, usePolicies, useReasonCodes, useUsers } from '../../api/hooks'
import { localized, useI18n, useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { NotFound } from '../../components/NotFound'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { EmptyState } from '../../components/EmptyState'
import { StageBar, type StageTarget } from './StageBar'
import { CloseDialog, ReopenDialog } from './StageDialogs'
import { HoldDialog } from './HoldDialog'
import { DealForm } from './DealForm'
import ui from '../../components/ui.module.css'
import record from '../../components/record.module.css'
import styles from './Deal.module.css'

// Stránka obchodu: souhrn, pruh fází, karty Podrobnosti a Historie (UX 6, 6.4).
export function DealPage() {
  const { id } = useParams<{ id: string }>()
  const t = useT()
  const api = useApi()
  const deal = useQuery({ queryKey: ['deal', id], queryFn: () => api.get<Deal>(`/v1/deals/${id}`) })
  const { pipelines, isPending, error } = usePipelines()
  if (deal.isPending || isPending) return <Skeleton lines={6} label={t('common.loading')} />
  if (deal.error instanceof ApiError && deal.error.status === 404) return <NotFound />
  if (deal.error || error) return <ProblemAlert error={deal.error ?? error} />
  const pipeline = pipelines.find((p) => p.id === deal.data.pipeline_id)
  if (!pipeline) return <ProblemAlert error={new Error('pipeline')} />
  return <DealDetail deal={deal.data} pipeline={pipeline} />
}

function DealDetail({ deal, pipeline }: { deal: Deal; pipeline: Pipeline }) {
  const t = useT()
  const i18n = useI18n()
  const { nameOf } = useUsers()
  return (
    <article aria-labelledby="deal-title">
      <header className={record.summary}>
        <p className={record.kind}>{t('deals.kind')}</p>
        <h1 id="deal-title">{deal.name}</h1>
        <p className={record.facts}>
          {deal.account_name && deal.account_id ? <Link to={`/accounts/${deal.account_id}`}>{deal.account_name}</Link> : null}
          <span>{i18n.money(deal.amount.amount, deal.amount.currency)}</span>
          {deal.expected_close_date ? <span>{t('deals.expected_close_value', { date: i18n.date(deal.expected_close_date) })}</span> : null}
          <span>{t('deals.owner_value', { name: nameOf(deal.owner_id) })}</span>
          <span className={ui.badge}>{t(`deals.status_${deal.status}`)}</span>
        </p>
        <QuickActions deal={deal} />
      </header>
      <StageSection deal={deal} pipeline={pipeline} />
      <Tabs className={record.tabs}>
        <TabList aria-label={t('record.tabs')} className={record.tabList}>
          <Tab id="details" className={record.tab}>
            {t('record.tab_details')}
          </Tab>
          <Tab id="history" className={record.tab}>
            {t('record.tab_history')}
          </Tab>
        </TabList>
        <TabPanel id="details" className={record.panel}>
          <Details deal={deal} pipeline={pipeline} />
        </TabPanel>
        <TabPanel id="history" className={record.panel}>
          <History deal={deal} pipeline={pipeline} />
        </TabPanel>
      </Tabs>
    </article>
  )
}

// Změna obchodu s If-Match a jedním Idempotency-Key na pokus (UX 9). Odpověď nahradí obchod v cache.
function useDealChange<B>(deal: Deal, send: (body: B, opts: { idempotencyKey: string; ifMatch: number }) => Promise<Deal>, onDone: () => void) {
  const queryClient = useQueryClient()
  const idempotencyKey = useRef(crypto.randomUUID())
  const mutation = useMutation({
    mutationFn: ({ body, version }: { body: B; version: number }) => send(body, { idempotencyKey: idempotencyKey.current, ifMatch: version }),
    onSuccess: async (updated) => {
      idempotencyKey.current = crypto.randomUUID()
      queryClient.setQueryData(['deal', deal.id], updated)
      onDone()
      await queryClient.invalidateQueries({ queryKey: ['deals'] })
      await queryClient.invalidateQueries({ queryKey: ['deal-history', deal.id] })
    },
    onError: () => {
      idempotencyKey.current = crypto.randomUUID()
    },
  })
  const conflict = mutation.error instanceof ApiError && mutation.error.status === 412
  const reload = async () => {
    mutation.reset()
    await queryClient.invalidateQueries({ queryKey: ['deal', deal.id] })
  }
  return { mutation, conflict, reload, submit: (body: B) => mutation.mutate({ body, version: deal.version }) }
}

function ConflictAlert({ onReload, onOverwrite }: { onReload(): void; onOverwrite?: () => void }) {
  const t = useT()
  return (
    <div role="alert" className={ui.alert}>
      <strong>{t('error.conflict')}</strong>
      <div className={ui.actions}>
        <Button className={ui.button} onPress={onReload}>
          {t('record.conflict_reload')}
        </Button>
        {onOverwrite ? (
          <Button className={`${ui.button} ${ui.primary}`} onPress={onOverwrite}>
            {t('record.conflict_overwrite')}
          </Button>
        ) : null}
      </div>
    </div>
  )
}

// Rychlé akce v souhrnu: pozastavení, prodloužení a obnovení otevřeného obchodu (UX 6.4, ADR-48, ADR-84).
function QuickActions({ deal }: { deal: Deal }) {
  const t = useT()
  const api = useApi()
  const { can } = useSession()
  const [holding, setHolding] = useState(false)
  const hold = useDealChange<DealHold>(deal, (body, opts) => api.post<Deal>(`/v1/deals/${deal.id}/hold`, body, opts), () => setHolding(false))
  if (!can('crm:deals:write') || deal.status !== 'open') return null
  return (
    <>
      <div className={styles.quickActions}>
        <Button className={ui.button} onPress={() => setHolding(true)}>
          {deal.on_hold ? t('deals.hold_extend') : t('deals.hold')}
        </Button>
        {deal.on_hold ? (
          <Button className={ui.button} isDisabled={hold.mutation.isPending} onPress={() => hold.submit({ on_hold: false })}>
            {t('deals.resume')}
          </Button>
        ) : null}
      </div>
      {hold.conflict ? <ConflictAlert onReload={() => void hold.reload()} /> : !holding ? <ProblemAlert error={hold.mutation.error} /> : null}
      <HoldDialog
        key={`hold-${deal.version}`}
        deal={deal}
        isOpen={holding && !hold.conflict}
        onOpenChange={(o) => {
          setHolding(o)
          hold.mutation.reset()
        }}
        pending={hold.mutation.isPending}
        error={hold.mutation.error}
        onSubmit={hold.submit}
      />
    </>
  )
}

// Pruh fází s akcí pro vybranou fázi. Brány a podmínky kontroluje API, UI ukáže jeho odpověď (UX 6.4, UX 9).
function StageSection({ deal, pipeline }: { deal: Deal; pipeline: Pipeline }) {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const { can } = useSession()
  const policies = usePolicies()
  const [selected, setSelected] = useState<StageTarget | null>(null)
  const [dialog, setDialog] = useState<'close' | 'reopen' | null>(null)
  const stage = useDealChange<DealStageChange>(
    deal,
    (body, opts) => api.post<Deal>(`/v1/deals/${deal.id}/stage`, body, opts),
    () => {
      setSelected(null)
      setDialog(null)
    },
  )
  const change = stage.mutation
  const conflict = stage.conflict
  const reload = async () => {
    setDialog(null)
    await stage.reload()
  }

  const writable = can('crm:deals:write') && !deal.on_hold
  const canReopen = can('crm:deals:reopen') && policies.data?.values.deal_reopen_enabled !== false
  const closed = deal.status !== 'open'
  const select = (target: StageTarget) => {
    change.reset()
    setSelected(target)
  }
  const targetStage = selected?.kind === 'stage' ? pipeline.stages.find((s) => s.id === selected.stageId) : undefined
  const stageName = targetStage ? localized(targetStage.name, targetStage.name_translations, i18n.locale) : ''

  let action = null
  if (writable && selected?.kind === 'close' && (!closed || canReopen)) {
    action = (
      <Button className={`${ui.button} ${ui.primary}`} onPress={() => setDialog('close')}>
        {closed ? t('deals.change_outcome') : t('deals.close')}
      </Button>
    )
  } else if (writable && targetStage && !closed && targetStage.id !== deal.stage_id) {
    action = (
      <Button className={`${ui.button} ${ui.primary}`} isDisabled={change.isPending} onPress={() => stage.submit({ stage_id: targetStage.id })}>
        {t('deals.move_to', { stage: stageName })}
      </Button>
    )
  } else if (writable && targetStage && closed && canReopen) {
    action = (
      <Button className={`${ui.button} ${ui.primary}`} onPress={() => setDialog('reopen')}>
        {t('deals.reopen_to', { stage: stageName })}
      </Button>
    )
  } else if (writable && selected && closed && !canReopen) {
    action = <p className={ui.hint}>{t('deals.reopen_not_allowed')}</p>
  }

  return (
    <div>
      {deal.on_hold ? (
        <p className={styles.hold} role="status">
          {deal.on_hold_until ? t('deals.on_hold_until', { date: i18n.date(deal.on_hold_until) }) : t('deals.on_hold')}
        </p>
      ) : null}
      <StageBar deal={deal} pipeline={pipeline} selected={selected} onSelect={select} interactive={writable} />
      <div className={styles.stageActions}>{action}</div>
      {conflict ? (
        <ConflictAlert onReload={() => void reload()} />
      ) : dialog === null ? (
        <ProblemAlert error={change.error} listErrors />
      ) : null}
      <CloseDialog
        key={`close-${deal.version}`}
        deal={deal}
        pipeline={pipeline}
        isOpen={dialog === 'close' && !conflict}
        onOpenChange={(o) => {
          setDialog(o ? 'close' : null)
          change.reset()
        }}
        pending={change.isPending}
        error={change.error}
        onSubmit={stage.submit}
      />
      {targetStage ? (
        <ReopenDialog
          key={`reopen-${deal.version}`}
          deal={deal}
          pipeline={pipeline}
          stageId={targetStage.id}
          isOpen={dialog === 'reopen' && !conflict}
          onOpenChange={(o) => {
            setDialog(o ? 'reopen' : null)
            change.reset()
          }}
          pending={change.isPending}
          error={change.error}
          onSubmit={stage.submit}
        />
      ) : null}
    </div>
  )
}

// Podrobnosti s úpravou. Souběžná změna nabídne načtení nebo přepsání rozepsanými hodnotami (UX 9).
function Details({ deal, pipeline }: { deal: Deal; pipeline: Pipeline }) {
  const t = useT()
  const api = useApi()
  const { can } = useSession()
  const queryClient = useQueryClient()
  const [editing, setEditing] = useState(false)
  const [pending, setPending] = useState<DealUpdate | null>(null)
  const save = useDealChange<DealUpdate>(deal, (body, opts) => api.patch<Deal>(`/v1/deals/${deal.id}`, body, { ifMatch: opts.ifMatch }), () => {
    setEditing(false)
    setPending(null)
  })
  const overwrite = async () => {
    const latest = await api.get<Deal>(`/v1/deals/${deal.id}`)
    queryClient.setQueryData(['deal', deal.id], latest)
    save.mutation.mutate({ body: pending!, version: latest.version })
  }
  if (editing) {
    return (
      <>
        {save.conflict ? (
          <ConflictAlert
            onReload={() => {
              setEditing(false)
              void save.reload()
            }}
            onOverwrite={() => void overwrite()}
          />
        ) : null}
        <DealForm
          deal={deal}
          pending={save.mutation.isPending}
          error={save.conflict ? null : save.mutation.error}
          onCancel={() => {
            setEditing(false)
            save.mutation.reset()
          }}
          onSave={(changes) => {
            if (!Object.keys(changes).length) return setEditing(false)
            setPending(changes)
            save.submit(changes)
          }}
        />
      </>
    )
  }
  return (
    <>
      <DealFields deal={deal} pipeline={pipeline} />
      {can('crm:deals:write') ? (
        <Button className={ui.button} onPress={() => setEditing(true)}>
          {t('common.edit')}
        </Button>
      ) : null}
    </>
  )
}

function DealFields({ deal, pipeline }: { deal: Deal; pipeline: Pipeline }) {
  const t = useT()
  const i18n = useI18n()
  const { nameOf } = useUsers()
  const reasons = useReasonCodes('deal_loss', !!deal.loss_reason_code)
  const stage = pipeline.stages.find((s) => s.id === deal.stage_id)
  const money = (m: Deal['amount'] | null | undefined) => (m ? i18n.money(m.amount, m.currency) : '—')
  const reason = reasons.codes.find((c) => c.code === deal.loss_reason_code)
  return (
    <dl className={record.fields}>
      <dt>{t('deals.field_name')}</dt>
      <dd>{deal.name}</dd>
      <dt>{t('deals.field_account')}</dt>
      <dd>{deal.account_name ?? '—'}</dd>
      <dt>{t('deals.field_pipeline')}</dt>
      <dd>{localized(pipeline.name, pipeline.name_translations, i18n.locale)}</dd>
      <dt>{t('deals.field_stage')}</dt>
      <dd>{stage ? localized(stage.name, stage.name_translations, i18n.locale) : '—'}</dd>
      <dt>{t('deals.field_amount')}</dt>
      <dd>{money(deal.amount)}</dd>
      <dt>{t('deals.field_list_amount')}</dt>
      <dd>{money(deal.list_amount)}</dd>
      <dt>{t('deals.field_discount')}</dt>
      <dd>{deal.discount_percent === null || deal.discount_percent === undefined ? '—' : t('deals.percent', { value: deal.discount_percent / 100 })}</dd>
      <dt>{t('deals.field_probability')}</dt>
      <dd>{t('deals.percent', { value: deal.probability ?? 0 })}</dd>
      <dt>{t('deals.field_forecast')}</dt>
      <dd>{t('deals.forecast', { category: deal.forecast_category ?? 'pipeline' })}</dd>
      <dt>{t('deals.field_expected_close')}</dt>
      <dd>{deal.expected_close_date ? i18n.date(deal.expected_close_date) : '—'}</dd>
      <dt>{t('common.owner')}</dt>
      <dd>{nameOf(deal.owner_id)}</dd>
      {deal.status !== 'open' ? (
        <>
          <dt>{t('deals.field_closed_at')}</dt>
          <dd>{deal.closed_at ? i18n.date(deal.closed_at) : '—'}</dd>
          <dt>{t('deals.field_actual_amount')}</dt>
          <dd>{money(deal.actual_amount)}</dd>
        </>
      ) : null}
      {deal.status === 'lost' ? (
        <>
          <dt>{t('deals.field_loss_reason')}</dt>
          <dd>{reason ? localized(reason.label, reason.label_translations, i18n.locale) : (deal.loss_reason_code ?? '—')}</dd>
          <dt>{t('deals.field_loss_note')}</dt>
          <dd>{deal.loss_note ?? '—'}</dd>
        </>
      ) : null}
    </dl>
  )
}

// Historie přechodů a změn obchodu (ADR-32, ADR-40).
function History({ deal, pipeline }: { deal: Deal; pipeline: Pipeline }) {
  const t = useT()
  const i18n = useI18n()
  const { nameOf } = useUsers()
  const { stageOf } = usePipelines()
  const history = usePaged<DealHistoryEntry>(['deal-history', deal.id], `/v1/deals/${deal.id}/history`)
  const stageName = (id: string | null | undefined) => {
    const s = stageOf(id) ?? pipeline.stages.find((x) => x.id === id)
    return s ? localized(s.name, s.name_translations, i18n.locale) : ''
  }
  if (history.isPending) return <Skeleton label={t('common.loading')} />
  if (history.error) return <ProblemAlert error={history.error} />
  if (!history.items.length) return <EmptyState text={t('deals.history_empty')} />
  return (
    <>
      <Table aria-label={t('record.tab_history')} className={ui.table}>
        <TableHeader>
          <Column isRowHeader>{t('deals.history_when')}</Column>
          <Column>{t('deals.history_change')}</Column>
          <Column>{t('deals.field_stage')}</Column>
          <Column>{t('deals.history_who')}</Column>
        </TableHeader>
        <TableBody items={history.items}>
          {(h) => (
            <Row id={h.id}>
              <Cell>{i18n.dateTime(h.occurred_at)}</Cell>
              <Cell>{t('deals.history_type', { type: h.change_type })}</Cell>
              <Cell>{[stageName(h.from_stage_id), stageName(h.to_stage_id)].filter(Boolean).join(' → ')}</Cell>
              <Cell>{h.actor_id ? nameOf(h.actor_id) : t('deals.history_system')}</Cell>
            </Row>
          )}
        </TableBody>
      </Table>
      {history.hasNextPage ? (
        <Button className={ui.button} onPress={() => void history.fetchNextPage()}>
          {t('common.load_more')}
        </Button>
      ) : null}
    </>
  )
}
