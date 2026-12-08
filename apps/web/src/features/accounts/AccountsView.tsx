import { useState } from 'react'
import { useSearchParams } from 'react-router'
import { Button, Cell, Column, Label, Row, SearchField, Input, Table, TableBody, TableHeader } from 'react-aria-components'
import type { Account } from '../../api/types'
import { usePaged, useUsers } from '../../api/hooks'
import { useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { EmptyState } from '../../components/EmptyState'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { CreateAccountDialog } from './CreateAccountDialog'
import { useBulkActions } from '../../components/BulkActions'
import { SelectAllColumn, SelectCell } from '../../components/BulkSelect'
import { useCreateRequest } from '../../app/useCreateRequest'
import { useListSort } from '../../components/ListSort'
import { ColumnChooser, ListTable, useListColumns, type ListColumn } from '../../components/ListColumns'
import ui from '../../components/ui.module.css'

// Pohled Firmy (UX 5). Hledání podle názvu a IČO je v URL, aby šlo pohled sdílet odkazem.
export function AccountsView() {
  const t = useT()
  const { can } = useSession()
  const { nameOf, users } = useUsers()
  const [params, setParams] = useSearchParams()
  const q = params.get('q') ?? ''
  const [creating, setCreating] = useState(false)
  useCreateRequest(() => setCreating(true))
  const sorting = useListSort()
  // Hledání zachová zvolené řazení (ADR-125).
  const search = (value: string) => setParams({ ...(value ? { q: value } : {}), ...(sorting.sort ? { sort: sorting.sort } : {}) })
  const list = usePaged<Account>(['accounts'], '/v1/accounts', { q, sort: sorting.sort })
  const columns = useListColumns<Account>(
    'accounts',
    [
      { id: 'name', label: t('accounts.field_name'), cell: (a) => a.name, sortable: true, required: true },
      { id: 'ico', label: t('accounts.field_ico'), cell: (a) => a.ico ?? '' },
      { id: 'dic', label: t('accounts.field_dic'), cell: (a) => a.dic ?? '' },
      { id: 'owner_id', label: t('common.owner'), cell: (a) => nameOf(a.owner_id) },
      { id: 'status', label: t('common.status'), cell: (a) => t(`accounts.status_${a.status}`) },
    ] satisfies ListColumn<Account>[],
    ['name', 'ico', 'owner_id', 'status'],
  )
  const bulk = useBulkActions({
    items: list.items,
    path: '/v1/accounts',
    invalidate: [['accounts']],
    canWrite: can('crm:accounts:write'),
    label: (r) => r.name,
    csv: {
      filename: 'firmy.csv',
      header: [t('accounts.field_name'), t('accounts.field_ico'), t('common.owner'), t('common.status')],
      row: (r) => [r.name, r.ico ?? '', nameOf(r.owner_id), t(`accounts.status_${r.status}`)],
    },
  })
  const canCreate = can('crm:accounts:write')
  const createButton = canCreate ? (
    <Button className={`${ui.button} ${ui.primary}`} onPress={() => setCreating(true)} data-shortcut="new">
      {t('accounts.create')}
    </Button>
  ) : null

  return (
    <section aria-labelledby="accounts-title">
      <div className={ui.toolbar}>
        <h1 id="accounts-title">{t('nav.accounts')}</h1>
        {createButton}
      </div>
      <div className={ui.toolbar}>
        <SearchField className={ui.field} defaultValue={q} onSubmit={search} onClear={() => search('')}>
          <Label>{t('accounts.search')}</Label>
          <Input data-shortcut="search" />
        </SearchField>
        <ColumnChooser columns={columns} />
      </div>
      <ProblemAlert error={list.error} />
      {list.isPending ? (
        <Skeleton lines={5} label={t('common.loading')} />
      ) : list.items.length === 0 && !list.error ? (
        <EmptyState text={q ? t('accounts.empty_search') : t('accounts.empty')} action={q ? null : createButton} />
      ) : (
        <>
          {bulk.toolbar}
          <ListTable
            labelledBy="accounts-title"
            items={list.items}
            columns={columns}
            href={(a) => `/accounts/${a.id}`}
            tableProps={{ ...bulk.tableProps, ...sorting.tableProps }}
            dependencies={[users]}
          />
        </>
      )}
      {list.hasNextPage ? (
        <Button className={ui.button} onPress={() => void list.fetchNextPage()} isDisabled={list.isFetchingNextPage}>
          {t('common.load_more')}
        </Button>
      ) : null}
      <CreateAccountDialog isOpen={creating} onOpenChange={setCreating} />
    </section>
  )
}
