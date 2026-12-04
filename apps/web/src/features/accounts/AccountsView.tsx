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
import { BulkBar, BulkOwnerDialog } from '../../components/BulkActions'
import { SelectAllColumn, SelectCell, useBulkSelection } from '../../components/BulkSelect'
import { downloadCsv, toCsv } from '../../components/csv'
import ui from '../../components/ui.module.css'

// Pohled Firmy (UX 5). Hledání podle názvu a IČO je v URL, aby šlo pohled sdílet odkazem.
export function AccountsView() {
  const t = useT()
  const { can } = useSession()
  const { nameOf, users } = useUsers()
  const [params, setParams] = useSearchParams()
  const q = params.get('q') ?? ''
  const [creating, setCreating] = useState(false)
  const list = usePaged<Account>(['accounts'], '/v1/accounts', { q })
  const bulk = useBulkSelection(list.items)
  const [bulkOwner, setBulkOwner] = useState(false)
  const exportCsv = () =>
    downloadCsv(
      'firmy.csv',
      toCsv(
        [t('accounts.field_name'), t('accounts.field_ico'), t('common.owner'), t('common.status')],
        bulk.chosen.map((r) => [r.name, r.ico ?? '', nameOf(r.owner_id), t(`accounts.status_${r.status}`)]),
      ),
    )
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
      <SearchField
        className={ui.field}
        defaultValue={q}
        onSubmit={(value) => setParams(value ? { q: value } : {})}
        onClear={() => setParams({})}
      >
        <Label>{t('accounts.search')}</Label>
        <Input data-shortcut="search" />
      </SearchField>
      <ProblemAlert error={list.error} />
      {list.isPending ? (
        <Skeleton lines={5} label={t('common.loading')} />
      ) : list.items.length === 0 && !list.error ? (
        <EmptyState text={q ? t('accounts.empty_search') : t('accounts.empty')} action={q ? null : createButton} />
      ) : (
        <>
          <BulkBar
            count={bulk.chosen.length}
            canWrite={can('crm:accounts:write')}
            onOwner={() => setBulkOwner(true)}
            onExport={exportCsv}
            onClear={bulk.clear}
          />
          {bulkOwner ? (
            <BulkOwnerDialog
              items={bulk.chosen.map((r) => ({
                id: r.id,
                version: r.version ?? 1,
                label: r.name,
              }))}
              path="/v1/accounts"
              invalidate={[['accounts']]}
              onClose={(done) => {
                setBulkOwner(false)
                if (done) bulk.clear()
              }}
            />
          ) : null}
          <Table
            aria-labelledby="accounts-title"
            className={ui.table}
            selectionMode="multiple"
            selectedKeys={bulk.selected}
            onSelectionChange={bulk.setSelected}
          >
            <TableHeader>
              <SelectAllColumn />
              <Column isRowHeader>{t('accounts.field_name')}</Column>
              <Column>{t('accounts.field_ico')}</Column>
              <Column>{t('common.owner')}</Column>
              <Column>{t('common.status')}</Column>
            </TableHeader>
            <TableBody items={list.items} dependencies={[users]}>
              {(a) => (
                <Row id={a.id} href={`/accounts/${a.id}`}>
                  <SelectCell />
                  <Cell>{a.name}</Cell>
                  <Cell>{a.ico ?? ''}</Cell>
                  <Cell>{nameOf(a.owner_id)}</Cell>
                  <Cell>{t(`accounts.status_${a.status}`)}</Cell>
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
      <CreateAccountDialog isOpen={creating} onOpenChange={setCreating} />
    </section>
  )
}
