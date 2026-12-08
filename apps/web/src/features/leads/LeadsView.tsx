import { useState } from 'react'
import { useSearchParams } from 'react-router'
import { Button, Cell, Column, Label, ListBox, ListBoxItem, Popover, Row, Select, SelectValue, Table, TableBody, TableHeader } from 'react-aria-components'
import type { Lead } from '../../api/types'
import { usePaged, useUsers } from '../../api/hooks'
import { useBulkActions } from '../../components/BulkActions'
import { ViewPicker, type Filters } from '../views/ViewPicker'
import { SelectAllColumn, SelectCell } from '../../components/BulkSelect'
import { useI18n, useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { EmptyState } from '../../components/EmptyState'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { contactName } from '../contacts/names'
import { CreateLeadDialog } from './CreateLeadDialog'
import { responseOverdue } from './status'
import { useCreateRequest } from '../../app/useCreateRequest'
import { SortColumn, useListSort } from '../../components/ListSort'
import ui from '../../components/ui.module.css'

const FILTERS = ['active', 'new', 'contacted', 'qualified', 'disqualified', 'converted', 'all'] as const
type Filter = (typeof FILTERS)[number]

// Pohled Leady (UX 5). Výchozí jsou otevřené leady, filtr je v URL (ADR-114).
export function LeadsView() {
  const t = useT()
  const i18n = useI18n()
  const { can } = useSession()
  const { nameOf, users } = useUsers()
  const [params, setParams] = useSearchParams()
  const [creating, setCreating] = useState(false)
  useCreateRequest(() => setCreating(true))
  const filter: Filter = (FILTERS as readonly string[]).includes(params.get('filter') ?? '') ? (params.get('filter') as Filter) : 'active'
  const sorting = useListSort()
  const query: Filters = { ...(filter === 'active' ? { active: true } : filter === 'all' ? {} : { status: filter }), ...(sorting.sort ? { sort: sorting.sort } : {}) }
  const withSort = (p: Record<string, string>, sort = sorting.sort) => (sort ? { ...p, sort } : p)
  // Pohled nastaví filtr zpět do URL. Stav má přednost před příznakem otevřených (ADR-114, ADR-121).
  const applyFilters = (f: Filters) => {
    const next: Filter = typeof f.status === 'string' && (FILTERS as readonly string[]).includes(f.status) ? (f.status as Filter) : f.active === true ? 'active' : 'all'
    setParams(withSort(next === 'active' ? {} : { filter: next }, typeof f.sort === 'string' ? f.sort : undefined))
  }
  const list = usePaged<Lead>(['leads'], '/v1/leads', query)
  const bulk = useBulkActions({
    items: list.items,
    path: '/v1/leads',
    invalidate: [['leads']],
    canWrite: can('crm:leads:write'),
    label: (l) => contactName(l, t),
    csv: {
      filename: 'leady.csv',
      header: [t('contacts.field_name'), t('leads.field_company'), t('common.status'), t('common.owner')],
      row: (l) => [contactName(l, t), l.company_name ?? '', t('leads.status', { status: l.status }), l.owner_id ? nameOf(l.owner_id) : ''],
    },
  })
  return (
    <section aria-labelledby="leads-title">
      <div className={ui.toolbar}>
        <h1 id="leads-title">{t('nav.leads')}</h1>
        {can('crm:leads:write') ? (
          <Button className={`${ui.button} ${ui.primary}`} onPress={() => setCreating(true)} data-shortcut="new">
            {t('leads.create')}
          </Button>
        ) : null}
      </div>
      <ViewPicker
        entity="lead"
        filters={query}
        builtins={[
          { id: 'open', label: t('views.leads_open'), filters: { active: true } },
          { id: 'all', label: t('views.leads_all'), filters: {} },
        ]}
        onApply={applyFilters}
      />
      <Select className={ui.field} selectedKey={filter} onSelectionChange={(k) => setParams(withSort(k === 'active' ? {} : { filter: String(k) }))}>
        <Label>{t('common.status')}</Label>
        <Button>
          <SelectValue />
        </Button>
        <Popover className={ui.popover}>
          <ListBox className={ui.listBox}>
            {FILTERS.map((f) => (
              <ListBoxItem key={f} id={f} className={ui.option}>
                {t('leads.filter', { filter: f })}
              </ListBoxItem>
            ))}
          </ListBox>
        </Popover>
      </Select>
      <ProblemAlert error={list.error} />
      {list.isPending ? (
        <Skeleton lines={5} label={t('common.loading')} />
      ) : list.items.length === 0 && !list.error ? (
        <EmptyState text={t('leads.empty')} />
      ) : (
        <>
          {bulk.toolbar}
          <Table aria-labelledby="leads-title" className={ui.table} {...bulk.tableProps} {...sorting.tableProps}>
            <TableHeader>
              <SelectAllColumn />
              <SortColumn id="last_name" isRowHeader>
                {t('contacts.field_name')}
              </SortColumn>
              <SortColumn id="company_name">{t('leads.field_company')}</SortColumn>
              <Column>{t('common.status')}</Column>
              <SortColumn id="first_response_due_at">{t('leads.field_first_response')}</SortColumn>
              <Column>{t('common.owner')}</Column>
            </TableHeader>
            <TableBody items={list.items} dependencies={[users]}>
              {(l) => (
                <Row id={l.id} href={`/leads/${l.id}`}>
                  <SelectCell />
                  <Cell>{contactName(l, t)}</Cell>
                  <Cell>{l.company_name ?? ''}</Cell>
                  <Cell>{t('leads.status', { status: l.status })}</Cell>
                  <Cell>
                    {l.status === 'new' && l.first_response_due_at ? (
                      <>
                        {responseOverdue(l) ? <span aria-hidden="true">⚠ </span> : null}
                        {i18n.dateTime(l.first_response_due_at)}
                        {responseOverdue(l) ? <span className="visually-hidden">, {t('leads.response_overdue')}</span> : null}
                      </>
                    ) : (
                      ''
                    )}
                  </Cell>
                  <Cell>{l.owner_id ? nameOf(l.owner_id) : t('leads.unassigned')}</Cell>
                </Row>
              )}
            </TableBody>
          </Table>
        </>
      )}
      {list.hasNextPage ? (
        <Button className={ui.button} onPress={() => void list.fetchNextPage()} isDisabled={list.isFetchingNextPage}>
          {t('common.load_more')}
        </Button>
      ) : null}
      <CreateLeadDialog isOpen={creating} onOpenChange={setCreating} />
    </section>
  )
}
