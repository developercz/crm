import { useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { Button, Cell, Column, Label, ListBox, ListBoxItem, Popover, Row, Select, SelectValue, Table, TableBody, TableHeader } from 'react-aria-components'
import type { Query } from '../../api/client'
import type { Deal } from '../../api/types'
import { usePaged, usePipelines, useUsers } from '../../api/hooks'
import { localized, useI18n, useT } from '../../i18n/I18n'
import { EmptyState } from '../../components/EmptyState'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { useSession } from '../../app/Session'
import { useBulkActions } from '../../components/BulkActions'
import { ViewPicker, type Filters } from '../views/ViewPicker'
import { SelectAllColumn, SelectCell } from '../../components/BulkSelect'
import { CreateDealDialog } from './CreateDealDialog'
import { DealsBoard } from './DealsBoard'
import { useCreateRequest } from '../../app/useCreateRequest'
import { SortColumn, useListSort } from '../../components/ListSort'
import ui from '../../components/ui.module.css'
import board from './Board.module.css'

const STATUSES = ['open', 'won', 'lost', 'all'] as const
type StatusFilter = (typeof STATUSES)[number]
const ALL_PIPELINES = 'all'
const ALL_OWNERS = 'all'

// Pohled Obchody (UX 5). Seznam nebo tabule, filtr stavu a pipeline jsou v URL, aby šel pohled sdílet odkazem.
// Výchozí jsou otevřené obchody v seznamu. Tabule ukazuje otevřené obchody jedné pipeline.
export function DealsView() {
  const t = useT()
  const i18n = useI18n()
  const { pipelines } = usePipelines()
  const { can, user } = useSession()
  const { nameOf } = useUsers()
  const [creating, setCreating] = useState(false)
  useCreateRequest(() => setCreating(true))
  const [params, setParams] = useSearchParams()
  const view = params.get('view') === 'board' ? 'board' : 'list'
  const status = (STATUSES as readonly string[]).includes(params.get('status') ?? '') ? (params.get('status') as StatusFilter) : 'open'
  const selectedPipeline = params.get('pipeline_id') ?? ALL_PIPELINES
  const boardPipeline = pipelines.find((p) => p.id === selectedPipeline) ?? pipelines[0]
  const pipelineId = view === 'board' ? (boardPipeline?.id ?? ALL_PIPELINES) : selectedPipeline
  const ownerId = params.get('owner_id') ?? ALL_OWNERS
  // Filtry seznamu ve tvaru parametrů API. Z nich se pozná vybraný pohled a uloží nový (ADR-121).
  const filters: Filters = {
    ...(status === 'all' ? {} : { status }),
    ...(selectedPipeline === ALL_PIPELINES ? {} : { pipeline_id: selectedPipeline }),
    ...(ownerId === ALL_OWNERS ? {} : { owner_id: ownerId }),
    ...(params.get('sort') ? { sort: params.get('sort')! } : {}),
  }
  const applyFilters = (f: Filters) => {
    const next = new URLSearchParams()
    if (f.status !== 'open') next.set('status', String(f.status ?? 'all'))
    if (f.pipeline_id) next.set('pipeline_id', String(f.pipeline_id))
    if (f.owner_id) next.set('owner_id', String(f.owner_id))
    if (f.sort) next.set('sort', String(f.sort))
    setParams(next)
  }
  const setFilter = (key: string, value: string, fallback: string) => {
    const next = new URLSearchParams(params)
    if (value === fallback) next.delete(key)
    else next.set(key, value)
    setParams(next)
  }
  const viewHref = (v: 'list' | 'board') => {
    const next = new URLSearchParams(params)
    if (v === 'list') next.delete('view')
    else next.set('view', 'board')
    const qs = next.toString()
    return qs ? `?${qs}` : '?'
  }

  return (
    <section aria-labelledby="deals-title">
      <div className={ui.toolbar}>
        <h1 id="deals-title">{t('nav.deals')}</h1>
        <div className={ui.rowActions}>
          <nav className={board.viewSwitch} aria-label={t('deals.view_switch')}>
            <Link to={viewHref('list')} aria-current={view === 'list' ? 'page' : undefined}>
              {t('deals.view_list')}
            </Link>
            <Link to={viewHref('board')} aria-current={view === 'board' ? 'page' : undefined}>
              {t('deals.view_board')}
            </Link>
          </nav>
          {can('crm:deals:write') ? (
            <Button className={`${ui.button} ${ui.primary}`} onPress={() => setCreating(true)} data-shortcut="new">
              {t('deals.create')}
            </Button>
          ) : null}
        </div>
      </div>
      {view === 'list' ? (
        <ViewPicker
          entity="deal"
          filters={filters}
          builtins={[
            { id: 'open', label: t('views.deals_open'), filters: { status: 'open' } },
            { id: 'mine_open', label: t('views.deals_mine_open'), filters: { status: 'open', owner_id: user.id } },
            { id: 'won', label: t('views.deals_won'), filters: { status: 'won' } },
            { id: 'all', label: t('views.deals_all'), filters: {} },
          ]}
          onApply={applyFilters}
        />
      ) : null}
      <div className={ui.toolbar}>
        {view === 'list' ? (
          <Select className={ui.field} selectedKey={status} onSelectionChange={(k) => setFilter('status', String(k), 'open')}>
            <Label>{t('common.status')}</Label>
            <Button>
              <SelectValue />
            </Button>
            <Popover className={ui.popover}>
              <ListBox className={ui.listBox}>
                {STATUSES.map((s) => (
                  <ListBoxItem key={s} id={s} className={ui.option}>
                    {t('deals.filter_status', { status: s })}
                  </ListBoxItem>
                ))}
              </ListBox>
            </Popover>
          </Select>
        ) : null}
        <Select className={ui.field} selectedKey={pipelineId} onSelectionChange={(k) => setFilter('pipeline_id', String(k), ALL_PIPELINES)}>
          <Label>{t('deals.field_pipeline')}</Label>
          <Button>
            <SelectValue />
          </Button>
          <Popover className={ui.popover}>
            <ListBox className={ui.listBox}>
              {view === 'list' ? (
                <ListBoxItem id={ALL_PIPELINES} className={ui.option}>
                  {t('deals.all_pipelines')}
                </ListBoxItem>
              ) : null}
              {pipelines.map((p) => (
                <ListBoxItem key={p.id} id={p.id} className={ui.option}>
                  {localized(p.name, p.name_translations, i18n.locale)}
                </ListBoxItem>
              ))}
            </ListBox>
          </Popover>
        </Select>
        {view === 'list' ? (
          <Select className={ui.field} selectedKey={ownerId} onSelectionChange={(k) => setFilter('owner_id', String(k), ALL_OWNERS)}>
            <Label>{t('common.owner')}</Label>
            <Button>
              <SelectValue />
            </Button>
            <Popover className={ui.popover}>
              <ListBox className={ui.listBox}>
                <ListBoxItem id={ALL_OWNERS} className={ui.option}>
                  {t('deals.owner_anyone')}
                </ListBoxItem>
                <ListBoxItem id={user.id} className={ui.option}>
                  {t('deals.owner_me')}
                </ListBoxItem>
                {ownerId !== ALL_OWNERS && ownerId !== user.id ? (
                  <ListBoxItem id={ownerId} className={ui.option}>
                    {nameOf(ownerId)}
                  </ListBoxItem>
                ) : null}
              </ListBox>
            </Popover>
          </Select>
        ) : null}
      </div>
      {view === 'board' ? (
        boardPipeline ? (
          <DealsBoard key={boardPipeline.id} pipeline={boardPipeline} />
        ) : (
          <Skeleton lines={5} label={t('common.loading')} />
        )
      ) : (
        <DealsTable
          query={{ status: status === 'all' ? undefined : status, pipeline_id: pipelineId === ALL_PIPELINES ? undefined : pipelineId, owner_id: ownerId === ALL_OWNERS ? undefined : ownerId }}
        />
      )}
      <CreateDealDialog isOpen={creating} onOpenChange={setCreating} />
    </section>
  )
}

function DealsTable({ query }: { query: Query }) {
  const t = useT()
  const i18n = useI18n()
  const { nameOf, users } = useUsers()
  const { stageOf, pipelines } = usePipelines()
  const sorting = useListSort()
  const list = usePaged<Deal>(['deals'], '/v1/deals', { ...query, sort: sorting.sort })
  const { can } = useSession()
  const bulk = useBulkActions({
    items: list.items,
    path: '/v1/deals',
    invalidate: [['deals']],
    canWrite: can('crm:deals:write'),
    label: (d) => d.name,
    csv: {
      filename: 'obchody.csv',
      header: [
        t('deals.field_name'),
        t('deals.field_account'),
        t('deals.field_stage'),
        t('deals.field_amount'),
        t('deals.field_currency'),
        t('deals.field_expected_close'),
        t('common.owner'),
      ],
      row: (d) => {
        const stage = stageOf(d.stage_id)
        // Částka bez formátování, aby s ní tabulkový procesor počítal.
        return [
          d.name,
          d.account_name ?? '',
          stage ? localized(stage.name, stage.name_translations, i18n.locale) : '',
          d.amount.amount,
          d.amount.currency,
          d.expected_close_date ?? '',
          nameOf(d.owner_id),
        ]
      },
    },
  })
  return (
    <>
      <ProblemAlert error={list.error} />
      {list.isPending ? (
        <Skeleton lines={5} label={t('common.loading')} />
      ) : list.items.length === 0 && !list.error ? (
        <EmptyState text={t('deals.empty')} />
      ) : (
        <>
          {bulk.toolbar}
          <Table aria-labelledby="deals-title" className={ui.table} {...bulk.tableProps} {...sorting.tableProps}>
            <TableHeader>
              <SelectAllColumn />
              <SortColumn id="name" isRowHeader>
                {t('deals.field_name')}
              </SortColumn>
              <Column>{t('deals.field_account')}</Column>
              <Column>{t('deals.field_stage')}</Column>
              <SortColumn id="amount">{t('deals.field_amount')}</SortColumn>
              <SortColumn id="expected_close_date">{t('deals.field_expected_close')}</SortColumn>
              <Column>{t('common.owner')}</Column>
            </TableHeader>
            <TableBody items={list.items} dependencies={[users, pipelines]}>
              {(d) => {
                const stage = stageOf(d.stage_id)
                return (
                  <Row id={d.id} href={`/deals/${d.id}`}>
                    <SelectCell />
                    <Cell>
                      {d.on_hold ? (
                        <span title={t('deals.on_hold')}>
                          <span aria-hidden="true">⏸ </span>
                          <span className="visually-hidden">{t('deals.on_hold')}: </span>
                        </span>
                      ) : null}
                      {d.name}
                    </Cell>
                    <Cell>{d.account_name ?? ''}</Cell>
                    <Cell>{stage ? localized(stage.name, stage.name_translations, i18n.locale) : ''}</Cell>
                    <Cell>{i18n.money(d.amount.amount, d.amount.currency)}</Cell>
                    <Cell>{d.expected_close_date ? i18n.date(d.expected_close_date) : ''}</Cell>
                    <Cell>{nameOf(d.owner_id)}</Cell>
                  </Row>
                )
              }}
            </TableBody>
          </Table>
        </>
      )}
      {list.hasNextPage ? (
        <Button className={ui.button} onPress={() => void list.fetchNextPage()} isDisabled={list.isFetchingNextPage}>
          {t('common.load_more')}
        </Button>
      ) : null}
    </>
  )
}
