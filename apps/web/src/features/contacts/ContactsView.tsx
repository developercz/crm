import { useState } from 'react'
import { useSearchParams } from 'react-router'
import { Button, Cell, Column, Input, Label, Row, SearchField, Table, TableBody, TableHeader } from 'react-aria-components'
import type { Contact } from '../../api/types'
import { usePaged, useUsers } from '../../api/hooks'
import { useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { EmptyState } from '../../components/EmptyState'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { CreateContactDialog } from './CreateContactDialog'
import { useBulkActions } from '../../components/BulkActions'
import { SelectAllColumn, SelectCell } from '../../components/BulkSelect'
import { contactName } from './names'
import { useCreateRequest } from '../../app/useCreateRequest'
import { useListSort } from '../../components/ListSort'
import { ColumnChooser, ListTable, useListColumns, type ListColumn } from '../../components/ListColumns'
import ui from '../../components/ui.module.css'

// Pohled Kontakty (UX 5). Hledání podle příjmení, e-mailu a telefonu je v URL.
export function ContactsView() {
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
  const list = usePaged<Contact>(['contacts'], '/v1/contacts', { q, sort: sorting.sort })
  const columns = useListColumns<Contact>(
    'contacts',
    [
      { id: 'last_name', label: t('contacts.field_name'), cell: (c) => contactName(c, t), sortable: true, required: true },
      { id: 'account_name', label: t('deals.field_account'), cell: (c) => c.account_name ?? '' },
      { id: 'email', label: t('contacts.field_email'), cell: (c) => c.email ?? '' },
      { id: 'phone', label: t('contacts.field_phone'), cell: (c) => c.phone ?? '' },
      { id: 'owner_id', label: t('common.owner'), cell: (c) => nameOf(c.owner_id) },
      { id: 'master_source', label: t('contacts.field_source'), cell: (c) => t('contacts.source', { source: c.master_source ?? '' }) },
    ] satisfies ListColumn<Contact>[],
    ['last_name', 'account_name', 'email', 'phone', 'owner_id'],
  )
  const bulk = useBulkActions({
    items: list.items,
    path: '/v1/contacts',
    invalidate: [['contacts']],
    canWrite: can('crm:contacts:write'),
    label: (c) => contactName(c, t),
    csv: {
      filename: 'kontakty.csv',
      header: [t('contacts.field_name'), t('deals.field_account'), t('contacts.field_email'), t('contacts.field_phone'), t('common.owner')],
      row: (c) => [contactName(c, t), c.account_name ?? '', c.email ?? '', c.phone ?? '', nameOf(c.owner_id)],
    },
  })
  const createButton = can('crm:contacts:write') ? (
    <Button className={`${ui.button} ${ui.primary}`} onPress={() => setCreating(true)} data-shortcut="new">
      {t('contacts.create')}
    </Button>
  ) : null
  return (
    <section aria-labelledby="contacts-title">
      <div className={ui.toolbar}>
        <h1 id="contacts-title">{t('nav.contacts')}</h1>
        {createButton}
      </div>
      <div className={ui.toolbar}>
        <SearchField className={ui.field} defaultValue={q} onSubmit={search} onClear={() => search('')}>
          <Label>{t('contacts.search')}</Label>
          <Input data-shortcut="search" />
        </SearchField>
        <ColumnChooser columns={columns} />
      </div>
      <ProblemAlert error={list.error} />
      {list.isPending ? (
        <Skeleton lines={5} label={t('common.loading')} />
      ) : list.items.length === 0 && !list.error ? (
        <EmptyState text={q ? t('contacts.empty_search') : t('contacts.empty')} action={q ? null : createButton} />
      ) : (
        <>
          {bulk.toolbar}
          <ListTable
            labelledBy="contacts-title"
            items={list.items}
            columns={columns}
            href={(c) => `/contacts/${c.id}`}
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
      <CreateContactDialog isOpen={creating} onOpenChange={setCreating} />
    </section>
  )
}
