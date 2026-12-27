import { useState, type ReactNode } from 'react'
import { Link, useParams } from 'react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Cell, Column, Row, Tab, TabList, TabPanel, Table, TableBody, TableHeader, Tabs } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { Deal, DealGates, DealHistoryEntry, DealHold, DealPipelineChange, DealStageChange, DealUpdate, GateStatus, Pipeline } from '../../api/types'
import { usePaged, usePipelines, usePolicies, useReasonCodes, useUsers } from '../../api/hooks'
import { localized, useI18n, useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { NotFound } from '../../components/NotFound'
import { AccessEnded } from '../../components/AccessEnded'
import { ProblemAlert } from '../../components/ProblemAlert'
import { ConflictAlert } from '../../components/ConflictAlert'
import { useRecordChange, type ChangeOpts } from '../../api/useRecordChange'
import { Skeleton } from '../../components/Skeleton'
import { EmptyState } from '../../components/EmptyState'
import { StageBar, type StageTarget } from './StageBar'
import { CloseDialog, ReopenDialog } from './StageDialogs'
import { HoldDialog } from './HoldDialog'
import { PipelineChangeDialog } from './PipelineChangeDialog'
import { DealForm } from './DealForm'
import { ProcessList } from '../processes/ProcessList'
import { StartProcessDialog } from '../processes/StartProcessDialog'
import { Attachments } from '../attachments/Attachments'
import { Timeline } from '../activities/Timeline'
import { TaskList } from '../tasks/TaskList'
import { useRecordVisit } from '../search/recent'
import { useRememberedTab } from '../../components/useRememberedTab'
import ui from '../../components/ui.module.css'
import record from '../../components/record.module.css'
import { LayoutDetail } from '../layouts/LayoutDetail'
import styles from './Deal.module.css'

// Stránka obchodu: souhrn, pruh fází, karty Podrobnosti a Historie (UX 6, 6.4).
export function DealPage() {
  const { id } = useParams<{ id: string }>()
  const t = useT()
  const api = useApi()
  const deal = useQuery({ queryKey: ['deal', id], queryFn: () => api.get<Deal>(`/v1/deals/${id}`) })
  const { pipelines, isPending, error } = usePipelines()
  if (deal.isPending || isPending) return <Skeleton lines={6} label={t('common.loading')} />
  // Obchod viděný jen výjimkou řešitele po skončení přidělení (ADR-175). Dřív načtený obchod zůstává v cache s access resolver.
  if (deal.error instanceof ApiError && deal.error.status === 404 && deal.data?.access === 'resolver') return <AccessEnded />
  if (deal.error instanceof ApiError && deal.error.status === 404) return <NotFound />
  if (deal.error || error) return <ProblemAlert error={deal.error ?? error} />
  const pipeline = pipelines.find((p) => p.id === deal.data.pipeline_id)
  if (!pipeline) return <ProblemAlert error={new Error('pipeline')} />
  return <DealDetail deal={deal.data} pipeline={pipeline} />
}

function DealDetail({ deal, pipeline }: { deal: Deal; pipeline: Pipeline }) {
  useRecordVisit('deal', deal.id, deal.name)
  return deal.access === 'resolver' ? <ResolverDealDetail deal={deal} pipeline={pipeline} /> : <ScopeDealDetail deal={deal} pipeline={pipeline} />
}

// Obchod mimo rozsah dat viděný jen výjimkou řešitele podprocesu (ADR-92, ADR-99, ADR-175). API mu otevírá jen detail
// obchodu, historie, stav bran, související seznamy a akce vrací 404 nebo prázdný výsledek. Stránka proto ukáže jen
// souhrn, pruh fází bez bran a podrobnosti, bez odkazu na firmu a bez akcí.
function ResolverDealDetail({ deal, pipeline }: { deal: Deal; pipeline: Pipeline }) {
  const t = useT()
  return (
    <article aria-labelledby="deal-title">
      <DealSummary deal={deal} />
      <p className={ui.hint}>{t('record.resolver_view')}</p>
      <StageBar deal={deal} pipeline={pipeline} selected={null} onSelect={() => undefined} interactive={false} />
      <section aria-labelledby="deal-details-title">
        <h2 id="deal-details-title">{t('record.tab_details')}</h2>
        <DealDetails deal={deal} pipeline={pipeline} />
      </section>
    </article>
  )
}

function DealSummary({ deal, children }: { deal: Deal; children?: ReactNode }) {
  const t = useT()
  const i18n = useI18n()
  const { nameOf } = useUsers()
  const resolver = deal.access === 'resolver'
  return (
    <header className={record.summary}>
      <p className={record.kind}>{t('deals.kind')}</p>
      <h1 id="deal-title">{deal.name}</h1>
      <p className={record.facts}>
        {/* Firma mimo rozsah dat se ukazuje jen názvem, její detail by vrátil 404 (ADR-113). */}
        {deal.account_name && deal.account_id ? resolver ? <span>{deal.account_name}</span> : <Link to={`/accounts/${deal.account_id}`}>{deal.account_name}</Link> : null}
        <span>{i18n.money(deal.amount.amount, deal.amount.currency)}</span>
        {deal.expected_close_date ? <span>{t('deals.expected_close_value', { date: i18n.date(deal.expected_close_date) })}</span> : null}
        <span>{t('deals.owner_value', { name: nameOf(deal.owner_id) })}</span>
        <span className={ui.badge}>{t(`deals.status_${deal.status}`)}</span>
      </p>
      {children}
    </header>
  )
}

function ScopeDealDetail({ deal, pipeline }: { deal: Deal; pipeline: Pipeline }) {
  const t = useT()
  const { can } = useSession()
  const tab = useRememberedTab('deal', ['details', 'history', can('crm:attachments:read') && 'attachments'])
  return (
    <article aria-labelledby="deal-title">
      <DealSummary deal={deal}>
        <QuickActions deal={deal} />
      </DealSummary>
      <StageSection deal={deal} pipeline={pipeline} />
      <div className={record.layout}>
        <Tabs className={record.tabs} selectedKey={tab.selectedKey} onSelectionChange={tab.onSelectionChange}>
          <TabList aria-label={t('record.tabs')} className={record.tabList}>
            <Tab id="details" className={record.tab}>
              {t('record.tab_details')}
            </Tab>
            <Tab id="history" className={record.tab}>
              {t('record.tab_history')}
            </Tab>
            {can('crm:attachments:read') ? (
              <Tab id="attachments" className={record.tab}>
                {t('attachments.title')}
              </Tab>
            ) : null}
          </TabList>
          <TabPanel id="details" className={record.panel}>
            <Details deal={deal} pipeline={pipeline} />
          </TabPanel>
          <TabPanel id="history" className={record.panel}>
            <History deal={deal} pipeline={pipeline} />
          </TabPanel>
          {can('crm:attachments:read') ? (
            <TabPanel id="attachments" className={record.panel}>
              {/* Obchod API pro přílohy nezamyká, nahrát smí každý, kdo obchod vidí a má crm:attachments:write (ADR-51). */}
              <Attachments parentType="deal" parentId={deal.id} />
            </TabPanel>
          ) : null}
        </Tabs>
        <aside className={record.aside} aria-label={t('record.aside')}>
          {can('crm:processes:read') ? (
            <>
              <section aria-labelledby="aside-processes">
                <h2 id="aside-processes">{t('processes.list')}</h2>
                <ProcessList parentType="deal" parentId={deal.id} />
              </section>
            </>
          ) : null}
          {can('crm:activities:read') || can('crm:tasks:read') ? (
            <>
              {can('crm:tasks:read') ? <TaskList query={{ deal_id: deal.id }} parent={{ deal_id: deal.id }} writable={true} title={t('tasks.title')} /> : null}
              {can('crm:activities:read') ? <Timeline record={{ deal_id: deal.id }} writable={true} /> : null}
            </>
          ) : null}
        </aside>
      </div>
    </article>
  )
}

// Změna obchodu obnoví i seznamy obchodů a historii obchodu.
function useDealChange<B>(deal: Deal, send: (body: B, opts: ChangeOpts) => Promise<Deal>, onDone: () => void) {
  return useRecordChange<Deal, B>({ key: ['deal', deal.id], version: deal.version, send, onDone, related: [['deals'], ['deal-history', deal.id], ['deal-gates', deal.id]] })
}

// Rychlé akce v souhrnu: pozastavení, prodloužení a obnovení otevřeného obchodu (UX 6.4, ADR-48, ADR-84).
function QuickActions({ deal }: { deal: Deal }) {
  const t = useT()
  const api = useApi()
  const { can } = useSession()
  const [holding, setHolding] = useState(false)
  const [starting, setStarting] = useState(false)
  const [moving, setMoving] = useState(false)
  const pipelineChange = useDealChange<DealPipelineChange>(
    deal,
    (body, opts) => api.post<Deal>(`/v1/deals/${deal.id}/pipeline`, body, opts),
    () => setMoving(false),
  )
  const hold = useDealChange<DealHold>(
    deal,
    (body, opts) => api.post<Deal>(`/v1/deals/${deal.id}/hold`, body, opts),
    () => setHolding(false),
  )
  const canHold = can('crm:deals:write')
  const canStart = can('crm:processes:write')
  if (deal.status !== 'open' || (!canHold && !canStart)) return null
  return (
    <>
      <div className={styles.quickActions}>
        {canStart ? (
          <Button className={ui.button} onPress={() => setStarting(true)}>
            {t('processes.start_action')}
          </Button>
        ) : null}
        {canHold ? (
          <Button className={ui.button} onPress={() => setHolding(true)}>
            {deal.on_hold ? t('deals.hold_extend') : t('deals.hold')}
          </Button>
        ) : null}
        {canHold && !deal.on_hold ? (
          <Button className={ui.button} onPress={() => setMoving(true)}>
            {t('deals.pipeline_change')}
          </Button>
        ) : null}
        {canHold && deal.on_hold ? (
          <Button className={ui.button} isDisabled={hold.mutation.isPending} onPress={() => hold.submit({ on_hold: false })}>
            {t('deals.resume')}
          </Button>
        ) : null}
      </div>
      {hold.conflict ? <ConflictAlert onReload={() => void hold.reload()} /> : !holding ? <ProblemAlert error={hold.mutation.error} /> : null}
      {pipelineChange.conflict ? <ConflictAlert onReload={() => void pipelineChange.reload()} /> : null}
      <PipelineChangeDialog
        key={`pipeline-${deal.version}`}
        deal={deal}
        isOpen={moving && !pipelineChange.conflict}
        onOpenChange={(o) => {
          setMoving(o)
          pipelineChange.mutation.reset()
        }}
        pending={pipelineChange.mutation.isPending}
        error={pipelineChange.mutation.error}
        onSubmit={pipelineChange.submit}
      />
      <StartProcessDialog parentType="deal" parentId={deal.id} ownerId={deal.owner_id} isOpen={starting} onOpenChange={setStarting} />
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
  // Stav bran z API bez vedlejších účinků (ADR-119). Bez přístupu, například pro řešitele mimo rozsah dat, ho pruh nepoužije.
  const gates = useQuery({
    queryKey: ['deal-gates', deal.id, deal.version],
    retry: false,
    queryFn: () => api.get<DealGates>(`/v1/deals/${deal.id}/gates`),
  })
  const gateStatus = gates.data ? new Map(gates.data.stages.map((s) => [s.stage_id, s.gates])) : undefined
  const targetStage = selected?.kind === 'stage' ? pipeline.stages.find((s) => s.id === selected.stageId) : undefined
  const wonStageId = pipeline.stages.find((s) => s.is_won && !s.archived)?.id
  const targetId = selected?.kind === 'close' ? wonStageId : targetStage?.id
  const unmet = (targetId && gateStatus?.get(targetId)?.filter((g) => !g.satisfied)) || []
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
      <StageBar deal={deal} pipeline={pipeline} selected={selected} onSelect={select} interactive={writable} {...(gateStatus ? { gateStatus } : {})} />
      {unmet.length ? <UnmetGates gates={unmet} /> : null}
      <div className={styles.stageActions}>{action}</div>
      {conflict ? <ConflictAlert onReload={() => void reload()} /> : dialog === null ? <ProblemAlert error={change.error} listErrors /> : null}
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
// Nesplněné brány vybrané fáze s odkazem na podproces, který je může splnit (UX 6.4).
function UnmetGates({ gates }: { gates: GateStatus[] }) {
  const t = useT()
  return (
    <div className={record.lock} role="status">
      <p>{t('deals.gates_unmet_intro')}</p>
      <ul>
        {gates.map((g) => (
          <li key={g.process_type}>
            {t('deals.gate_unmet_item', { type: g.process_type, reason: g.reason })}
            {g.process_id ? (
              <>
                {' · '}
                <Link to={`/processes/${g.process_id}`}>{t('deals.gate_open_process')}</Link>
              </>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  )
}

function Details({ deal, pipeline }: { deal: Deal; pipeline: Pipeline }) {
  const t = useT()
  const api = useApi()
  const { can } = useSession()
  const { nameOf } = useUsers()
  const queryClient = useQueryClient()
  const [editing, setEditing] = useState(false)
  const [pending, setPending] = useState<DealUpdate | null>(null)
  const save = useDealChange<DealUpdate>(
    deal,
    (body, opts) => api.patch<Deal>(`/v1/deals/${deal.id}`, body, { ifMatch: opts.ifMatch }),
    () => {
      setEditing(false)
      setPending(null)
    },
  )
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
            compare={{
              queryKey: ['deal', deal.id, 'conflict', deal.version],
              load: () => api.get<Deal>(`/v1/deals/${deal.id}`) as Promise<Record<string, unknown>>,
              base: deal as unknown as Record<string, unknown>,
              mine: pending ?? {},
              format: (f, v) => (f === 'owner_id' && typeof v === 'string' ? nameOf(v) : null),
            }}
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
      <DealDetails deal={deal} pipeline={pipeline} />
      {can('crm:deals:write') ? (
        <Button className={ui.button} onPress={() => setEditing(true)} data-shortcut="edit">
          {t('common.edit')}
        </Button>
      ) : null}
    </>
  )
}

// Podrobnosti obchodu v sekcích rozložení přihlášeného, vlastní pole mimo rozložení v sekci Další údaje (ADR-202).
function DealDetails({ deal, pipeline }: { deal: Deal; pipeline: Pipeline }) {
  const t = useT()
  const i18n = useI18n()
  const { nameOf } = useUsers()
  const reasons = useReasonCodes('deal_loss', !!deal.loss_reason_code)
  const stage = pipeline.stages.find((s) => s.id === deal.stage_id)
  const money = (m: Deal['amount'] | null | undefined) => (m ? i18n.money(m.amount, m.currency) : '—')
  const reason = reasons.codes.find((c) => c.code === deal.loss_reason_code)
  return (
    <LayoutDetail
      entity="deal"
      values={deal.custom}
      recordId={deal.access === 'resolver' ? undefined : deal.id}
      items={{
        name: { label: t('deals.field_name'), value: deal.name },
        account_id: { label: t('deals.field_account'), value: deal.account_name ?? '—' },
        pipeline_id: { label: t('deals.field_pipeline'), value: localized(pipeline.name, pipeline.name_translations, i18n.locale) },
        stage_id: { label: t('deals.field_stage'), value: stage ? localized(stage.name, stage.name_translations, i18n.locale) : '—' },
        amount: { label: t('deals.field_amount'), value: money(deal.amount) },
        list_amount: { label: t('deals.field_list_amount'), value: money(deal.list_amount) },
        discount_percent: { label: t('deals.field_discount'), value: deal.discount_percent === null || deal.discount_percent === undefined ? '—' : t('deals.percent', { value: deal.discount_percent / 100 }) },
        probability: { label: t('deals.field_probability'), value: t('deals.percent', { value: deal.probability ?? 0 }) },
        forecast_category: { label: t('deals.field_forecast'), value: t('deals.forecast', { category: deal.forecast_category ?? 'pipeline' }) },
        expected_close_date: { label: t('deals.field_expected_close'), value: deal.expected_close_date ? i18n.date(deal.expected_close_date) : '—' },
        owner_id: { label: t('common.owner'), value: nameOf(deal.owner_id) },
        ...(deal.status !== 'open'
          ? {
              closed_at: { label: t('deals.field_closed_at'), value: deal.closed_at ? i18n.date(deal.closed_at) : '—' },
              actual_amount: { label: t('deals.field_actual_amount'), value: money(deal.actual_amount) },
            }
          : {}),
        ...(deal.status === 'lost'
          ? {
              loss_reason_code: { label: t('deals.field_loss_reason'), value: reason ? localized(reason.label, reason.label_translations, i18n.locale) : (deal.loss_reason_code ?? '—') },
              loss_note: { label: t('deals.field_loss_note'), value: deal.loss_note ?? '—' },
            }
          : {}),
      }}
    />
  )
}

// Historie přechodů a změn obchodu (ADR-32, ADR-40).
function History({ deal, pipeline }: { deal: Deal; pipeline: Pipeline }) {
  const t = useT()
  const i18n = useI18n()
  const { nameOf, users } = useUsers()
  const { stageOf, pipelines } = usePipelines()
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
        <TableBody items={history.items} dependencies={[users, pipelines]}>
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
