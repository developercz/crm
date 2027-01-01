import { useState } from 'react'
import { Link, useParams } from 'react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Tab, TabList, TabPanel, Tabs } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { Contact, ContactUpdate } from '../../api/types'
import { useUsers } from '../../api/hooks'
import { useRecordChange } from '../../api/useRecordChange'
import { useI18n, useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { NotFound } from '../../components/NotFound'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { ConflictAlert } from '../../components/ConflictAlert'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { ContactForm } from './ContactForm'
import { ErasureRequestDialog } from '../privacy/ErasureRequestDialog'
import { contactName } from './names'
import { Attachments } from '../attachments/Attachments'
import { Timeline } from '../activities/Timeline'
import { TaskList } from '../tasks/TaskList'
import { RelatedDeals } from '../deals/RelatedDeals'
import { RecordLinks } from '../links/RecordLinks'
import { useRecordVisit } from '../search/recent'
import { useRememberedTab } from '../../components/useRememberedTab'
import ui from '../../components/ui.module.css'
import { LayoutDetail } from '../layouts/LayoutDetail'
import { ConsentPanel } from '../marketing/ConsentPanel'
import record from '../../components/record.module.css'

// Stránka kontaktu (UX 6.2). Kontakt s běžící žádostí o výmaz je zamčený a nenabízí žádné akce (ADR-83, ADR-89).
export function ContactPage() {
  const { id } = useParams<{ id: string }>()
  const t = useT()
  const api = useApi()
  const contact = useQuery({ queryKey: ['contact', id], queryFn: () => api.get<Contact>(`/v1/contacts/${id}`) })
  if (contact.isPending) return <Skeleton lines={6} label={t('common.loading')} />
  if (contact.error instanceof ApiError && contact.error.status === 404) return <NotFound />
  if (contact.error) return <ProblemAlert error={contact.error} />
  return <ContactDetail contact={contact.data} />
}

// Název firmy kontaktu. Firma mimo rozsah dat vrací 404 a souhrn ji pak neukáže (ADR-28).

function ContactDetail({ contact }: { contact: Contact }) {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const { can } = useSession()
  const tab = useRememberedTab('contact', ['details', can('crm:attachments:read') && 'attachments'])
  useRecordVisit('contact', contact.id, contactName(contact, t))
  const { nameOf } = useUsers()
  const queryClient = useQueryClient()
  const accountName = contact.account_name ?? undefined
  const [editing, setEditing] = useState(false)
  const [archiving, setArchiving] = useState(false)
  const [erasing, setErasing] = useState(false)
  const [pending, setPending] = useState<ContactUpdate | null>(null)
  const related = [['contacts']]
  const save = useRecordChange<Contact, ContactUpdate>({
    key: ['contact', contact.id],
    version: contact.version,
    send: (body, o) => api.patch<Contact>(`/v1/contacts/${contact.id}`, body, { ifMatch: o.ifMatch }),
    related,
    onDone: () => {
      setEditing(false)
      setPending(null)
    },
  })
  const archive = useRecordChange<Contact, Record<string, never>>({
    key: ['contact', contact.id],
    version: contact.version,
    send: (body, o) => api.post<Contact>(`/v1/contacts/${contact.id}/archive`, body, o),
    related,
    onDone: () => setArchiving(false),
  })
  const overwrite = async () => {
    const latest = await api.get<Contact>(`/v1/contacts/${contact.id}`)
    queryClient.setQueryData(['contact', contact.id], latest)
    save.mutation.mutate({ body: pending!, version: latest.version })
  }
  const locked = contact.erasure_pending === true
  const writable = can('crm:contacts:write') && contact.status === 'active' && !locked && !contact.anonymized_at && !contact.merged_into_id

  return (
    <article aria-labelledby="contact-title">
      <header className={record.summary}>
        <p className={record.kind}>{t('contacts.kind')}</p>
        <h1 id="contact-title">{contactName(contact, t)}</h1>
        <p className={record.facts}>
          {contact.account_id && accountName ? <Link to={`/accounts/${contact.account_id}`}>{accountName}</Link> : null}
          {contact.email ? <a href={`mailto:${contact.email}`}>{contact.email}</a> : null}
          {contact.phone ? <a href={`tel:${contact.phone}`}>{contact.phone}</a> : null}
          <span>{t('accounts.owner_value', { name: nameOf(contact.owner_id) })}</span>
          {contact.status === 'archived' ? <span className={ui.badge}>{t('contacts.status_archived')}</span> : null}
        </p>
        {locked ? (
          <p className={record.lock} role="status">
            <span aria-hidden="true">🔒 </span>
            {t('contacts.erasure_locked')}
          </p>
        ) : null}
        {(writable || (can('crm:privacy:request') && !locked && !contact.anonymized_at)) && !editing ? (
          <div className={record.actions}>
            {writable ? (
              <Button className={ui.button} onPress={() => setArchiving(true)}>
                {t('contacts.archive')}
              </Button>
            ) : null}
            {can('crm:privacy:request') && !locked && !contact.anonymized_at ? (
              <Button className={ui.button} onPress={() => setErasing(true)}>
                {t('privacy.create')}
              </Button>
            ) : null}
          </div>
        ) : null}
        {erasing ? <ErasureRequestDialog subjectType="contact" subjectId={contact.id} onClose={() => setErasing(false)} /> : null}
      </header>
      {archive.conflict ? <ConflictAlert onReload={() => void archive.reload()} /> : null}
      <ConfirmDialog
        isOpen={archiving && !archive.conflict}
        onOpenChange={(o) => {
          setArchiving(o)
          archive.mutation.reset()
        }}
        title={t('contacts.archive_title')}
        text={t('contacts.archive_text')}
        action={t('contacts.archive')}
        pending={archive.mutation.isPending}
        error={archive.mutation.error}
        onConfirm={() => archive.submit({})}
      />
      <div className={record.layout}>
        <Tabs className={record.tabs} selectedKey={tab.selectedKey} onSelectionChange={tab.onSelectionChange}>
          <TabList aria-label={t('record.tabs')} className={record.tabList}>
            <Tab id="details" className={record.tab}>
              {t('record.tab_details')}
            </Tab>
            {can('crm:attachments:read') ? (
              <Tab id="attachments" className={record.tab}>
                {t('attachments.title')}
              </Tab>
            ) : null}
          </TabList>
          <TabPanel id="details" className={record.panel}>
            {editing ? (
              <>
                {save.conflict ? (
                  <ConflictAlert
                    onReload={() => {
                      setEditing(false)
                      void save.reload()
                    }}
                    onOverwrite={() => void overwrite()}
                    compare={{
                      queryKey: ['contact', contact.id, 'conflict', contact.version],
                      load: () => api.get<Contact>(`/v1/contacts/${contact.id}`) as Promise<Record<string, unknown>>,
                      base: contact as unknown as Record<string, unknown>,
                      mine: pending ?? {},
                      format: (f, v) => (f === 'owner_id' && typeof v === 'string' ? nameOf(v) : null),
                    }}
                  />
                ) : null}
                <ContactForm
                  contact={contact}
                  {...(accountName ? { accountName } : {})}
                  pending={save.mutation.isPending}
                  error={save.conflict ? null : save.mutation.error}
                  submitLabel={t('common.save')}
                  onCancel={() => {
                    setEditing(false)
                    save.mutation.reset()
                  }}
                  onUpdate={(changes) => {
                    if (!Object.keys(changes).length) return setEditing(false)
                    setPending(changes)
                    save.submit(changes)
                  }}
                />
              </>
            ) : (
              <>
                <LayoutDetail
                  entity="contact"
                  values={contact.custom}
                  recordId={contact.id}
                  items={{
                    first_name: { label: t('contacts.field_first_name'), value: contact.anonymized_at ? '—' : (contact.first_name ?? '—') },
                    last_name: { label: t('contacts.field_last_name'), value: contact.anonymized_at ? t('common.anonymized') : (contact.last_name ?? '—') },
                    email: { label: t('contacts.field_email'), value: contact.email ?? '—' },
                    phone: { label: t('contacts.field_phone'), value: contact.phone ?? '—' },
                    account_id: { label: t('deals.field_account'), value: accountName ?? '—' },
                    master_source: { label: t('contacts.field_source'), value: t('contacts.source', { source: contact.master_source ?? 'crm' }) },
                    owner_id: { label: t('common.owner'), value: nameOf(contact.owner_id) },
                    preferred_locale: { label: t('common.preferred_locale'), value: contact.preferred_locale ? `${i18n.languageName(contact.preferred_locale)} (${contact.preferred_locale})` : '—' },
                  }}
                />
                {!contact.anonymized_at ? <ConsentPanel type="contact" id={contact.id} /> : null}
                {writable ? (
                  <Button className={ui.button} onPress={() => setEditing(true)} data-shortcut="edit">
                    {t('common.edit')}
                  </Button>
                ) : null}
                {can('crm:deals:read') ? (
                  <section aria-labelledby="contact-deals">
                    <h2 id="contact-deals">{t('nav.deals')}</h2>
                    <RelatedDeals scope="contact" query={{ contact_id: contact.id }} labelledBy="contact-deals" emptyText={t('contacts.no_deals')} />
                  </section>
                ) : null}
                <RecordLinks entity="contact" recordId={contact.id} writable={!locked && !contact.anonymized_at} restricted={locked || !!contact.anonymized_at} />
              </>
            )}
          </TabPanel>
          {can('crm:attachments:read') ? (
            <TabPanel id="attachments" className={record.panel}>
              <Attachments parentType="contact" parentId={contact.id} writable={!locked && !contact.anonymized_at && !contact.merged_into_id} />
            </TabPanel>
          ) : null}
        </Tabs>
        <aside className={record.aside} aria-label={t('record.aside')}>
          {can('crm:activities:read') || can('crm:tasks:read') ? (
            <>
              {can('crm:tasks:read') ? <TaskList query={{ contact_id: contact.id }} parent={{ contact_id: contact.id }} writable={!contact.erasure_pending && !contact.anonymized_at && !contact.merged_into_id} title={t('tasks.title')} /> : null}
              {can('crm:activities:read') ? <Timeline record={{ contact_id: contact.id }} writable={!contact.erasure_pending && !contact.anonymized_at} /> : null}
            </>
          ) : null}
        </aside>
      </div>
    </article>
  )
}
