import { useRef, useState } from 'react'
import { Link, useParams } from 'react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Checkbox, CheckboxGroup, FieldError, Form, Input, Label, ListBox, ListBoxItem, Popover, Select, SelectValue, TextArea, TextField } from 'react-aria-components'
import { useApi } from '../../api/ApiContext'
import { ApiError } from '../../api/client'
import { useUsers } from '../../api/hooks'
import type { IntegrationClient, IntegrationClientUsage, IntegrationDataScope, Page, WebhookDelivery, WebhookEventType, WebhookSubscription } from '../../api/types'
import { useI18n, useT } from '../../i18n/I18n'
import { ProblemAlert } from '../../components/ProblemAlert'
import { ConflictAlert } from '../../components/ConflictAlert'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { Skeleton } from '../../components/Skeleton'
import { EmptyState } from '../../components/EmptyState'
import { SubmitButton } from '../../components/SubmitButton'
import { allowedEventTypes, canRetry, groupedPermissions, maskedUrl, nextStatuses, participantProblem, PARTICIPATE, urlProblem } from './integrationRules'
import ui from '../../components/ui.module.css'
import styles from './Settings.module.css'

// Integrace (ADR-214 až ADR-219): registr integračních klientů s oprávněními, rozsahem, stavem a kvótami, spotřeba,
// odběry webhooků s tajemstvím zobrazeným jen jednou, rotace, ping, historie doručení a opakování. Klienta v Keycloaku
// zakládá Terraform, obrazovka jen registruje jeho identifikátor.

const SCOPES: IntegrationDataScope[] = ['own', 'team', 'all']
type ClientList = { items: IntegrationClient[]; assignable_permissions: string[] }

const useClients = () => {
  const api = useApi()
  return useQuery({ queryKey: ['integration-clients'], queryFn: () => api.get<ClientList>('/v1/settings/integration-clients') })
}

export function IntegrationsPage() {
  const t = useT()
  const i18n = useI18n()
  const { nameOf } = useUsers()
  const list = useClients()
  return (
    <section aria-labelledby="integrations-title">
      <h2 id="integrations-title">{t('settings.integrations')}</h2>
      <p className={ui.hint}>{t('integrations.intro')}</p>
      <div className={styles.block}>
        <h3 id="integrations-clients-title">{t('integrations.clients_title')}</h3>
        {list.isPending ? (
          <Skeleton lines={3} label={t('common.loading')} />
        ) : list.error ? (
          <ProblemAlert error={list.error} />
        ) : !list.data.items.length ? (
          <EmptyState text={t('integrations.clients_empty')} />
        ) : (
          <div className={ui.tableContainer} role="region" aria-labelledby="integrations-clients-title" tabIndex={0}>
            <table className={ui.table}>
              <caption className="visually-hidden">{t('integrations.clients_title')}</caption>
              <thead>
                <tr>
                  <th scope="col">{t('integrations.col_name')}</th>
                  <th scope="col">{t('integrations.col_keycloak')}</th>
                  <th scope="col">{t('integrations.col_status')}</th>
                  <th scope="col">{t('integrations.col_scope')}</th>
                  <th scope="col">{t('common.owner')}</th>
                  <th scope="col">{t('integrations.col_last_used')}</th>
                </tr>
              </thead>
              <tbody>
                {list.data.items.map((c) => (
                  <tr key={c.id}>
                    <th scope="row">
                      <Link to={`/settings/integrations/${c.id}`}>{c.name}</Link>
                    </th>
                    <td>
                      <code>{c.keycloak_client_id}</code>
                    </td>
                    <td>
                      <span className={ui.badge}>{t('integrations.status', { status: c.status })}</span>
                    </td>
                    <td>{t('integrations.scope', { scope: c.data_scope })}</td>
                    <td>{nameOf(c.owner_id)}</td>
                    <td>{c.last_used_at ? i18n.dateTime(c.last_used_at) : t('integrations.never')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {list.data ? <CreateClient assignable={list.data.assignable_permissions} /> : null}
    </section>
  )
}

function PermissionChecks({ assignable, value, onChange }: { assignable: string[]; value: string[]; onChange(v: string[]): void }) {
  const t = useT()
  return (
    <CheckboxGroup value={value} onChange={onChange} className={ui.field}>
      <Label>{t('integrations.permissions')}</Label>
      <p className={ui.hint}>{t('integrations.permissions_hint')}</p>
      <div className={styles.optionList}>
        {groupedPermissions(assignable).map((p) => (
          <Checkbox key={p} value={p} className={ui.checkbox}>
            <code>{p}</code>
          </Checkbox>
        ))}
      </div>
    </CheckboxGroup>
  )
}

// Externí účastník výmazu (ADR-232, ADR-233): dostává události výmazu bez ohledu na rozsah dat a potvrzuje výmaz.
function ParticipantCheck({ value, onChange, permissions }: { value: boolean; onChange(v: boolean): void; permissions: string[] }) {
  const t = useT()
  const problem = participantProblem(value, permissions)
  return (
    <div className={ui.field}>
      <Checkbox isSelected={value} onChange={onChange} className={ui.checkbox} aria-describedby="erasure-participant-hint" isInvalid={!!problem}>
        {t('integrations.erasure_participant')}
      </Checkbox>
      <p id="erasure-participant-hint" className={ui.hint}>
        {t('integrations.erasure_participant_hint')}
      </p>
      {problem ? (
        <p className={ui.fieldError} role="alert">
          {t('integrations.erasure_participant_permission', { permission: PARTICIPATE })}
        </p>
      ) : null}
    </div>
  )
}

function ScopeSelect({ value, onChange }: { value: IntegrationDataScope; onChange(v: IntegrationDataScope): void }) {
  const t = useT()
  return (
    <Select selectedKey={value} onSelectionChange={(k) => onChange(k as IntegrationDataScope)} className={ui.field}>
      <Label>{t('integrations.col_scope')}</Label>
      <Button>
        <SelectValue />
      </Button>
      <Popover className={ui.popover}>
        <ListBox className={ui.listBox}>
          {SCOPES.map((s) => (
            <ListBoxItem key={s} id={s} className={ui.option}>
              {t('integrations.scope', { scope: s })}
            </ListBoxItem>
          ))}
        </ListBox>
      </Popover>
    </Select>
  )
}

function OwnerSelect({ value, onChange }: { value: string | null; onChange(v: string): void }) {
  const t = useT()
  const { users } = useUsers()
  return (
    <Select selectedKey={value} onSelectionChange={(k) => onChange(String(k))} isRequired className={ui.field}>
      <Label>{t('common.owner')}</Label>
      <Button>
        <SelectValue />
      </Button>
      <FieldError className={ui.fieldError} />
      <Popover className={ui.popover}>
        <ListBox className={ui.listBox} items={users}>
          {(u) => (
            <ListBoxItem id={u.id} className={ui.option}>
              {u.display_name}
            </ListBoxItem>
          )}
        </ListBox>
      </Popover>
    </Select>
  )
}

function CreateClient({ assignable }: { assignable: string[] }) {
  const t = useT()
  const api = useApi()
  const queryClient = useQueryClient()
  const key = useRef(crypto.randomUUID())
  const [permissions, setPermissions] = useState<string[]>([])
  const [scope, setScope] = useState<IntegrationDataScope>('own')
  const [owner, setOwner] = useState<string | null>(null)
  const [participant, setParticipant] = useState(false)
  const create = useMutation({
    mutationFn: (body: { name: string; keycloak_client_id: string; description: string | null }) =>
      api.post<IntegrationClient>('/v1/settings/integration-clients', { ...body, permissions, data_scope: scope, owner_id: owner, erasure_participant: participant }, { idempotencyKey: key.current }),
    onSuccess: async () => {
      key.current = crypto.randomUUID()
      setPermissions([])
      setParticipant(false)
      await queryClient.invalidateQueries({ queryKey: ['integration-clients'] })
    },
  })
  return (
    <Form
      className={styles.block}
      validationErrors={create.error instanceof ApiError && create.error.status === 422 ? create.error.fieldErrors() : {}}
      onSubmit={(e) => {
        e.preventDefault()
        const f = new FormData(e.currentTarget)
        const description = String(f.get('description') ?? '').trim()
        create.mutate({ name: String(f.get('name')).trim(), keycloak_client_id: String(f.get('keycloak_client_id')).trim(), description: description || null })
      }}
    >
      <h3>{t('integrations.create_title')}</h3>
      <p className={ui.hint}>{t('integrations.create_hint')}</p>
      <ProblemAlert error={create.error} listErrors />
      <div role="status">{create.isSuccess ? <p>{t('integrations.created', { name: create.data.name })}</p> : null}</div>
      <TextField name="name" isRequired maxLength={120} className={ui.field}>
        <Label>{t('integrations.col_name')}</Label>
        <Input />
        <FieldError className={ui.fieldError} />
      </TextField>
      <TextField name="keycloak_client_id" isRequired maxLength={100} className={ui.field}>
        <Label>{t('integrations.col_keycloak')}</Label>
        <Input />
        <FieldError className={ui.fieldError} />
      </TextField>
      <TextField name="description" maxLength={500} className={ui.field}>
        <Label>{t('integrations.description')}</Label>
        <TextArea rows={2} />
      </TextField>
      <OwnerSelect value={owner} onChange={setOwner} />
      <ScopeSelect value={scope} onChange={setScope} />
      <PermissionChecks assignable={assignable} value={permissions} onChange={setPermissions} />
      <ParticipantCheck value={participant} onChange={setParticipant} permissions={permissions} />
      <div className={ui.actions}>
        <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={create.isPending || !!participantProblem(participant, permissions)}>
          {t('integrations.create')}
        </SubmitButton>
      </div>
    </Form>
  )
}

// Detail integračního klienta: úprava, pozastavení, spotřeba a odběry webhooků.
export function IntegrationClientPage() {
  const t = useT()
  const api = useApi()
  const { id = '' } = useParams()
  const client = useQuery({ queryKey: ['integration-client', id], queryFn: () => api.get<IntegrationClient>(`/v1/settings/integration-clients/${id}`) })
  const list = useClients()
  if (client.isPending || list.isPending) return <Skeleton lines={8} label={t('common.loading')} />
  if (client.error) return <ProblemAlert error={client.error} />
  if (list.error) return <ProblemAlert error={list.error} />
  const c = client.data
  return (
    <section aria-labelledby="integration-client-title">
      <p>
        <Link to="/settings/integrations">{t('integrations.back')}</Link>
      </p>
      <h2 id="integration-client-title">{c.name}</h2>
      <EditClient key={c.version} client={c} assignable={list.data.assignable_permissions} />
      <Usage client={c} />
      <Subscriptions client={c} />
    </section>
  )
}

// Prázdné pole je null (platí politika). Nečitelný vstup se pošle beze změny a API ho odmítne 422 u pole.
const numberOrNull = (v: FormDataEntryValue | null, parse: (s: string) => string | null): number | string | null => {
  const s = String(v ?? '').trim()
  if (!s) return null
  const n = parse(s)
  return n === null ? s : Number(n)
}

function EditClient({ client, assignable }: { client: IntegrationClient; assignable: string[] }) {
  const t = useT()
  const i18n = useI18n()
  const { nameOf } = useUsers()
  const api = useApi()
  const queryClient = useQueryClient()
  const [permissions, setPermissions] = useState(client.permissions)
  const [scope, setScope] = useState<IntegrationDataScope>(client.data_scope)
  const [owner, setOwner] = useState<string | null>(client.owner_id)
  const [participant, setParticipant] = useState(client.erasure_participant)
  const [confirm, setConfirm] = useState(false)
  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: ['integration-client', client.id] })
    await queryClient.invalidateQueries({ queryKey: ['integration-clients'] })
  }
  const save = useMutation({ mutationFn: (body: Record<string, unknown>) => api.patch<IntegrationClient>(`/v1/settings/integration-clients/${client.id}`, body, { ifMatch: client.version }), onSuccess: refresh })
  const status = useMutation({
    mutationFn: () => api.patch<IntegrationClient>(`/v1/settings/integration-clients/${client.id}`, { status: client.status === 'active' ? 'suspended' : 'active' }, { ifMatch: client.version }),
    onSuccess: async () => {
      setConfirm(false)
      await refresh()
    },
  })
  const conflict = save.error instanceof ApiError && save.error.status === 412
  return (
    <div className={styles.block}>
      <dl className={styles.summary}>
        <dt>{t('integrations.col_keycloak')}</dt>
        <dd>
          <code>{client.keycloak_client_id}</code>
        </dd>
        <dt>{t('integrations.col_status')}</dt>
        <dd>{t('integrations.status', { status: client.status })}</dd>
        {client.status === 'suspended' ? (
          <>
            <dt>{t('integrations.suspended_by')}</dt>
            <dd>
              {client.suspended_by
                ? t('integrations.suspended_by_value', { name: nameOf(client.suspended_by), date: client.suspended_at ? i18n.dateTime(client.suspended_at) : '—' })
                : t('integrations.suspended_by_unknown')}
            </dd>
          </>
        ) : null}
        <dt>{t('integrations.erasure_participant')}</dt>
        <dd>{t(client.erasure_participant ? 'integrations.erasure_participant_yes' : 'integrations.erasure_participant_no')}</dd>
        <dt>{t('integrations.bound')}</dt>
        <dd>{t(client.service_account_bound ? 'integrations.bound_yes' : 'integrations.bound_no')}</dd>
        <dt>{t('integrations.col_last_used')}</dt>
        <dd>{client.last_used_at ? i18n.dateTime(client.last_used_at) : t('integrations.never')}</dd>
      </dl>
      <div className={ui.rowActions}>
        <Button className={ui.button} onPress={() => setConfirm(true)}>
          {client.status === 'active' ? t('integrations.suspend') : t('integrations.activate')}
        </Button>
      </div>
      <ConfirmDialog
        isOpen={confirm}
        onOpenChange={setConfirm}
        title={client.status === 'active' ? t('integrations.suspend_title') : t('integrations.activate_title')}
        text={client.status === 'active' ? t('integrations.suspend_text', { name: client.name }) : t('integrations.activate_text', { name: client.name })}
        action={client.status === 'active' ? t('integrations.suspend') : t('integrations.activate')}
        pending={status.isPending}
        error={status.error}
        onConfirm={() => status.mutate()}
        onReload={() => void refresh()}
      />
      <Form
        validationErrors={save.error instanceof ApiError && save.error.status === 422 ? save.error.fieldErrors() : {}}
        onSubmit={(e) => {
          e.preventDefault()
          const f = new FormData(e.currentTarget)
          const description = String(f.get('description') ?? '').trim()
          save.mutate({
            name: String(f.get('name')).trim(),
            description: description || null,
            permissions,
            data_scope: scope,
            erasure_participant: participant,
            ...(owner ? { owner_id: owner } : {}),
            quota_per_minute: numberOrNull(f.get('quota_per_minute'), (s) => i18n.parseDecimal(s)),
            quota_burst: numberOrNull(f.get('quota_burst'), (s) => i18n.parseDecimal(s)),
            daily_limit: numberOrNull(f.get('daily_limit'), (s) => i18n.parseDecimal(s)),
          })
        }}
      >
        <h3>{t('integrations.edit_title')}</h3>
        {conflict ? <ConflictAlert onReload={() => void refresh()} /> : <ProblemAlert error={save.error} listErrors />}
        <div role="status">{save.isSuccess ? <p>{t('integrations.saved')}</p> : null}</div>
        <TextField name="name" isRequired maxLength={120} defaultValue={client.name} className={ui.field}>
          <Label>{t('integrations.col_name')}</Label>
          <Input />
          <FieldError className={ui.fieldError} />
        </TextField>
        <TextField name="description" maxLength={500} defaultValue={client.description ?? ''} className={ui.field}>
          <Label>{t('integrations.description')}</Label>
          <TextArea rows={2} />
        </TextField>
        <OwnerSelect value={owner} onChange={setOwner} />
        <ScopeSelect value={scope} onChange={setScope} />
        <PermissionChecks assignable={assignable} value={permissions} onChange={setPermissions} />
        <ParticipantCheck value={participant} onChange={setParticipant} permissions={permissions} />
        <fieldset className={styles.block}>
          <legend>{t('integrations.quota_title')}</legend>
          <p className={ui.hint}>{t('integrations.quota_hint')}</p>
          {(['quota_per_minute', 'quota_burst', 'daily_limit'] as const).map((k) => (
            <TextField key={k} name={k} inputMode="numeric" defaultValue={client[k] === null ? '' : i18n.decimalInput(client[k])} className={ui.field}>
              <Label>{t(`integrations.${k}`)}</Label>
              <Input />
              <FieldError className={ui.fieldError} />
            </TextField>
          ))}
        </fieldset>
        <div className={ui.actions}>
          <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={save.isPending || !!participantProblem(participant, permissions)}>
            {t('common.save')}
          </SubmitButton>
        </div>
      </Form>
    </div>
  )
}

function Usage({ client }: { client: IntegrationClient }) {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const usage = useQuery({ queryKey: ['integration-usage', client.id], queryFn: () => api.get<IntegrationClientUsage>(`/v1/settings/integration-clients/${client.id}/usage`, { days: 7 }) })
  return (
    <div className={styles.block}>
      <h3 id="integration-usage-title">{t('integrations.usage_title')}</h3>
      {usage.isPending ? (
        <Skeleton lines={2} label={t('common.loading')} />
      ) : usage.error ? (
        <ProblemAlert error={usage.error} />
      ) : (
        <>
          <p className={ui.hint}>{t('integrations.usage_quota', { per_minute: i18n.number(usage.data.quota.per_minute), burst: i18n.number(usage.data.quota.burst), daily: i18n.number(usage.data.quota.daily_limit) })}</p>
          <div className={ui.tableContainer} role="region" aria-labelledby="integration-usage-title" tabIndex={0}>
            <table className={ui.table}>
              <caption className="visually-hidden">{t('integrations.usage_title')}</caption>
              <thead>
                <tr>
                  <th scope="col">{t('integrations.col_day')}</th>
                  <th scope="col">{t('integrations.col_requests')}</th>
                </tr>
              </thead>
              <tbody>
                {usage.data.days.map((d) => (
                  <tr key={d.day}>
                    <th scope="row">{i18n.date(d.day)}</th>
                    <td>{i18n.number(d.requests)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  )
}

// Tajemství odběru jen jednou po založení nebo rotaci (ADR-218). Po opuštění stránky ho už nikdo nezobrazí.
function SecretNotice({ secret }: { secret: string }) {
  const t = useT()
  const [copied, setCopied] = useState(false)
  return (
    <div className={styles.notice} role="alert">
      <p>
        <strong>{t('webhooks.secret_once')}</strong>
      </p>
      <TextField value={secret} isReadOnly className={ui.field}>
        <Label>{t('webhooks.secret')}</Label>
        <Input />
      </TextField>
      <Button
        className={ui.button}
        onPress={() => {
          void navigator.clipboard?.writeText(secret)
          setCopied(true)
        }}
      >
        {copied ? t('webhooks.copied') : t('webhooks.copy')}
      </Button>
    </div>
  )
}

function Subscriptions({ client }: { client: IntegrationClient }) {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const subs = useQuery({ queryKey: ['webhook-subscriptions', client.id], queryFn: () => api.get<{ items: WebhookSubscription[] }>('/v1/webhook-subscriptions', { client_id: client.id }) })
  return (
    <div className={styles.block}>
      <h3 id="webhook-subscriptions-title">{t('webhooks.title')}</h3>
      <p className={ui.hint}>{t('webhooks.intro')}</p>
      {subs.isPending ? (
        <Skeleton lines={2} label={t('common.loading')} />
      ) : subs.error ? (
        <ProblemAlert error={subs.error} />
      ) : !subs.data.items.length ? (
        <EmptyState text={t('webhooks.empty')} />
      ) : (
        <div className={ui.tableContainer} role="region" aria-labelledby="webhook-subscriptions-title" tabIndex={0}>
          <table className={ui.table}>
            <caption className="visually-hidden">{t('webhooks.title')}</caption>
            <thead>
              <tr>
                <th scope="col">{t('webhooks.col_url')}</th>
                <th scope="col">{t('webhooks.col_events')}</th>
                <th scope="col">{t('integrations.col_status')}</th>
                <th scope="col">{t('webhooks.col_last_success')}</th>
              </tr>
            </thead>
            <tbody>
              {subs.data.items.map((s) => (
                <tr key={s.id}>
                  <th scope="row">
                    <Link to={`/settings/integrations/subscriptions/${s.id}`} aria-label={t('webhooks.open_named', { url: maskedUrl(s.url) })}>
                      {maskedUrl(s.url)}
                    </Link>
                  </th>
                  <td>{i18n.list(s.event_types)}</td>
                  <td>
                    <span className={ui.badge}>{t('webhooks.status', { status: s.status })}</span>
                  </td>
                  <td>{s.last_success_at ? i18n.dateTime(s.last_success_at) : t('integrations.never')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <CreateSubscription client={client} />
    </div>
  )
}

function CreateSubscription({ client }: { client: IntegrationClient }) {
  const t = useT()
  const api = useApi()
  const queryClient = useQueryClient()
  const key = useRef(crypto.randomUUID())
  const [types, setTypes] = useState<string[]>([])
  const [localUrl, setLocalUrl] = useState<string | null>(null)
  const catalog = useQuery({ queryKey: ['webhook-event-types'], queryFn: () => api.get<{ items: WebhookEventType[] }>('/v1/webhook-event-types') })
  const create = useMutation({
    mutationFn: (body: { url: string; description: string | null }) => api.post<WebhookSubscription>('/v1/webhook-subscriptions', { ...body, client_id: client.id, event_types: types }, { idempotencyKey: key.current }),
    onSuccess: async () => {
      key.current = crypto.randomUUID()
      setTypes([])
      await queryClient.invalidateQueries({ queryKey: ['webhook-subscriptions', client.id] })
    },
  })
  const allowed = catalog.data ? allowedEventTypes(catalog.data.items, client) : []
  const errors = { ...(localUrl ? { url: localUrl } : {}), ...(create.error instanceof ApiError && create.error.status === 422 ? create.error.fieldErrors() : {}) }
  return (
    <Form
      className={styles.block}
      validationErrors={errors}
      onSubmit={(e) => {
        e.preventDefault()
        const f = new FormData(e.currentTarget)
        const url = String(f.get('url')).trim()
        const problem = urlProblem(url)
        setLocalUrl(problem ? t(`webhooks.url_${problem}`) : null)
        if (problem) return
        const description = String(f.get('description') ?? '').trim()
        create.mutate({ url, description: description || null })
      }}
    >
      <h4>{t('webhooks.create_title')}</h4>
      <p className={ui.hint}>{t('webhooks.create_hint')}</p>
      <ProblemAlert error={create.error} listErrors />
      {create.data?.secret ? <SecretNotice secret={create.data.secret} /> : null}
      <TextField name="url" isRequired maxLength={2000} type="url" className={ui.field}>
        <Label>{t('webhooks.col_url')}</Label>
        <Input />
        <FieldError className={ui.fieldError} />
      </TextField>
      <TextField name="description" maxLength={500} className={ui.field}>
        <Label>{t('integrations.description')}</Label>
        <Input />
      </TextField>
      {catalog.error ? <ProblemAlert error={catalog.error} /> : null}
      {allowed.length ? (
        <CheckboxGroup value={types} onChange={setTypes} isRequired className={ui.field}>
          <Label>{t('webhooks.col_events')}</Label>
          <div className={styles.optionList}>
            {allowed.map((e) => (
              <Checkbox key={e.type} value={e.type} className={ui.checkbox}>
                <code>{e.type}</code>
              </Checkbox>
            ))}
          </div>
        </CheckboxGroup>
      ) : catalog.data ? (
        <p className={ui.hint}>{t('webhooks.no_types')}</p>
      ) : null}
      <div className={ui.actions}>
        <SubmitButton type="submit" className={`${ui.button} ${ui.primary}`} isDisabled={create.isPending || !types.length}>
          {t('webhooks.create')}
        </SubmitButton>
      </div>
    </Form>
  )
}

// Detail odběru: stav, rotace tajemství, ping a historie doručení s opakováním.
export function WebhookSubscriptionPage() {
  const t = useT()
  const i18n = useI18n()
  const api = useApi()
  const queryClient = useQueryClient()
  const { id = '' } = useParams()
  const [rotating, setRotating] = useState(false)
  const [statusFilter, setStatusFilter] = useState<string>('all')
  const sub = useQuery({ queryKey: ['webhook-subscription', id], queryFn: () => api.get<WebhookSubscription>(`/v1/webhook-subscriptions/${id}`) })
  const deliveries = useQuery({
    queryKey: ['webhook-deliveries', id, statusFilter],
    queryFn: () => api.get<Page<WebhookDelivery>>(`/v1/webhook-subscriptions/${id}/deliveries`, { limit: 50, ...(statusFilter !== 'all' ? { status: statusFilter } : {}) }),
  })
  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: ['webhook-subscription', id] })
    await queryClient.invalidateQueries({ queryKey: ['webhook-deliveries', id] })
  }
  const key = useRef(crypto.randomUUID())
  const next = () => {
    const k = key.current
    key.current = crypto.randomUUID()
    return k
  }
  const status = useMutation({ mutationFn: (s: string) => api.patch<WebhookSubscription>(`/v1/webhook-subscriptions/${id}`, { status: s }, { ifMatch: sub.data!.version }), onSuccess: refresh })
  const rotate = useMutation({
    mutationFn: () => api.post<WebhookSubscription>(`/v1/webhook-subscriptions/${id}/secret-rotation`, {}, { idempotencyKey: next(), ifMatch: sub.data!.version }),
    onSuccess: async () => {
      setRotating(false)
      await refresh()
    },
  })
  const ping = useMutation({ mutationFn: () => api.post<WebhookDelivery>(`/v1/webhook-subscriptions/${id}/ping`, {}, { idempotencyKey: next() }), onSuccess: refresh })
  const retry = useMutation({ mutationFn: (d: string) => api.post<WebhookDelivery>(`/v1/webhook-deliveries/${d}/retry`, {}, { idempotencyKey: next() }), onSuccess: refresh })
  if (sub.isPending) return <Skeleton lines={6} label={t('common.loading')} />
  if (sub.error) return <ProblemAlert error={sub.error} />
  const s = sub.data
  return (
    <section aria-labelledby="webhook-subscription-title">
      <p>
        <Link to={`/settings/integrations/${s.client_id}`}>{t('webhooks.back')}</Link>
      </p>
      <h2 id="webhook-subscription-title">{t('webhooks.detail_title', { url: maskedUrl(s.url) })}</h2>
      <dl className={styles.summary}>
        <dt>{t('webhooks.col_url')}</dt>
        <dd>
          <code>{s.url}</code>
        </dd>
        <dt>{t('integrations.col_status')}</dt>
        <dd>
          {t('webhooks.status', { status: s.status })}
          {s.suspended_reason ? ` · ${t('webhooks.suspended_reason', { reason: s.suspended_reason })}` : ''}
        </dd>
        <dt>{t('webhooks.col_events')}</dt>
        <dd>{i18n.list(s.event_types)}</dd>
        <dt>{t('webhooks.col_last_success')}</dt>
        <dd>{s.last_success_at ? i18n.dateTime(s.last_success_at) : t('integrations.never')}</dd>
        {s.failing_since ? (
          <>
            <dt>{t('webhooks.failing_since')}</dt>
            <dd>{i18n.dateTime(s.failing_since)}</dd>
          </>
        ) : null}
        {s.previous_secret_expires_at ? (
          <>
            <dt>{t('webhooks.previous_secret')}</dt>
            <dd>{i18n.dateTime(s.previous_secret_expires_at)}</dd>
          </>
        ) : null}
      </dl>
      <ProblemAlert error={status.error ?? ping.error ?? retry.error} />
      {rotate.data?.secret ? <SecretNotice secret={rotate.data.secret} /> : null}
      <div className={ui.rowActions}>
        {nextStatuses(s.status).map((n) => (
          <Button key={n} className={ui.button} isDisabled={status.isPending} onPress={() => status.mutate(n)}>
            {t('webhooks.set_status', { status: n })}
          </Button>
        ))}
        {s.status !== 'archived' ? (
          <>
            <Button className={ui.button} onPress={() => setRotating(true)}>
              {t('webhooks.rotate')}
            </Button>
            <Button className={ui.button} isDisabled={ping.isPending} onPress={() => ping.mutate()}>
              {t('webhooks.ping')}
            </Button>
          </>
        ) : null}
      </div>
      <div role="status">{ping.isSuccess ? <p>{t('webhooks.ping_queued')}</p> : null}</div>
      <ConfirmDialog
        isOpen={rotating}
        onOpenChange={setRotating}
        title={t('webhooks.rotate_title')}
        text={t('webhooks.rotate_text')}
        action={t('webhooks.rotate')}
        pending={rotate.isPending}
        error={rotate.error}
        onConfirm={() => rotate.mutate()}
        onReload={() => void refresh()}
      />
      <div className={styles.block}>
        <h3 id="webhook-deliveries-title">{t('webhooks.deliveries_title')}</h3>
        <Select selectedKey={statusFilter} onSelectionChange={(k) => setStatusFilter(String(k))} className={ui.field}>
          <Label>{t('webhooks.filter_status')}</Label>
          <Button>
            <SelectValue />
          </Button>
          <Popover className={ui.popover}>
            <ListBox className={ui.listBox}>
              {['all', 'pending', 'retrying', 'succeeded', 'dead', 'skipped', 'closed'].map((v) => (
                <ListBoxItem key={v} id={v} className={ui.option}>
                  {v === 'all' ? t('webhooks.filter_all') : t('webhooks.delivery_status', { status: v })}
                </ListBoxItem>
              ))}
            </ListBox>
          </Popover>
        </Select>
        {deliveries.isPending ? (
          <Skeleton lines={3} label={t('common.loading')} />
        ) : deliveries.error ? (
          <ProblemAlert error={deliveries.error} />
        ) : !deliveries.data.items.length ? (
          <EmptyState text={t('webhooks.deliveries_empty')} />
        ) : (
          <div className={ui.tableContainer} role="region" aria-labelledby="webhook-deliveries-title" tabIndex={0}>
            <table className={ui.table}>
              <caption className="visually-hidden">{t('webhooks.deliveries_title')}</caption>
              <thead>
                <tr>
                  <th scope="col">{t('webhooks.col_event')}</th>
                  <th scope="col">{t('webhooks.col_created')}</th>
                  <th scope="col">{t('integrations.col_status')}</th>
                  <th scope="col">{t('webhooks.col_attempts')}</th>
                  <th scope="col">{t('webhooks.col_result')}</th>
                  <th scope="col">{t('webhooks.col_actions')}</th>
                </tr>
              </thead>
              <tbody>
                {deliveries.data.items.map((d) => (
                  <tr key={d.id}>
                    <th scope="row">
                      <code>{d.event_type}</code>
                    </th>
                    <td>{i18n.dateTime(d.created_at)}</td>
                    <td>
                      {t('webhooks.delivery_status', { status: d.status })}
                      {d.skip_reason ? ` · ${t('webhooks.skip_reason', { reason: d.skip_reason })}` : ''}
                    </td>
                    <td>{i18n.number(d.attempts)}</td>
                    <td>
                      {d.last_status_code !== null ? t('webhooks.http_code', { code: d.last_status_code }) : ''}
                      {d.last_error_code ? ` ${t('webhooks.error_code', { code: d.last_error_code })}` : ''}
                      {d.last_duration_ms !== null ? ` · ${t('webhooks.duration_ms', { ms: i18n.number(d.last_duration_ms) })}` : ''}
                    </td>
                    <td>
                      {canRetry(d, s) ? (
                        <Button className={ui.button} isDisabled={retry.isPending} aria-label={t('webhooks.retry_named', { event: d.event_type, date: i18n.dateTime(d.created_at) })} onPress={() => retry.mutate(d.id)}>
                          {t('webhooks.retry')}
                        </Button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  )
}
