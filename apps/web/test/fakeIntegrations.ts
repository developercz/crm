import type { IntegrationClient, WebhookDelivery, WebhookEventType, WebhookSubscription } from '../src/api/types'
import { apiProblem, forbidden } from './problem'
import { NOT_HANDLED } from './fakeImport'

// Integrační klienti a odběry webhooků v paměti pro testy obrazovek a ukázku (ADR-214 až ADR-219). Pravidla jako API
// zjednodušeně: necitlivá oprávnění operací pro integrace, adresa jen https na doménu z ukázkového allowlistu, typy
// událostí jen s oprávněním klienta, tajemství jen v odpovědi na založení a rotaci a opakování jen dead nebo doručených.

type Deps = { me: string; other: string; can(permission: string): boolean }

const ASSIGNABLE = ['crm:accounts:read', 'crm:accounts:write', 'crm:activities:read', 'crm:activities:write', 'crm:contacts:read', 'crm:contacts:write', 'crm:deals:read', 'crm:deals:write', 'crm:leads:read', 'crm:leads:write', 'crm:privacy:participate', 'crm:tasks:read', 'crm:tasks:write', 'crm:users:read', 'crm:webhooks:manage']
const ALLOWED_DOMAINS = ['hooks.zapier.com', 'n8n.firma.cz']
// Klient Marketing ukázky: účastník výmazu a vlastník polí spravovaných integrací (ADR-232, ADR-235).
export const MARKETING_CLIENT_ID = '1a7e0000-0000-4000-8000-0000000000aa'
const EVENT_TYPES: WebhookEventType[] = [
  ...['account.created', 'account.updated', 'account.archived'].map((type) => ({ type, version: 1, record_type: 'account' as const, permission: 'crm:accounts:read' })),
  ...['contact.created', 'contact.updated'].map((type) => ({ type, version: 1, record_type: 'contact' as const, permission: 'crm:contacts:read' })),
  ...['deal.created', 'deal.stage_changed'].map((type) => ({ type, version: 1, record_type: 'deal' as const, permission: 'crm:deals:read' })),
  // Události výmazu jen pro účastníky výmazu (ADR-232).
  ...['privacy.erasure_lock_acquired', 'privacy.erasure_completed'].map((type) => ({ type, version: 1, record_type: 'erasure_notice' as const, permission: 'crm:privacy:participate' })),
]

export function fakeIntegrations(deps: Deps) {
  let seq = 0
  const id = (prefix: string) => `${prefix}-0000-4000-8000-${String(++seq).padStart(12, '0')}`
  let secretSeq = 0
  const secret = () => `whsec_ukazka${String(++secretSeq).padStart(4, '0')}MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODk=`
  const client = (over: Partial<IntegrationClient>): IntegrationClient => ({
    id: id('1a7e0000'),
    name: 'Integrace',
    description: null,
    keycloak_client_id: 'integrace',
    status: 'active',
    permissions: [],
    data_scope: 'own',
    legal_entity_id: 'e0000000-0000-4000-8000-000000000001',
    owner_id: deps.me,
    quota_per_minute: null,
    quota_burst: null,
    daily_limit: null,
    erasure_participant: false,
    service_account_bound: true,
    last_used_at: '2026-12-27T15:20:00Z',
    suspended_at: null,
    suspended_by: null,
    created_by: deps.me,
    created_at: '2026-12-20T09:00:00Z',
    changed_by: null,
    changed_at: null,
    version: 1,
    ...over,
  })
  const clients: IntegrationClient[] = [
    client({ name: 'Zapier – marketing', keycloak_client_id: 'zapier-marketing', permissions: ['crm:accounts:read', 'crm:contacts:read', 'crm:webhooks:manage'], data_scope: 'all', quota_per_minute: 300 }),
    client({ name: 'n8n – fakturace', keycloak_client_id: 'n8n-fakturace', permissions: ['crm:accounts:read', 'crm:deals:read'], status: 'suspended', owner_id: deps.other, last_used_at: null, service_account_bound: false, suspended_at: '2026-12-26T10:00:00Z', suspended_by: deps.other }),
  ]
  const sub = (over: Partial<WebhookSubscription>): WebhookSubscription => ({
    id: id('5ab50000'),
    client_id: clients[0]!.id,
    url: 'https://hooks.zapier.com/hooks/catch/123/abcdef/',
    event_types: ['account.created'],
    status: 'active',
    suspended_reason: null,
    description: null,
    secret: null,
    secret_rotated_at: null,
    previous_secret_expires_at: null,
    failing_since: null,
    last_success_at: '2026-12-27T15:21:00Z',
    last_failure_at: null,
    created_by: deps.me,
    created_at: '2026-12-21T10:00:00Z',
    changed_at: null,
    version: 1,
    ...over,
  })
  const subs: WebhookSubscription[] = [
    sub({ event_types: ['account.created', 'contact.created'] }),
    sub({ url: 'https://n8n.firma.cz/webhook/crm-obchody', event_types: ['account.updated'], status: 'suspended', suspended_reason: 'failing', failing_since: '2026-12-26T08:00:00Z', last_success_at: '2026-12-26T07:59:00Z', last_failure_at: '2026-12-27T08:00:00Z' }),
  ]
  const delivery = (over: Partial<WebhookDelivery>): WebhookDelivery => ({
    id: id('de1e0000'),
    subscription_id: subs[0]!.id,
    event_id: id('e7e70000'),
    event_type: 'account.created',
    event_version: 1,
    aggregate_type: 'account',
    aggregate_id: id('acc00000'),
    occurred_at: '2026-12-27T15:20:59Z',
    ping: false,
    status: 'succeeded',
    skip_reason: null,
    attempts: 1,
    next_attempt_at: null,
    last_status_code: 200,
    last_error_code: null,
    last_duration_ms: 142,
    delivered_at: '2026-12-27T15:21:00Z',
    created_at: '2026-12-27T15:21:00Z',
    ...over,
  })
  const deliveries: WebhookDelivery[] = [
    delivery({}),
    delivery({ status: 'dead', attempts: 12, last_status_code: 503, last_error_code: 'http_5xx', last_duration_ms: 2010, delivered_at: null, created_at: '2026-12-24T09:00:00Z' }),
    delivery({ status: 'skipped', skip_reason: 'out_of_scope', attempts: 0, last_status_code: null, last_duration_ms: null, delivered_at: null, created_at: '2026-12-23T09:00:00Z' }),
    delivery({ subscription_id: subs[1]!.id, event_type: 'account.updated', status: 'retrying', attempts: 4, last_status_code: null, last_error_code: 'timeout', last_duration_ms: 10000, delivered_at: null, next_attempt_at: '2026-12-27T16:00:00Z' }),
  ]
  // Klient Marketing až po odběrech a doručeních, aby se neposunula id ukázky, na která odkazují testy.
  clients.push(client({ id: MARKETING_CLIENT_ID, name: 'Marketing', keycloak_client_id: 'marketing', permissions: ['crm:activities:read', 'crm:contacts:read', 'crm:leads:read', 'crm:privacy:participate', 'crm:webhooks:manage'], data_scope: 'all', erasure_participant: true }))
  const need = () => {
    if (!deps.can('crm:integrations:manage')) throw forbidden('crm:integrations:manage')
  }
  const findClient = (cid: string) => {
    const c = clients.find((x) => x.id === cid)
    if (!c) throw apiProblem(404, 'not-found')
    return c
  }
  const findSub = (sid: string) => {
    const s = subs.find((x) => x.id === sid)
    if (!s) throw apiProblem(404, 'not-found')
    return s
  }
  const badPermissions = (perms: string[]) => perms.filter((p) => !ASSIGNABLE.includes(p))
  // Účastník výmazu potřebuje crm:privacy:participate jako v API (ADR-232).
  const checkParticipant = (participant: boolean, perms: string[]) => {
    if (participant && !perms.includes('crm:privacy:participate')) throw apiProblem(422, 'validation', undefined, [{ field: 'erasure_participant', key: 'api.integrations.ucastnik_bez_opravneni', params: { permission: 'crm:privacy:participate' } }])
  }
  const checkUrl = (url: string) => {
    let u: URL
    try {
      u = new URL(url)
    } catch {
      throw apiProblem(422, 'validation', undefined, [{ field: 'url', key: 'api.webhooks.adresa_invalid_url' }])
    }
    if (u.protocol !== 'https:') throw apiProblem(422, 'validation', undefined, [{ field: 'url', key: 'api.webhooks.adresa_scheme_not_https' }])
    if (!ALLOWED_DOMAINS.includes(u.hostname)) throw apiProblem(422, 'validation', undefined, [{ field: 'url', key: 'api.webhooks.adresa_domain_not_allowed' }])
  }
  const clone = <T,>(v: T): T => structuredClone(v)

  return {
    clients,
    subs,
    deliveries,
    get(path: string, query?: Record<string, unknown>): unknown {
      if (path === '/v1/settings/integration-clients') {
        need()
        return { items: clone(clients).sort((a, b) => a.name.localeCompare(b.name)), assignable_permissions: ASSIGNABLE }
      }
      const usage = /^\/v1\/settings\/integration-clients\/([^/]+)\/usage$/.exec(path)
      if (usage) {
        need()
        const c = findClient(usage[1]!)
        const days = Number(query?.days ?? 7)
        return {
          client_id: c.id,
          quota: { per_minute: c.quota_per_minute ?? 600, burst: c.quota_burst ?? 120, daily_limit: c.daily_limit ?? 100000 },
          days: Array.from({ length: days }, (_, i) => ({ day: `2026-12-${String(27 - i).padStart(2, '0')}`, requests: i === 0 ? 1240 : 980 - i * 40 })),
        }
      }
      const one = /^\/v1\/settings\/integration-clients\/([^/]+)$/.exec(path)
      if (one) {
        need()
        return clone(findClient(one[1]!))
      }
      if (path === '/v1/webhook-event-types') return { items: EVENT_TYPES }
      if (path === '/v1/webhook-subscriptions') {
        need()
        return { items: clone(subs.filter((s) => !query?.client_id || s.client_id === query.client_id)) }
      }
      const list = /^\/v1\/webhook-subscriptions\/([^/]+)\/deliveries$/.exec(path)
      if (list) {
        need()
        findSub(list[1]!)
        return { items: clone(deliveries.filter((d) => d.subscription_id === list[1] && (!query?.status || d.status === query.status))).sort((a, b) => b.created_at.localeCompare(a.created_at)), next_cursor: null }
      }
      const s = /^\/v1\/webhook-subscriptions\/([^/]+)$/.exec(path)
      if (s) {
        need()
        return clone(findSub(s[1]!))
      }
      return NOT_HANDLED
    },
    post(path: string, body: Record<string, unknown>, o: { ifMatch?: number }): unknown {
      if (path === '/v1/settings/integration-clients') {
        need()
        const bad = badPermissions(body.permissions as string[])
        if (bad.length) throw apiProblem(422, 'validation', undefined, [{ field: 'permissions', key: 'api.integrations.opravneni_neprirazitelna', params: { permissions: bad } }])
        if (!body.owner_id) throw apiProblem(422, 'validation', undefined, [{ field: 'owner_id', key: 'api.schema.required', params: { missingProperty: 'owner_id' } }])
        if (clients.some((c) => c.keycloak_client_id === body.keycloak_client_id)) throw apiProblem(409, 'conflict', { key: 'api.integrations.klient_existuje' })
        checkParticipant(body.erasure_participant === true, body.permissions as string[])
        const c = client({ name: body.name as string, keycloak_client_id: body.keycloak_client_id as string, description: (body.description as string | null) ?? null, permissions: [...(body.permissions as string[])].sort(), data_scope: body.data_scope as IntegrationClient['data_scope'], owner_id: body.owner_id as string, erasure_participant: body.erasure_participant === true, last_used_at: null, service_account_bound: false })
        clients.push(c)
        return clone(c)
      }
      if (path === '/v1/webhook-subscriptions') {
        need()
        const c = findClient(body.client_id as string)
        checkUrl(body.url as string)
        const types = body.event_types as string[]
        const denied = types.filter((t) => !c.permissions.includes(EVENT_TYPES.find((e) => e.type === t)?.permission ?? '-'))
        if (denied.length) throw apiProblem(422, 'validation', undefined, [{ field: 'event_types', key: 'api.webhooks.typ_bez_opravneni', params: { types: denied } }])
        const notParticipant = c.erasure_participant ? [] : types.filter((t) => EVENT_TYPES.find((e) => e.type === t)?.record_type === 'erasure_notice')
        if (notParticipant.length) throw apiProblem(422, 'validation', undefined, [{ field: 'event_types', key: 'api.webhooks.typ_jen_pro_ucastnika_vymazu', params: { types: notParticipant } }])
        const s = sub({ client_id: c.id, url: body.url as string, event_types: [...types].sort(), description: (body.description as string | null) ?? null, last_success_at: null, created_at: '2026-12-27T16:00:00Z' })
        subs.push(s)
        return { ...clone(s), secret: secret() }
      }
      const rot = /^\/v1\/webhook-subscriptions\/([^/]+)\/secret-rotation$/.exec(path)
      if (rot) {
        need()
        const s = findSub(rot[1]!)
        if (o.ifMatch !== s.version) throw apiProblem(412, 'precondition-failed')
        Object.assign(s, { secret_rotated_at: '2026-12-27T16:05:00Z', previous_secret_expires_at: '2026-12-28T16:05:00Z', version: s.version + 1 })
        return { ...clone(s), secret: secret() }
      }
      const ping = /^\/v1\/webhook-subscriptions\/([^/]+)\/ping$/.exec(path)
      if (ping) {
        need()
        const s = findSub(ping[1]!)
        if (s.status === 'archived') throw apiProblem(409, 'conflict', { key: 'api.webhooks.odber_archivovan' })
        const d = delivery({ subscription_id: s.id, event_id: null, event_type: 'webhook.ping', aggregate_type: null, aggregate_id: null, ping: true, status: 'pending', attempts: 0, last_status_code: null, last_duration_ms: null, delivered_at: null, created_at: '2026-12-27T16:10:00Z' })
        deliveries.push(d)
        return clone(d)
      }
      const retry = /^\/v1\/webhook-deliveries\/([^/]+)\/retry$/.exec(path)
      if (retry) {
        need()
        const d = deliveries.find((x) => x.id === retry[1])
        if (!d) throw apiProblem(404, 'not-found')
        if (!['dead', 'succeeded'].includes(d.status)) throw apiProblem(409, 'conflict', { key: 'api.webhooks.doruceni_nejde_opakovat' })
        Object.assign(d, { status: 'pending', attempts: 0, next_attempt_at: '2026-12-27T16:11:00Z' })
        return clone(d)
      }
      return NOT_HANDLED
    },
    patch(path: string, body: Record<string, unknown>, o: { ifMatch: number }): unknown {
      const c = /^\/v1\/settings\/integration-clients\/([^/]+)$/.exec(path)
      if (c) {
        need()
        const x = findClient(c[1]!)
        if (o.ifMatch !== x.version) throw apiProblem(412, 'precondition-failed')
        if (body.permissions) {
          const bad = badPermissions(body.permissions as string[])
          if (bad.length) throw apiProblem(422, 'validation', undefined, [{ field: 'permissions', key: 'api.integrations.opravneni_neprirazitelna', params: { permissions: bad } }])
        }
        for (const k of ['quota_per_minute', 'quota_burst', 'daily_limit'] as const) {
          if (typeof body[k] === 'string') throw apiProblem(422, 'validation', undefined, [{ field: k, key: 'api.schema.type', params: { type: 'integer,null' } }])
        }
        checkParticipant((body.erasure_participant as boolean | undefined) ?? x.erasure_participant, (body.permissions as string[] | undefined) ?? x.permissions)
        // Pozastavení zapíše, kdo a kdy klienta pozastavil, aktivace ho vymaže (ADR-257).
        const suspension = body.status === 'suspended' && x.status !== 'suspended' ? { suspended_at: '2026-12-27T16:20:00Z', suspended_by: deps.me } : body.status === 'active' ? { suspended_at: null, suspended_by: null } : {}
        Object.assign(x, body, suspension, { version: x.version + 1, changed_by: deps.me, changed_at: '2026-12-27T16:20:00Z' })
        return clone(x)
      }
      const s = /^\/v1\/webhook-subscriptions\/([^/]+)$/.exec(path)
      if (s) {
        need()
        const x = findSub(s[1]!)
        if (o.ifMatch !== x.version) throw apiProblem(412, 'precondition-failed')
        if (x.status === 'archived') throw apiProblem(409, 'conflict', { key: 'api.webhooks.odber_archivovan' })
        Object.assign(x, body, body.status === 'active' ? { suspended_reason: null, failing_since: null } : {}, { version: x.version + 1 })
        return clone(x)
      }
      return NOT_HANDLED
    },
  }
}
