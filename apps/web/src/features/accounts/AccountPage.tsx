import { useState } from 'react'
import { Link, useParams } from 'react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Cell, Column, Row, Tab, TabList, TabPanel, Table, TableBody, TableHeader, Tabs } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { Account, AccountUpdate, Contact, Lead } from '../../api/types'
import { usePaged, useUsers } from '../../api/hooks'
import { useI18n, useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { NotFound } from '../../components/NotFound'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { EmptyState } from '../../components/EmptyState'
import { AccountForm } from './AccountForm'
import { CreateDealDialog } from '../deals/CreateDealDialog'
import { RelatedDeals } from '../deals/RelatedDeals'
import { RecordLinks } from '../links/RecordLinks'
import { contactName } from '../contacts/names'
import { Attachments } from '../attachments/Attachments'
import { CreateContactDialog } from '../contacts/CreateContactDialog'
import { Timeline } from '../activities/Timeline'
import { TaskList } from '../tasks/TaskList'
import { useRecordVisit } from '../search/recent'
import { useRememberedTab } from '../../components/useRememberedTab'
import ui from '../../components/ui.module.css'
import { CustomFieldsSection } from '../customFields/CustomFieldsSection'
import styles from '../../components/record.module.css'

// Stránka firmy: souhrn, karty Podrobnosti a Související (UX 6, 6.1).
export function AccountPage() {
  const { id } = useParams<{ id: string }>()
  const t = useT()
  const api = useApi()
  const account = useQuery({ queryKey: ['account', id], queryFn: () => api.get<Account>(`/v1/accounts/${id}`) })
  if (account.isPending) return <Skeleton lines={6} label={t('common.loading')} />
  if (account.error instanceof ApiError && account.error.status === 404) return <NotFound />
  if (account.error) return <ProblemAlert error={account.error} />
  return <AccountDetail account={account.data} />
}

function AccountDetail({ account }: { account: Account }) {
  const t = useT()
  const { nameOf } = useUsers()
  const { can } = useSession()
  const tab = useRememberedTab('account', ['details', 'related'])
  useRecordVisit('account', account.id, account.name)
  return (
    <article aria-labelledby="account-title">
      <header className={styles.summary}>
        <p className={styles.kind}>{t('accounts.kind')}</p>
        <h1 id="account-title">{account.name}</h1>
        <p className={styles.facts}>
          {account.ico ? <span>{t('accounts.ico_value', { ico: account.ico })}</span> : null}
          <span>{account.erp_id ? t('accounts.erp_linked') : t('accounts.erp_not_linked')}</span>
          <span>{t('accounts.owner_value', { name: nameOf(account.owner_id) })}</span>
          {account.status === 'archived' ? <span className={ui.badge}>{t('accounts.status_archived')}</span> : null}
        </p>
      </header>
      <div className={styles.layout}>
        <Tabs className={styles.tabs} selectedKey={tab.selectedKey} onSelectionChange={tab.onSelectionChange}>
          <TabList aria-label={t('record.tabs')} className={styles.tabList}>
            <Tab id="details" className={styles.tab}>
              {t('record.tab_details')}
            </Tab>
            <Tab id="related" className={styles.tab}>
              {t('record.tab_related')}
            </Tab>
          </TabList>
          <TabPanel id="details" className={styles.panel}>
            <Details account={account} />
          </TabPanel>
          <TabPanel id="related" className={styles.panel}>
            <Related accountId={account.id} />
          </TabPanel>
        </Tabs>
        <aside className={styles.aside} aria-label={t('record.aside')}>
          {can('crm:activities:read') || can('crm:tasks:read') ? (
            <>
              {can('crm:tasks:read') ? <TaskList query={{ account_id: account.id }} parent={{ account_id: account.id }} writable={account.status === 'active'} title={t('tasks.title')} /> : null}
              {can('crm:activities:read') ? <Timeline record={{ account_id: account.id }} writable={account.status === 'active'} /> : null}
            </>
          ) : null}
        </aside>
      </div>
    </article>
  )
}

function Details({ account }: { account: Account }) {
  const t = useT()
  const api = useApi()
  const { can } = useSession()
  const { nameOf } = useUsers()
  const queryClient = useQueryClient()
  const [editing, setEditing] = useState(false)
  const [conflict, setConflict] = useState<AccountUpdate | null>(null)
  const save = useMutation({
    mutationFn: ({ changes, version }: { changes: AccountUpdate; version: number }) => api.patch<Account>(`/v1/accounts/${account.id}`, changes, { ifMatch: version }),
    onSuccess: (updated) => {
      queryClient.setQueryData(['account', account.id], updated)
      void queryClient.invalidateQueries({ queryKey: ['accounts'] })
      setEditing(false)
      setConflict(null)
    },
    onError: (e, vars) => {
      // Záznam mezitím změnil jiný uživatel (UX 9). Rozepsané hodnoty zůstanou pro přepsání.
      if (e instanceof ApiError && e.status === 412) setConflict(vars.changes)
    },
  })
  const reload = async () => {
    setConflict(null)
    setEditing(false)
    save.reset()
    await queryClient.invalidateQueries({ queryKey: ['account', account.id] })
  }
  const overwrite = async () => {
    const latest = await api.get<Account>(`/v1/accounts/${account.id}`)
    queryClient.setQueryData(['account', account.id], latest)
    save.mutate({ changes: conflict!, version: latest.version })
  }
  const writable = can('crm:accounts:write') && account.status === 'active'

  if (editing) {
    return (
      <>
        {conflict ? (
          <div role="alert" className={ui.alert}>
            <strong>{t('error.conflict')}</strong>
            <div className={ui.actions}>
              <Button className={ui.button} onPress={() => void reload()}>
                {t('record.conflict_reload')}
              </Button>
              <Button className={`${ui.button} ${ui.primary}`} onPress={() => void overwrite()}>
                {t('record.conflict_overwrite')}
              </Button>
            </div>
          </div>
        ) : null}
        <AccountForm
          account={account}
          pending={save.isPending}
          error={save.error instanceof ApiError && save.error.status === 412 ? null : save.error}
          onCancel={() => {
            setEditing(false)
            save.reset()
          }}
          onSave={(changes) => (Object.keys(changes).length ? save.mutate({ changes, version: account.version }) : setEditing(false))}
        />
      </>
    )
  }
  return (
    <>
      <dl className={styles.fields}>
        <dt>{t('accounts.field_name')}</dt>
        <dd>{account.name}</dd>
        <dt>{t('accounts.field_ico')}</dt>
        <dd>{account.ico ?? '—'}</dd>
        <dt>{t('accounts.field_dic')}</dt>
        <dd>{account.dic ?? '—'}</dd>
        <dt>{t('common.owner')}</dt>
        <dd>{nameOf(account.owner_id)}</dd>
      </dl>
      <CustomFieldsSection entity="account" values={account.custom} />
      {writable ? (
        <Button className={ui.button} onPress={() => setEditing(true)} data-shortcut="edit">
          {t('common.edit')}
        </Button>
      ) : null}
    </>
  )
}

function Related({ accountId }: { accountId: string }) {
  const t = useT()
  const i18n = useI18n()
  const { can } = useSession()
  const contacts = usePaged<Contact>(['contacts', 'account'], '/v1/contacts', { account_id: accountId }, can('crm:contacts:read'))
  const [creatingDeal, setCreatingDeal] = useState(false)
  const [creatingContact, setCreatingContact] = useState(false)
  return (
    <div className={styles.related}>
      {can('crm:contacts:read') ? (
        <section aria-labelledby="related-contacts">
          <div className={ui.toolbar}>
            <h2 id="related-contacts">{t('nav.contacts')}</h2>
            {can('crm:contacts:write') ? (
              <Button className={ui.button} onPress={() => setCreatingContact(true)}>
                {t('contacts.create')}
              </Button>
            ) : null}
          </div>
          <CreateContactDialog isOpen={creatingContact} onOpenChange={setCreatingContact} accountId={accountId} />
          <ProblemAlert error={contacts.error} />
          {contacts.isPending ? (
            <Skeleton label={t('common.loading')} />
          ) : contacts.items.length === 0 ? (
            <EmptyState text={t('accounts.no_contacts')} />
          ) : (
            <Table aria-labelledby="related-contacts" className={ui.table}>
              <TableHeader>
                <Column isRowHeader>{t('contacts.field_name')}</Column>
                <Column>{t('contacts.field_email')}</Column>
                <Column>{t('contacts.field_phone')}</Column>
              </TableHeader>
              <TableBody items={contacts.items}>
                {(c) => (
                  <Row id={c.id} href={`/contacts/${c.id}`}>
                    <Cell>{contactName(c, t)}</Cell>
                    <Cell>{c.email ?? ''}</Cell>
                    <Cell>{c.phone ?? ''}</Cell>
                  </Row>
                )}
              </TableBody>
            </Table>
          )}
          {contacts.hasNextPage ? (
            <Button className={ui.button} onPress={() => void contacts.fetchNextPage()}>
              {t('common.load_more')}
            </Button>
          ) : null}
        </section>
      ) : null}
      {can('crm:deals:read') ? (
        <section aria-labelledby="related-deals">
          <div className={ui.toolbar}>
            <h2 id="related-deals">{t('nav.deals')}</h2>
            {can('crm:deals:write') ? (
              <Button className={ui.button} onPress={() => setCreatingDeal(true)}>
                {t('deals.create')}
              </Button>
            ) : null}
          </div>
          <CreateDealDialog isOpen={creatingDeal} onOpenChange={setCreatingDeal} accountId={accountId} />
          <RelatedDeals scope="account" query={{ account_id: accountId }} labelledBy="related-deals" emptyText={t('accounts.no_deals')} />
        </section>
      ) : null}
      {can('crm:leads:read') ? <ConvertedLeads accountId={accountId} /> : null}
      <RecordLinks entity="account" recordId={accountId} />
      {can('crm:attachments:read') ? <Attachments parentType="account" parentId={accountId} /> : null}
    </div>
  )
}

// Leady, ze kterých firma vznikla nebo ke kterým se při konverzi použila (UX 6.1, ADR-124).
function ConvertedLeads({ accountId }: { accountId: string }) {
  const t = useT()
  const leads = usePaged<Lead>(['leads', 'converted', accountId], '/v1/leads', { converted_account_id: accountId })
  return (
    <section aria-labelledby="related-leads">
      <h2 id="related-leads">{t('accounts.converted_leads')}</h2>
      <ProblemAlert error={leads.error} />
      {leads.isPending ? (
        <Skeleton label={t('common.loading')} />
      ) : !leads.items.length ? (
        <EmptyState text={t('accounts.no_converted_leads')} />
      ) : (
        <ul>
          {leads.items.map((l) => (
            <li key={l.id}>
              <Link to={`/leads/${l.id}`}>{contactName(l, t)}</Link>
              {l.company_name ? <span className={ui.hint}> · {l.company_name}</span> : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
