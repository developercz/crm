import { useState } from 'react'
import { useSearchParams } from 'react-router'
import { Button, Cell, Column, Label, ListBox, ListBoxItem, Popover, Row, Select, SelectValue, Table, TableBody, TableHeader } from 'react-aria-components'
import type { Deal } from '../../api/types'
import { usePaged, usePipelines, useUsers } from '../../api/hooks'
import { localized, useI18n, useT } from '../../i18n/I18n'
import { EmptyState } from '../../components/EmptyState'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { useSession } from '../../app/Session'
import { CreateDealDialog } from './CreateDealDialog'
import ui from '../../components/ui.module.css'

const STATUSES = ['open', 'won', 'lost', 'all'] as const
type StatusFilter = (typeof STATUSES)[number]
const ALL_PIPELINES = 'all'

// Pohled Obchody (UX 5). Filtr stavu a pipeline je v URL, aby šel pohled sdílet odkazem. Výchozí jsou otevřené obchody.
export function DealsView() {
  const t = useT()
  const i18n = useI18n()
  const { nameOf } = useUsers()
  const { pipelines, stageOf } = usePipelines()
  const { can } = useSession()
  const [creating, setCreating] = useState(false)
  const [params, setParams] = useSearchParams()
  const status = (STATUSES as readonly string[]).includes(params.get('status') ?? '') ? (params.get('status') as StatusFilter) : 'open'
  const pipelineId = params.get('pipeline_id') ?? ALL_PIPELINES
  const list = usePaged<Deal>(['deals'], '/v1/deals', {
    status: status === 'all' ? undefined : status,
    pipeline_id: pipelineId === ALL_PIPELINES ? undefined : pipelineId,
  })
  const setFilter = (key: string, value: string, fallback: string) => {
    const next = new URLSearchParams(params)
    if (value === fallback) next.delete(key)
    else next.set(key, value)
    setParams(next)
  }

  return (
    <section aria-labelledby="deals-title">
      <div className={ui.toolbar}>
        <h1 id="deals-title">{t('nav.deals')}</h1>
        {can('crm:deals:write') ? (
          <Button className={`${ui.button} ${ui.primary}`} onPress={() => setCreating(true)}>
            {t('deals.create')}
          </Button>
        ) : null}
      </div>
      <div className={ui.toolbar}>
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
        <Select className={ui.field} selectedKey={pipelineId} onSelectionChange={(k) => setFilter('pipeline_id', String(k), ALL_PIPELINES)}>
          <Label>{t('deals.field_pipeline')}</Label>
          <Button>
            <SelectValue />
          </Button>
          <Popover className={ui.popover}>
            <ListBox className={ui.listBox}>
              <ListBoxItem id={ALL_PIPELINES} className={ui.option}>
                {t('deals.all_pipelines')}
              </ListBoxItem>
              {pipelines.map((p) => (
                <ListBoxItem key={p.id} id={p.id} className={ui.option}>
                  {localized(p.name, p.name_translations, i18n.locale)}
                </ListBoxItem>
              ))}
            </ListBox>
          </Popover>
        </Select>
      </div>
      <ProblemAlert error={list.error} />
      {list.isPending ? (
        <Skeleton lines={5} label={t('common.loading')} />
      ) : list.items.length === 0 && !list.error ? (
        <EmptyState text={t('deals.empty')} />
      ) : (
        <Table aria-labelledby="deals-title" className={ui.table}>
          <TableHeader>
            <Column isRowHeader>{t('deals.field_name')}</Column>
            <Column>{t('deals.field_account')}</Column>
            <Column>{t('deals.field_stage')}</Column>
            <Column>{t('deals.field_amount')}</Column>
            <Column>{t('deals.field_expected_close')}</Column>
            <Column>{t('common.owner')}</Column>
          </TableHeader>
          <TableBody items={list.items}>
            {(d) => {
              const stage = stageOf(d.stage_id)
              return (
                <Row id={d.id} href={`/deals/${d.id}`}>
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
      )}
      {list.hasNextPage ? (
        <Button className={ui.button} onPress={() => void list.fetchNextPage()} isDisabled={list.isFetchingNextPage}>
          {t('common.load_more')}
        </Button>
      ) : null}
      <CreateDealDialog isOpen={creating} onOpenChange={setCreating} />
    </section>
  )
}
