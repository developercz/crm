import { useState } from 'react'
import { Link, useLocation, useParams } from 'react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Tab, TabList, TabPanel, Tabs } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import type { Lead, LeadStatusChange, LeadUpdate } from '../../api/types'
import { usePolicies, useReasonCodes, useUsers } from '../../api/hooks'
import { useRecordChange } from '../../api/useRecordChange'
import { localized, useI18n, useT } from '../../i18n/I18n'
import { useSession } from '../../app/Session'
import { NotFound } from '../../components/NotFound'
import { AccessEnded } from '../../components/AccessEnded'
import { ProblemAlert } from '../../components/ProblemAlert'
import { Skeleton } from '../../components/Skeleton'
import { ConflictAlert } from '../../components/ConflictAlert'
import { contactName } from '../contacts/names'
import { LeadForm } from './LeadForm'
import { DisqualifyDialog } from './DisqualifyDialog'
import { ConvertDialog } from './ConvertDialog'
import { ProcessList } from '../processes/ProcessList'
import { StartProcessDialog } from '../processes/StartProcessDialog'
import { ErasureRequestDialog } from '../privacy/ErasureRequestDialog'
import { Attachments } from '../attachments/Attachments'
import { Timeline } from '../activities/Timeline'
import { TaskList } from '../tasks/TaskList'
import { RecordLinks } from '../links/RecordLinks'
import { STATUS_STEPS, allowedActions, responseOverdue } from './status'
import type { CreatedLeadState } from './CreateLeadDialog'
import { useRecordVisit } from '../search/recent'
import { useRememberedTab } from '../../components/useRememberedTab'
import ui from '../../components/ui.module.css'
import record from '../../components/record.module.css'
import { LayoutDetail } from '../layouts/LayoutDetail'
import { ConsentPanel } from '../marketing/ConsentPanel'
import steps from '../../components/steps.module.css'

// Stránka leadu (UX 6.3): pruh stavů, akce podle stavu, diskvalifikace, znovuotevření a konverze.
export function LeadPage() {
  const { id } = useParams<{ id: string }>()
  const t = useT()
  const api = useApi()
  const lead = useQuery({ queryKey: ['lead', id], queryFn: () => api.get<Lead>(`/v1/leads/${id}`) })
  if (lead.isPending) return <Skeleton lines={6} label={t('common.loading')} />
  // Lead viděný jen výjimkou řešitele po skončení přidělení (ADR-175).
  if (lead.error instanceof ApiError && lead.error.status === 404 && lead.data?.access === 'resolver') return <AccessEnded />
  if (lead.error instanceof ApiError && lead.error.status === 404) return <NotFound />
  if (lead.error) return <ProblemAlert error={lead.error} />
  return <LeadDetail lead={lead.data} />
}

function StatusBar({ lead }: { lead: Lead }) {
  const t = useT()
  const reached = STATUS_STEPS.indexOf(lead.status as (typeof STATUS_STEPS)[number])
  return (
    <nav aria-label={t('leads.status_bar')}>
      <ol className={steps.bar}>
        {STATUS_STEPS.map((s, i) => {
          const state = reached === -1 ? 'future' : i < reached ? 'done' : i === reached ? 'current' : 'future'
          return (
            <li key={s} className={steps.step} data-state={state}>
              <span className={`${steps.stepButton} ${steps.static}`} aria-current={state === 'current' ? 'step' : undefined}>
                <span aria-hidden="true">{state === 'done' ? '✓' : state === 'current' ? '●' : '○'}</span> {t('leads.status', { status: s })}
                <span className="visually-hidden">, {t(`deals.stage_state_${state}`)}</span>
              </span>
            </li>
          )
        })}
      </ol>
    </nav>
  )
}

function LeadDetail({ lead }: { lead: Lead }) {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const { can } = useSession()
  const tab = useRememberedTab('lead', ['details', can('crm:attachments:read') && lead.access !== 'resolver' && 'attachments'])
  const { nameOf } = useUsers()
  const policies = usePolicies()
  const location = useLocation()
  const duplicates = (location.state as CreatedLeadState | null)?.duplicateIds ?? []
  const [dialog, setDialog] = useState<'disqualify' | 'convert' | 'start' | 'erase' | null>(null)
  const related = [['leads']]
  const status = useRecordChange<Lead, LeadStatusChange>({
    key: ['lead', lead.id],
    version: lead.version,
    send: (body, o) => api.post<Lead>(`/v1/leads/${lead.id}/status`, body, o),
    related,
    onDone: () => setDialog(null),
  })
  const locked = lead.erasure_pending === true || !!lead.anonymized_at || !!lead.merged_into_id
  // Řešitel podprocesu mimo rozsah dat vidí jen detail leadu, akce a související seznamy API odmítne (ADR-99, ADR-175).
  const resolver = lead.access === 'resolver'
  const writable = can('crm:leads:write') && !locked && !resolver
  const actions = writable ? allowedActions(lead.status) : []
  const canReopen = can('crm:leads:reopen')
  const reasons = useReasonCodes('lead_disqualification', lead.status === 'disqualified')
  const reason = reasons.codes.find((c) => c.code === lead.disqualification_reason_code)
  useRecordVisit('lead', lead.id, contactName(lead, t))

  return (
    <article aria-labelledby="lead-title">
      <header className={record.summary}>
        <p className={record.kind}>{t('leads.kind')}</p>
        <h1 id="lead-title">{contactName(lead, t)}</h1>
        <p className={record.facts}>
          {lead.company_name ? <span>{lead.company_name}</span> : null}
          {lead.email ? <a href={`mailto:${lead.email}`}>{lead.email}</a> : null}
          {lead.phone ? <a href={`tel:${lead.phone}`}>{lead.phone}</a> : null}
          <span>{t('leads.source_value', { source: lead.source ?? 'manual' })}</span>
          <span>{lead.owner_id ? t('accounts.owner_value', { name: nameOf(lead.owner_id) }) : t('leads.unassigned')}</span>
          {lead.status === 'disqualified' ? <span className={ui.badge}>{t('leads.status', { status: 'disqualified' })}</span> : null}
        </p>
        {duplicates.length ? (
          <div className={record.lock} role="status">
            <p>{t('leads.duplicates_found', { count: duplicates.length })}</p>
            <ul>
              {duplicates.map((id) => (
                <li key={id}>
                  <DuplicateLink id={id} />
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {responseOverdue(lead) ? (
          <p className={record.lock} role="status">
            <span aria-hidden="true">⚠ </span>
            {t('leads.response_overdue_since', { date: i18n.dateTime(lead.first_response_due_at!) })}
          </p>
        ) : null}
        {lead.erasure_pending ? (
          <p className={record.lock} role="status">
            <span aria-hidden="true">🔒 </span>
            {t('leads.erasure_locked')}
          </p>
        ) : null}
      </header>
      <StatusBar lead={lead} />
      {resolver ? <p className={ui.hint}>{t('record.resolver_view')}</p> : null}
      <div className={record.actions} hidden={resolver}>
        {actions.includes('contacted') ? (
          <Button className={ui.button} isDisabled={status.mutation.isPending} onPress={() => status.submit({ status: 'contacted' })}>
            {t('leads.mark_contacted')}
          </Button>
        ) : null}
        {actions.includes('qualified') ? (
          <Button className={ui.button} isDisabled={status.mutation.isPending || !lead.owner_id} onPress={() => status.submit({ status: 'qualified' })}>
            {t('leads.qualify')}
          </Button>
        ) : null}
        {actions.includes('convert') ? (
          <Button className={`${ui.button} ${ui.primary}`} onPress={() => setDialog('convert')}>
            {t('leads.convert')}
          </Button>
        ) : null}
        {can('crm:processes:write') && !locked && !resolver && ['new', 'contacted', 'qualified'].includes(lead.status) ? (
          <Button className={ui.button} onPress={() => setDialog('start')}>
            {t('processes.start_action')}
          </Button>
        ) : null}
        {actions.includes('disqualified') ? (
          <Button className={ui.button} onPress={() => setDialog('disqualify')}>
            {t('leads.disqualify')}
          </Button>
        ) : null}
        {can('crm:privacy:request') && !locked && !resolver ? (
          <Button className={ui.button} onPress={() => setDialog('erase')}>
            {t('privacy.create')}
          </Button>
        ) : null}
        {actions.includes('new') && canReopen ? (
          <Button className={ui.button} isDisabled={status.mutation.isPending} onPress={() => status.submit({ status: 'new' })}>
            {t('leads.reopen')}
          </Button>
        ) : null}
      </div>
      {actions.includes('qualified') && !lead.owner_id ? <p className={ui.hint}>{t('leads.qualify_needs_owner')}</p> : null}
      {lead.status === 'converted' ? (
        <p className={record.facts}>
          {lead.converted_account_id ? <Link to={`/accounts/${lead.converted_account_id}`}>{t('leads.converted_account')}</Link> : null}
          {lead.converted_contact_id ? <Link to={`/contacts/${lead.converted_contact_id}`}>{t('leads.converted_contact')}</Link> : null}
          {lead.converted_deal_id ? <Link to={`/deals/${lead.converted_deal_id}`}>{t('leads.converted_deal')}</Link> : null}
        </p>
      ) : null}
      {status.conflict ? <ConflictAlert onReload={() => void status.reload()} /> : dialog === null ? <ProblemAlert error={status.mutation.error} /> : null}
      <DisqualifyDialog
        key={`dq-${lead.version}`}
        isOpen={dialog === 'disqualify' && !status.conflict}
        onOpenChange={(o) => {
          setDialog(o ? 'disqualify' : null)
          status.mutation.reset()
        }}
        pending={status.mutation.isPending}
        error={status.mutation.error}
        onSubmit={status.submit}
      />
      <StartProcessDialog parentType="lead" parentId={lead.id} ownerId={lead.owner_id} isOpen={dialog === 'start'} onOpenChange={(o) => setDialog(o ? 'start' : null)} />
      {dialog === 'erase' ? <ErasureRequestDialog subjectType="lead" subjectId={lead.id} onClose={() => setDialog(null)} /> : null}
      {dialog === 'convert' ? <ConvertDialog lead={lead} policy={String(policies.data?.values.conversion_processes_without_deal ?? 'cancel')} onClose={() => setDialog(null)} /> : null}
      <div className={record.layout}>
        <Tabs className={record.tabs} selectedKey={tab.selectedKey} onSelectionChange={tab.onSelectionChange}>
          <TabList aria-label={t('record.tabs')} className={record.tabList}>
            <Tab id="details" className={record.tab}>
              {t('record.tab_details')}
            </Tab>
            {can('crm:attachments:read') && !resolver ? (
              <Tab id="attachments" className={record.tab}>
                {t('attachments.title')}
              </Tab>
            ) : null}
          </TabList>
          <TabPanel id="details" className={record.panel}>
            <Details lead={lead} writable={writable && lead.status !== 'converted'} reasonLabel={reason ? localized(reason.label, reason.label_translations, i18n.locale) : null} />
            {!resolver ? <RecordLinks entity="lead" recordId={lead.id} writable={!lead.erasure_pending && !lead.anonymized_at} restricted={lead.erasure_pending || !!lead.anonymized_at} /> : null}
          </TabPanel>
          {can('crm:attachments:read') && !resolver ? (
            <TabPanel id="attachments" className={record.panel}>
              <Attachments parentType="lead" parentId={lead.id} writable={!locked} />
            </TabPanel>
          ) : null}
        </Tabs>
        <aside className={record.aside} aria-label={t('record.aside')} hidden={resolver}>
          {can('crm:processes:read') && !resolver ? (
            <>
              <section aria-labelledby="aside-processes">
                <h2 id="aside-processes">{t('processes.list')}</h2>
                <ProcessList parentType="lead" parentId={lead.id} />
              </section>
            </>
          ) : null}
          {(can('crm:activities:read') || can('crm:tasks:read')) && !resolver ? (
            <>
              {can('crm:tasks:read') ? <TaskList query={{ lead_id: lead.id }} parent={{ lead_id: lead.id }} writable={!locked} title={t('tasks.title')} /> : null}
              {can('crm:activities:read') ? <Timeline record={{ lead_id: lead.id }} writable={!locked} /> : null}
            </>
          ) : null}
        </aside>
      </div>
    </article>
  )
}

function Details({ lead, writable, reasonLabel }: { lead: Lead; writable: boolean; reasonLabel: string | null }) {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const { nameOf } = useUsers()
  const queryClient = useQueryClient()
  const [editing, setEditing] = useState(false)
  const [pending, setPending] = useState<LeadUpdate | null>(null)
  const save = useRecordChange<Lead, LeadUpdate>({
    key: ['lead', lead.id],
    version: lead.version,
    send: (body, o) => api.patch<Lead>(`/v1/leads/${lead.id}`, body, { ifMatch: o.ifMatch }),
    related: [['leads']],
    onDone: () => {
      setEditing(false)
      setPending(null)
    },
  })
  const overwrite = async () => {
    const latest = await api.get<Lead>(`/v1/leads/${lead.id}`)
    queryClient.setQueryData(['lead', lead.id], latest)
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
              queryKey: ['lead', lead.id, 'conflict', lead.version],
              load: () => api.get<Lead>(`/v1/leads/${lead.id}`) as Promise<Record<string, unknown>>,
              base: lead as unknown as Record<string, unknown>,
              mine: pending ?? {},
              format: (f, v) => (f === 'owner_id' && typeof v === 'string' ? nameOf(v) : null),
            }}
          />
        ) : null}
        <LeadForm
          lead={lead}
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
    )
  }
  return (
    <>
      <LayoutDetail
        entity="lead"
        values={lead.custom}
        recordId={lead.access === 'resolver' ? undefined : lead.id}
        items={{
          first_name: { label: t('contacts.field_first_name'), value: lead.first_name ?? '—' },
          last_name: { label: t('contacts.field_last_name'), value: lead.anonymized_at ? t('common.anonymized') : (lead.last_name ?? '—') },
          company_name: { label: t('leads.field_company'), value: lead.company_name ?? '—' },
          email: { label: t('contacts.field_email'), value: lead.email ?? '—' },
          phone: { label: t('contacts.field_phone'), value: lead.phone ?? '—' },
          source: { label: t('leads.field_source'), value: t('leads.source', { source: lead.source ?? 'manual' }) },
          first_response_due_at: { label: t('leads.field_first_response'), value: lead.first_response_due_at ? i18n.dateTime(lead.first_response_due_at) : '—' },
          owner_id: { label: t('common.owner'), value: lead.owner_id ? nameOf(lead.owner_id) : t('leads.unassigned') },
          preferred_locale: { label: t('common.preferred_locale'), value: lead.preferred_locale ? `${i18n.languageName(lead.preferred_locale)} (${lead.preferred_locale})` : '—' },
          ...(lead.status === 'disqualified'
            ? {
                disqualification_reason_code: { label: t('leads.field_disqualification_reason'), value: reasonLabel ?? lead.disqualification_reason_code ?? '—' },
                disqualification_note: { label: t('leads.field_disqualification_note'), value: lead.disqualification_note ?? '—' },
              }
            : {}),
        }}
      />
      {writable ? (
        <Button className={ui.button} onPress={() => setEditing(true)} data-shortcut="edit">
          {t('common.edit')}
        </Button>
      ) : null}
      {lead.access !== 'resolver' && !lead.anonymized_at ? <ConsentPanel type="lead" id={lead.id} /> : null}
    </>
  )
}

// Odkaz na možnou duplicitu. Lead je v rozsahu dat uživatele, jinak by ho API nevrátilo (ADR-83).
function DuplicateLink({ id }: { id: string }) {
  const t = useT()
  const api = useApi()
  const lead = useQuery({ queryKey: ['lead', id], queryFn: () => api.get<Lead>(`/v1/leads/${id}`), retry: false })
  const name = lead.data ? contactName(lead.data, t) : t('leads.duplicate_unnamed')
  return (
    <Link to={`/leads/${id}`}>
      {name}
      {lead.data?.company_name ? `, ${lead.data.company_name}` : ''}
    </Link>
  )
}
