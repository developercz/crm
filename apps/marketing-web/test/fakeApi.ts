import messages from '../../../i18n/marketing/cs-CZ.json'
import { ApiError, type Api, type Query, type Schemas } from '../src/api/client'

// Testovací API v paměti pro ukázku bez backendu a testy webu. Chyby skládá jen z katalogu textů jako API (ADR-110).
type Data = {
  user: Schemas['CurrentUser']
  subscribers: Schemas['SubscriberDetail'][]
  purposes: Schemas['Purpose'][]
  forms: Schemas['Form'][]
  suppressions: Schemas['Suppression'][]
  origins: Schemas['AllowedOrigin'][]
  policies: Schemas['Policies']
  catalogs: Record<'contact' | 'lead', Schemas['CrmFieldCatalog']>
  mappings: Schemas['CrmFieldMapping'][]
  previews: Schemas['MappingPreview'][]
  recalculations: Schemas['AttributeRecalculation'][]
  erasureRequests: Schemas['ErasureRequest'][]
}

const ALL = ['mk:subscribers:read', 'mk:consents:read', 'mk:consents:withdraw', 'mk:purposes:read', 'mk:purposes:write', 'mk:forms:read', 'mk:forms:write', 'mk:suppressions:read', 'mk:suppressions:write', 'mk:suppressions:remove', 'mk:settings:read', 'mk:settings:admin', 'mk:audit:read', 'mk:mappings:read', 'mk:mappings:write', 'mk:privacy:read', 'mk:privacy:request', 'mk:privacy:approve']
const ANALYST = ['mk:subscribers:read', 'mk:consents:read', 'mk:purposes:read', 'mk:forms:read', 'mk:suppressions:read', 'mk:settings:read', 'mk:mappings:read']
const OTHER_ADMIN = '0b000000-0000-4000-8000-000000000002'
const field = (key: string, over: Partial<Schemas['CrmField']> = {}): Schemas['CrmField'] => ({ key, source: key.startsWith('custom.') ? 'custom' : 'standard', crm_type: 'string', custom_type: null, label: null, label_translations: {}, personal: false, archived: false, mappable: true, not_mappable_reason: null, target_types: ['string', 'number', 'boolean', 'date', 'datetime'], ...over })
const text = (key: string) => (messages as Record<string, string>)[key]!

const problem = (status: number, slug: string, errors?: { field: string; message: string }[], detail?: string) => new ApiError(status, { type: `https://marketing.example.cz/problems/${slug}`, title: text(`api.problem.${slug.replaceAll('-', '_')}`), status, ...(errors ? { errors } : {}), ...(detail ? { detail } : {}) })

let seq = 100
const id = () => `9a000000-0000-4000-8000-${String(seq++).padStart(12, '0')}`
const now = () => new Date('2026-12-29T09:30:00Z').toISOString()

export function sampleData(role: 'admin' | 'analyst' = 'admin'): Data {
  const newsletter: Schemas['Purpose'] = { id: '9b000000-0000-4000-8000-000000000001', key: 'newsletter', type: 'marketing', legal_basis: 'consent', status: 'active', current_version: 2, texts: { 'cs-CZ': { label: 'Newsletter', description: 'Novinky a tipy jednou měsíčně.' } }, created_at: '2026-12-01T08:00:00Z', version: 3 }
  const tracking: Schemas['Purpose'] = { id: '9b000000-0000-4000-8000-000000000002', key: 'tracking', type: 'tracking', legal_basis: 'consent', status: 'active', current_version: 1, texts: { 'cs-CZ': { label: 'Měření otevření a kliků', description: 'Pomůže nám poznat, co vás zajímá.' } }, created_at: '2026-12-01T08:00:00Z', version: 1 }
  const sub = (n: number, email: string | null, over: Partial<Schemas['SubscriberDetail']> = {}): Schemas['SubscriberDetail'] => ({
    id: `9c000000-0000-4000-8000-00000000000${n}`,
    email,
    locale: 'cs-CZ',
    status: email ? 'active' : 'erased',
    locked: false,
    crm_contact_id: null,
    crm_lead_id: null,
    source: 'form',
    confirmed_at: email ? '2026-12-20T10:00:00Z' : null,
    suppressed: false,
    created_at: '2026-12-20T09:55:00Z',
    updated_at: '2026-12-20T10:00:00Z',
    version: 2,
    consents: email
      ? [
          { purpose_id: newsletter.id, purpose_key: 'newsletter', state: 'granted', purpose_version: 2, changed_at: '2026-12-20T10:00:00Z' },
          { purpose_id: tracking.id, purpose_key: 'tracking', state: 'none', purpose_version: null, changed_at: null },
        ]
      : [],
    evidence: email
      ? [
          { id: id(), purpose_key: 'newsletter', action: 'grant', state_after: 'granted', purpose_version: 2, locale: 'cs-CZ', channel: 'double_opt_in', form_id: null, doi_confirmed_at: '2026-12-20T10:00:00Z', occurred_at: '2026-12-20T10:00:00Z' },
          { id: id(), purpose_key: 'newsletter', action: 'request', state_after: 'pending', purpose_version: 2, locale: 'cs-CZ', channel: 'form', form_id: null, doi_confirmed_at: null, occurred_at: '2026-12-20T09:55:00Z' },
        ]
      : [],
    attributes: [],
    erasure_request_id: null,
    ...over,
  })
  return {
    user: { id: '0b000000-0000-4000-8000-000000000001', display_name: role === 'admin' ? 'Marie Marketingová' : 'Adam Analytik', roles: [role], permissions: role === 'admin' ? ALL : ANALYST, tenant: { id: '7e000000-0000-4000-8000-000000000001', name: 'Výchozí tenant', default_locale: 'cs-CZ', time_zone: 'Europe/Prague' } },
    subscribers: [
      sub(1, 'jana.novakova@example.com'),
      sub(2, 'petr.svoboda@example.com', {
        crm_contact_id: '9d000000-0000-4000-8000-000000000001',
        source: 'crm',
        locked: true,
        attributes: [
          { key: 'segment', type: 'string', value: 'Velkoobchod', source_entity: 'contact', updated_at: '2026-12-28T10:00:00Z' },
          { key: 'obrat', type: 'number', value: 125000, source_entity: 'contact', updated_at: '2026-12-28T10:00:00Z' },
        ],
      }),
      sub(3, null),
      sub(4, 'eva.kralova@example.com', { locked: true, erasure_request_id: '9a200000-0000-4000-8000-000000000001' }),
    ],
    purposes: [newsletter, tracking],
    forms: [{ id: '9e000000-0000-4000-8000-000000000001', name: 'Patička webu', status: 'active', locale: 'cs-CZ', purpose_ids: [newsletter.id, tracking.id], fields: ['first_name'], allowed_origins: ['https://www.example.com'], allow_without_script: true, form_key: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBB', created_at: '2026-12-02T08:00:00Z', updated_at: '2026-12-10T08:00:00Z', version: 2 }],
    suppressions: [
      { id: '9f000000-0000-4000-8000-000000000001', reason: 'complaint', subscriber_id: null, email: null, created_at: '2026-12-15T08:00:00Z', created_by: null },
      { id: '9f000000-0000-4000-8000-000000000002', reason: 'manual', subscriber_id: '9c000000-0000-4000-8000-000000000001', email: 'jana.novakova@example.com', created_at: '2026-12-16T08:00:00Z', created_by: '0b000000-0000-4000-8000-000000000001' },
    ],
    origins: [{ id: '9a100000-0000-4000-8000-000000000001', origin: 'https://www.example.com', created_at: '2026-12-01T08:00:00Z' }],
    policies: {
      values: { double_opt_in_ttl_hours: 72, double_opt_in_max_per_address_per_day: 3, pending_subscriber_retention_days: 7, form_min_fill_seconds: 3, form_token_ttl_seconds: 7200, form_pow_difficulty: 16, form_quota_per_minute: 120, form_quota_per_ip_per_minute: 10, unsubscribe_quota_per_ip_per_minute: 120, crm_reconciliation_interval_hours: 24, crm_sync_page_size: 100, outbox_retry_base_seconds: 30, outbox_retry_max_seconds: 21600, outbox_max_attempts: 15, soft_bounce_suppress_after: 5, crm_field_catalog_refresh_hours: 24, crm_field_mappings_max_active: 50, crm_mapping_preview_sample_size: 50, crm_mapping_previews_per_day: 20, crm_attribute_recalculations_per_day: 2, erasure_request_due_days: 30 },
      defaults: { double_opt_in_ttl_hours: 72, double_opt_in_max_per_address_per_day: 3, pending_subscriber_retention_days: 7, form_min_fill_seconds: 3, form_token_ttl_seconds: 7200, form_pow_difficulty: 16, form_quota_per_minute: 120, form_quota_per_ip_per_minute: 10, unsubscribe_quota_per_ip_per_minute: 120, crm_reconciliation_interval_hours: 24, crm_sync_page_size: 100, outbox_retry_base_seconds: 30, outbox_retry_max_seconds: 21600, outbox_max_attempts: 15, soft_bounce_suppress_after: 5, crm_field_catalog_refresh_hours: 24, crm_field_mappings_max_active: 50, crm_mapping_preview_sample_size: 50, crm_mapping_previews_per_day: 20, crm_attribute_recalculations_per_day: 2, erasure_request_due_days: 30 },
      version: 1,
    },
    catalogs: {
      contact: {
        entity: 'contact',
        fetched_at: '2026-12-30T08:00:00Z',
        error_code: null,
        refresh_pending: false,
        fields: [
          field('first_name', { personal: true }),
          field('email', { personal: true, mappable: false, not_mappable_reason: 'subscriber_address', target_types: [] }),
          field('status', { crm_type: 'enum', target_types: ['string'] }),
          field('custom.segment', { crm_type: 'enum', custom_type: 'picklist', label: 'Segment', target_types: ['string'] }),
          field('custom.obrat', { crm_type: 'money', custom_type: 'money', label: 'Roční obrat', target_types: ['number'] }),
          field('custom.poznamka', { custom_type: 'long_text', label: 'Poznámka', personal: true, mappable: false, not_mappable_reason: 'free_text', target_types: [] }),
        ],
      },
      lead: { entity: 'lead', fetched_at: null, error_code: 'crm_503', refresh_pending: false, fields: [] },
    },
    mappings: [
      { id: '9a300000-0000-4000-8000-000000000001', crm_entity: 'contact', crm_field: 'custom.segment', attribute_key: 'segment', attribute_type: 'string', currency: null, label: 'Segment', purposes: ['segmentation'], personal: false, status: 'active', warnings: { records: 0, by_code: {} }, created_by: '0b000000-0000-4000-8000-000000000001', created_at: '2026-12-28T08:00:00Z', updated_at: '2026-12-28T08:00:00Z', version: 1 },
      { id: '9a300000-0000-4000-8000-000000000002', crm_entity: 'contact', crm_field: 'custom.obrat', attribute_key: 'obrat', attribute_type: 'number', currency: 'CZK', label: 'Roční obrat', purposes: ['segmentation', 'personalization'], personal: false, status: 'active', warnings: { records: 2, by_code: { other_currency: 2 } }, created_by: '0b000000-0000-4000-8000-000000000001', created_at: '2026-12-28T08:05:00Z', updated_at: '2026-12-28T08:05:00Z', version: 1 },
    ],
    previews: [],
    recalculations: [{ id: '9a400000-0000-4000-8000-000000000001', state: 'done', records: 240, subscribers: 180, accepted: 350, rejected: 2, removed: 0, error_code: null, requested_by: '0b000000-0000-4000-8000-000000000001', created_at: '2026-12-28T09:00:00Z', started_at: '2026-12-28T09:00:05Z', finished_at: '2026-12-28T09:02:00Z' }],
    erasureRequests: [
      { id: '9a200000-0000-4000-8000-000000000001', subscriber_id: '9c000000-0000-4000-8000-000000000004', email: 'eva.kralova@example.com', state: 'pending', reason_code: 'subject_request', requested_by: OTHER_ADMIN, requested_at: '2026-12-29T08:00:00Z', due_at: '2027-01-28T08:00:00Z', overdue: false, decided_by: null, decided_at: null, rejection_code: null, counts: null, version: 1 },
      { id: '9a200000-0000-4000-8000-000000000002', subscriber_id: '9c000000-0000-4000-8000-000000000003', email: null, state: 'completed', reason_code: 'objection', requested_by: '0b000000-0000-4000-8000-000000000001', requested_at: '2026-12-10T08:00:00Z', due_at: '2027-01-09T08:00:00Z', overdue: false, decided_by: OTHER_ADMIN, decided_at: '2026-12-11T08:00:00Z', rejection_code: null, counts: { subscribers: 1, consent_states: 2, doi_requests: 0, attributes: 0 }, version: 2 },
    ],
  }
}

const embedOf = (f: Schemas['Form']): Schemas['FormEmbed'] => ({
  form_key: f.form_key,
  hosted_url: `https://forms.example.cz/v1/public/forms/${f.form_key}`,
  html: `<form method="post" action="https://forms.example.cz/v1/public/forms/${f.form_key}/submissions" data-mk-form="${f.form_key}">…</form>`,
  script: '<script src="https://forms.example.cz/v1/public/embed.js" async></script>',
})

export function fakeApi(opts: { role?: 'admin' | 'analyst' } = {}) {
  const data = sampleData(opts.role ?? 'admin')
  const calls: { method: string; path: string; body?: unknown }[] = []
  const can = (p: string) => data.user.permissions.includes(p)
  const need = (p: string) => {
    if (!can(p)) throw problem(403, 'forbidden')
  }
  const clone = <T>(v: T): T => structuredClone(v)
  const api: Api = {
    async get<T>(path: string, query: Query = {}): Promise<T> {
      calls.push({ method: 'GET', path })
      if (path === '/v1/me') return clone(data.user) as T
      if (path.startsWith('/v1/i18n/messages/')) return { locale: 'cs-CZ', messages } as T
      if (path === '/v1/subscribers') {
        need('mk:subscribers:read')
        const email = typeof query.email === 'string' ? query.email.toLowerCase() : ''
        const items = data.subscribers.filter((s) => !email || s.email === email).map(({ consents: _c, evidence: _e, ...s }) => s)
        return { items, next_cursor: null } as T
      }
      const sub = /^\/v1\/subscribers\/([^/]+)$/.exec(path)
      if (sub) {
        const s = data.subscribers.find((x) => x.id === sub[1])
        if (!s) throw problem(404, 'not-found')
        return clone(s) as T
      }
      if (path === '/v1/consent-purposes') return { items: clone(data.purposes) } as T
      if (path === '/v1/forms') return { items: clone(data.forms) } as T
      const form = /^\/v1\/forms\/([^/]+)(\/embed)?$/.exec(path)
      if (form) {
        const f = data.forms.find((x) => x.id === form[1])
        if (!f) throw problem(404, 'not-found')
        return (form[2] ? embedOf(f) : clone(f)) as T
      }
      if (path === '/v1/suppressions') return { items: clone(data.suppressions), next_cursor: null } as T
      if (path === '/v1/settings/allowed-origins') return { items: clone(data.origins) } as T
      if (path === '/v1/settings/policies') return clone(data.policies) as T
      const catalog = /^\/v1\/crm-fields\/(contact|lead)$/.exec(path)
      if (catalog) {
        need('mk:mappings:read')
        return clone(data.catalogs[catalog[1] as 'contact']) as T
      }
      if (path === '/v1/crm-field-mappings') {
        need('mk:mappings:read')
        return { items: clone(data.mappings) } as T
      }
      const preview = /^\/v1\/crm-mapping-previews\/([^/]+)$/.exec(path)
      if (preview) {
        const p = data.previews.find((x) => x.id === preview[1])
        if (!p) throw problem(404, 'not-found')
        // Náhled počítá worker, testovací API ho dokončí při prvním čtení.
        Object.assign(p, { state: 'done', sampled: 50, accepted: 46, empty: 3, rejected: { records: 1, by_code: { other_currency: 1 } }, linked_subscribers: 180, finished_at: now() })
        return clone(p) as T
      }
      if (path === '/v1/crm-attribute-recalculations') {
        need('mk:mappings:read')
        for (const r of data.recalculations) if (r.state === 'queued') Object.assign(r, { state: 'done', records: 240, subscribers: 180, accepted: 352, rejected: 0, removed: 2, started_at: now(), finished_at: now() })
        return { items: clone(data.recalculations) } as T
      }
      if (path === '/v1/privacy/erasure-requests') {
        need('mk:privacy:read')
        return { items: clone(data.erasureRequests), next_cursor: null } as T
      }
      throw problem(404, 'not-found')
    },
    async post<T>(path: string, body: unknown, opts: { ifMatch?: number } = {}): Promise<T> {
      calls.push({ method: 'POST', path, body })
      const b = (body ?? {}) as Record<string, unknown>
      const refresh = /^\/v1\/crm-fields\/(contact|lead)\/refresh$/.exec(path)
      if (refresh) {
        need('mk:mappings:write')
        const c = data.catalogs[refresh[1] as 'contact']
        if (!c.fields.length) c.fields = [field('company_name', { personal: true }), field('custom.segment', { crm_type: 'enum', custom_type: 'picklist', label: 'Segment', target_types: ['string'] })]
        Object.assign(c, { fetched_at: now(), error_code: null, refresh_pending: false })
        return clone(c) as T
      }
      if (path === '/v1/crm-field-mappings') {
        need('mk:mappings:write')
        const entity = b.crm_entity as 'contact' | 'lead'
        const f = data.catalogs[entity].fields.find((x) => x.key === b.crm_field)
        if (!f) throw problem(422, 'validation', [{ field: 'crm_field', message: text('api.crm.pole_neexistuje').replace('{field}', String(b.crm_field)) }])
        if (f.personal && b.personal_data_acknowledged !== true) throw problem(422, 'validation', [{ field: 'personal_data_acknowledged', message: text('api.crm.osobni_udaj_potvrzeni') }])
        if (data.mappings.some((m) => m.status === 'active' && m.crm_entity === entity && m.crm_field === b.crm_field)) throw problem(409, 'conflict')
        const m: Schemas['CrmFieldMapping'] = { id: id(), crm_entity: entity, crm_field: String(b.crm_field), attribute_key: String(b.attribute_key), attribute_type: b.attribute_type as 'string', currency: (b.currency as string | undefined) ?? null, label: String(b.label), purposes: b.purposes as Schemas['MappingPurpose'][], personal: f.personal, status: 'active', warnings: { records: 0, by_code: {} }, created_by: data.user.id, created_at: now(), updated_at: now(), version: 1 }
        data.mappings.push(m)
        return clone(m) as T
      }
      if (path === '/v1/crm-mapping-previews') {
        need('mk:mappings:write')
        const p: Schemas['MappingPreview'] = { id: id(), crm_entity: b.crm_entity as 'contact', crm_field: String(b.crm_field), attribute_type: b.attribute_type as 'string', currency: (b.currency as string | undefined) ?? null, state: 'pending', sampled: 0, accepted: 0, empty: 0, rejected: { records: 0, by_code: {} }, linked_subscribers: 0, error_code: null, requested_by: data.user.id, created_at: now(), finished_at: null }
        data.previews.push(p)
        return clone(p) as T
      }
      if (path === '/v1/crm-attribute-recalculations') {
        need('mk:mappings:write')
        const r: Schemas['AttributeRecalculation'] = { id: id(), state: 'queued', records: 0, subscribers: 0, accepted: 0, rejected: 0, removed: 0, error_code: null, requested_by: data.user.id, created_at: now(), started_at: null, finished_at: null }
        data.recalculations.unshift(r)
        return clone(r) as T
      }
      if (path === '/v1/privacy/erasure-requests') {
        need('mk:privacy:request')
        const s = data.subscribers.find((x) => x.id === b.subscriber_id)
        if (!s) throw problem(404, 'not-found')
        if (s.crm_contact_id || s.crm_lead_id) throw problem(409, 'conflict', undefined, text('api.privacy.spravuje_crm'))
        const r: Schemas['ErasureRequest'] = { id: id(), subscriber_id: s.id, email: s.email, state: 'pending', reason_code: b.reason_code as 'subject_request', requested_by: data.user.id, requested_at: now(), due_at: '2027-01-28T09:30:00.000Z', overdue: false, decided_by: null, decided_at: null, rejection_code: null, counts: null, version: 1 }
        data.erasureRequests.unshift(r)
        Object.assign(s, { locked: true, erasure_request_id: r.id })
        return clone(r) as T
      }
      const decision = /^\/v1\/privacy\/erasure-requests\/([^/]+)\/(approval|rejection|withdrawal)$/.exec(path)
      if (decision) {
        const r = data.erasureRequests.find((x) => x.id === decision[1])
        if (!r) throw problem(404, 'not-found')
        if (r.version !== opts.ifMatch) throw problem(412, 'precondition-failed')
        if (decision[2] !== 'withdrawal' && r.requested_by === data.user.id) throw problem(403, 'forbidden', undefined, text('api.privacy.schvaluje_jina_osoba'))
        const s = data.subscribers.find((x) => x.id === r.subscriber_id)!
        const state = decision[2] === 'approval' ? 'completed' : decision[2] === 'rejection' ? 'rejected' : 'withdrawn'
        Object.assign(r, { state, decided_by: data.user.id, decided_at: now(), version: r.version + 1, rejection_code: state === 'rejected' ? b.rejection_code : null })
        if (state === 'completed') {
          Object.assign(r, { email: null, counts: { subscribers: 1, consent_states: 2, doi_requests: 0, attributes: 0 } })
          Object.assign(s, { email: null, status: 'erased', consents: [], evidence: [] })
        }
        Object.assign(s, { locked: false, erasure_request_id: null })
        return clone(r) as T
      }
      const withdraw = /^\/v1\/subscribers\/([^/]+)\/consents\/([^/]+)\/withdraw$/.exec(path)
      if (withdraw) {
        need('mk:consents:withdraw')
        const s = data.subscribers.find((x) => x.id === withdraw[1])!
        const c = s.consents.find((x) => x.purpose_key === withdraw[2])!
        c.state = 'withdrawn'
        c.changed_at = now()
        s.evidence.unshift({ id: id(), purpose_key: c.purpose_key, action: 'withdraw', state_after: 'withdrawn', purpose_version: c.purpose_version ?? 1, locale: 'cs-CZ', channel: 'admin', form_id: null, doi_confirmed_at: null, occurred_at: now() })
        return clone(s) as T
      }
      if (path === '/v1/consent-purposes') {
        need('mk:purposes:write')
        if (!/^[a-z][a-z0-9_]{1,39}$/.test(String(b.key))) throw problem(422, 'validation', [{ field: 'key', message: text('api.schema.pattern') }])
        if (data.purposes.some((p) => p.key === b.key)) throw problem(409, 'conflict')
        const p: Schemas['Purpose'] = { id: id(), key: String(b.key), type: b.type as 'marketing', legal_basis: b.legal_basis as 'consent', status: 'active', current_version: 1, texts: b.texts as Schemas['PurposeTexts'], created_at: now(), version: 1 }
        data.purposes.push(p)
        return clone(p) as T
      }
      if (path === '/v1/forms') {
        need('mk:forms:write')
        const purposeIds = (b.purpose_ids as string[]) ?? []
        if (!purposeIds.length) throw problem(422, 'validation', [{ field: 'purpose_ids', message: text('api.forms.chybi_ucel_obchodniho_sdeleni') }])
        const f: Schemas['Form'] = { id: id(), name: String(b.name), status: 'active', locale: String(b.locale), purpose_ids: purposeIds, fields: (b.fields as Schemas['FormField'][]) ?? [], allowed_origins: (b.allowed_origins as string[]) ?? [], allow_without_script: b.allow_without_script !== false, form_key: 'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC.DDDDDDDDDDDDDDDDDDDDDD', created_at: now(), updated_at: now(), version: 1 }
        data.forms.unshift(f)
        return clone(f) as T
      }
      if (path === '/v1/suppressions') {
        need('mk:suppressions:write')
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(b.email))) throw problem(422, 'validation', [{ field: 'email', message: text('api.forms.neplatna_adresa') }])
        const s: Schemas['Suppression'] = { id: id(), reason: 'manual', subscriber_id: null, email: null, created_at: now(), created_by: data.user.id }
        data.suppressions.unshift(s)
        return clone(s) as T
      }
      if (path === '/v1/settings/allowed-origins') {
        need('mk:settings:admin')
        if (!/^https:\/\/[a-z0-9.-]+(:[0-9]{1,5})?$/.test(String(b.origin))) throw problem(422, 'validation', [{ field: 'origin', message: text('api.schema.pattern') }])
        const o = { id: id(), origin: String(b.origin), created_at: now() }
        data.origins.push(o)
        return clone(o) as T
      }
      throw problem(404, 'not-found')
    },
    async patch<T>(path: string, body: unknown, opts: { ifMatch: number }): Promise<T> {
      calls.push({ method: 'PATCH', path, body })
      const b = body as Record<string, unknown>
      const purpose = /^\/v1\/consent-purposes\/([^/]+)$/.exec(path)
      if (purpose) {
        const p = data.purposes.find((x) => x.id === purpose[1])!
        if (p.version !== opts.ifMatch) throw problem(412, 'precondition-failed')
        if (b.texts && JSON.stringify(b.texts) !== JSON.stringify(p.texts)) {
          p.texts = b.texts as Schemas['PurposeTexts']
          p.current_version += 1
        }
        if (b.status) p.status = b.status as 'active'
        p.version += 1
        return clone(p) as T
      }
      const form = /^\/v1\/forms\/([^/]+)$/.exec(path)
      if (form) {
        const f = data.forms.find((x) => x.id === form[1])!
        if (f.version !== opts.ifMatch) throw problem(412, 'precondition-failed')
        Object.assign(f, b, { version: f.version + 1, updated_at: now() })
        return clone(f) as T
      }
      const mapping = /^\/v1\/crm-field-mappings\/([^/]+)$/.exec(path)
      if (mapping) {
        need('mk:mappings:write')
        const m = data.mappings.find((x) => x.id === mapping[1])!
        if (m.version !== opts.ifMatch) throw problem(412, 'precondition-failed')
        Object.assign(m, b, { version: m.version + 1, updated_at: now() })
        return clone(m) as T
      }
      if (path === '/v1/settings/policies') {
        need('mk:settings:admin')
        const values = b.values as Record<string, number>
        const bad = Object.entries(values).filter(([, v]) => !Number.isInteger(v))
        if (bad.length) throw problem(422, 'validation', bad.map(([k]) => ({ field: `values.${k}`, message: text('api.schema.type').replace('{type}', 'integer') })))
        Object.assign(data.policies.values, values)
        data.policies.version += 1
        return clone(data.policies) as T
      }
      throw problem(404, 'not-found')
    },
    async delete(path: string): Promise<void> {
      calls.push({ method: 'DELETE', path })
      const s = /^\/v1\/suppressions\/([^/]+)$/.exec(path)
      if (s) {
        need('mk:suppressions:remove')
        data.suppressions = data.suppressions.filter((x) => x.id !== s[1])
        return
      }
      const o = /^\/v1\/settings\/allowed-origins\/([^/]+)$/.exec(path)
      if (o) {
        data.origins = data.origins.filter((x) => x.id !== o[1])
        return
      }
      throw problem(404, 'not-found')
    },
  }
  return { api, data, calls }
}
