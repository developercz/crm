import messages from '../../../i18n/marketing/cs-CZ.json'
import { chooseLocale, DEFAULT_THEME, issueMessageKey, renderEmail, validateContent, type TemplateContent } from '@crm/email-templates'
import { checkCondition, DEFAULT_LIMITS, evaluate, personalValueFilters, type Condition } from '@crm/conditions'
import { zonedInput, zonedInstant } from '@crm/i18n-runtime'
import { ApiError, type Api, type Query, type Schemas } from '../src/api/client'
import { NOT_HANDLED, sampleSequences, sequencesApi, type SequenceData } from './fakeSequences'
import { sampleScoring, scoringApi, type ScoringData } from './fakeScoring'
import { NOTE_PROBLEM_KEYS, noteProblem, reasonsFor } from '../src/features/delivery/deliveryModel'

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
  templates: { summary: Schemas['TemplateSummary']; versions: { version: number; content: TemplateContent; created_at: string; pinned: boolean }[] }[]
  identity: Schemas['SenderIdentity']
  locales: Schemas['TemplateLocaleOption'][]
  segmentFields: Schemas['SegmentField'][]
  segments: Schemas['Segment'][]
  campaigns: Schemas['Campaign'][]
  templateAttributes: Schemas['TemplateAttribute'][]
  // Hodnoty polí segmentu odběratelů ukázky pro náhled počtu, jen v paměti.
  segmentValues: { id: string; locked: boolean; values: Record<string, unknown> }[]
  delivery: Schemas['DeliveryStatus']
  sequences: SequenceData
  scoring: ScoringData
  // Zápisy auditu ukázky s důvodem zastavení a obnovení (ADR-298).
  audit: { action: string; reason_code: string; note: string | null }[]
}

const ALL = ['mk:templates:read', 'mk:templates:write', 'mk:templates:preview_personal', 'mk:templates:test_send', 'mk:subscribers:read', 'mk:consents:read', 'mk:consents:withdraw', 'mk:purposes:read', 'mk:purposes:write', 'mk:forms:read', 'mk:forms:write', 'mk:suppressions:read', 'mk:suppressions:write', 'mk:suppressions:remove', 'mk:settings:read', 'mk:settings:admin', 'mk:audit:read', 'mk:mappings:read', 'mk:mappings:write', 'mk:privacy:read', 'mk:privacy:request', 'mk:privacy:approve', 'mk:segments:read', 'mk:segments:write', 'mk:campaigns:read', 'mk:campaigns:write', 'mk:campaigns:send', 'mk:delivery:read', 'mk:delivery:manage', 'mk:sequences:read', 'mk:sequences:write', 'mk:sequences:publish', 'mk:sequences:enroll', 'mk:sequences:runs_personal', 'mk:scoring:read', 'mk:scoring:write', 'mk:scoring:read_personal']
const ANALYST = ['mk:templates:read', 'mk:subscribers:read', 'mk:consents:read', 'mk:purposes:read', 'mk:forms:read', 'mk:suppressions:read', 'mk:settings:read', 'mk:mappings:read', 'mk:segments:read', 'mk:campaigns:read', 'mk:delivery:read', 'mk:sequences:read', 'mk:scoring:read']
const OTHER_ADMIN = '0b000000-0000-4000-8000-000000000002'
const field = (key: string, over: Partial<Schemas['CrmField']> = {}): Schemas['CrmField'] => ({ key, source: key.startsWith('custom.') ? 'custom' : 'standard', crm_type: 'string', custom_type: null, label: null, label_translations: {}, personal: false, archived: false, mappable: true, not_mappable_reason: null, target_types: ['string', 'number', 'boolean', 'date', 'datetime'], ...over })
const text = (key: string) => (messages as Record<string, string>)[key]!

const problem = (status: number, slug: string, errors?: { field: string; message: string }[], detail?: string) => new ApiError(status, { type: `https://marketing.example.cz/problems/${slug}`, title: text(`api.problem.${slug.replaceAll('-', '_')}`), status, ...(errors ? { errors } : {}), ...(detail ? { detail } : {}) })

let seq = 100
const id = () => `9a000000-0000-4000-8000-${String(seq++).padStart(12, '0')}`
const now = () => new Date('2026-12-29T09:30:00Z').toISOString()

// Politiky řad a stropů zpráv s výchozími hodnotami z kontraktu (ADR-300 až ADR-306).
const SEQUENCE_POLICIES = { sequence_max_steps: 50, sequences_max_active: 100, sequence_send_window: { weekdays: [1, 2, 3, 4, 5], start: '08:00', end: '18:00' }, subscriber_max_messages_per_day: 2, subscriber_max_messages_per_week: 5, sequence_crm_step_timeout_hours: 72, sequence_segment_check_minutes: 15, sequence_segment_batch_size: 500, crm_users_refresh_minutes: 60 }

// Politiky skórování s výchozími hodnotami z kontraktu (ADR-311).
const SCORING_POLICIES = { score_half_life_days: 90, mql_threshold: 50, score_open_max_points: 0, score_disqualified_action: 'reset_and_stop' as const, score_history_retention_days: 395, score_crm_sync_min_delta: 10, scoring_landing_domains: [] as string[], scoring_rules_max_active: 50, score_recalculations_per_day: 1, handover_blocked_retry_hours: 24, crm_score_fields: { contact: { score: 'marketing_score', status: 'marketing_status' }, lead: { score: 'marketing_score', status: 'marketing_status' } } }

// Politiky doručení s výchozími hodnotami z kontraktu (ADR-278).
const DELIVERY_POLICIES = { ...SEQUENCE_POLICIES, ...SCORING_POLICIES, warmup_daily_limits: [500, 1000, 2000, 5000, 10000], warmup_slowdown_percent: 50, reputation_window_hours: 24, reputation_min_sample: 100, bulk_bounce_rate_slow_percent: 2, bulk_bounce_rate_pause_percent: 5, bulk_complaint_rate_slow_percent: 0.1, bulk_complaint_rate_pause_percent: 0.3, queue_retention_days: 30, delivery_retention_days: 90 }

// Scénáře stavu doručení pro ukázku a testy: běží s malým vzorkem, zpomaleno pro odrazy, zastaveno pro stížnosti a
// blokováno po obnově ze zálohy na začátku nahřívání bez vyhodnocení.
export type DeliveryScenario = 'active' | 'slowed' | 'paused' | 'blocked'

export function sampleDelivery(scenario: DeliveryScenario = 'active'): Schemas['DeliveryStatus'] {
  const domains = (bulkMailFrom: 'verified' | 'pending'): Schemas['DeliveryStatus']['sender_domains'] => [
    { stream: 'transactional', domain: 'info.example.com', verified: true, dkim: 'verified', mail_from: 'verified', error_code: null, checked_at: '2026-12-29T09:00:00Z' },
    { stream: 'bulk', domain: 'news.example.com', verified: true, dkim: 'verified', mail_from: bulkMailFrom, error_code: bulkMailFrom === 'pending' ? 'mail_from_pending' : null, checked_at: '2026-12-29T09:00:00Z' },
  ]
  const rep = (sample: number, bounce: number | null, complaint: number | null) => ({ window_hours: 24, sample, bounce_rate: bounce, complaint_rate: complaint, evaluated_at: bounce === null ? null : '2026-12-29T09:29:00Z' })
  const base = { sending_gate: 'open' as const, provider: 'ses' as const, transactional: { queued: 2, uncertain: 0, sent_today: 37 }, sender_domains: domains('verified') }
  if (scenario === 'slowed') return { ...base, sender_domains: domains('pending'), bulk: { state: 'slowed', reason: 'bounce_rate', warmup_day: 2, started_on: '2026-12-22', daily_limit: 1000, queued: 5400, uncertain: 3, sent_today: 1000, reputation: rep(1250, 2.4, 0.05) }, version: 4 }
  if (scenario === 'paused') return { ...base, bulk: { state: 'paused', reason: 'complaint_rate', warmup_day: 3, started_on: '2026-12-20', daily_limit: 2500, queued: 12800, uncertain: 1, sent_today: 610, reputation: rep(940, 1.1, 0.32) }, version: 7 }
  if (scenario === 'blocked') return { ...base, sending_gate: 'blocked_restore', transactional: { queued: 14, uncertain: 0, sent_today: 0 }, bulk: { state: 'active', reason: null, warmup_day: 0, started_on: null, daily_limit: 500, queued: 830, uncertain: 0, sent_today: 0, reputation: rep(0, null, null) }, version: 1 }
  return { ...base, bulk: { state: 'active', reason: null, warmup_day: 3, started_on: '2026-12-22', daily_limit: 5000, queued: 3160, uncertain: 0, sent_today: 1840, reputation: rep(60, 3.3, 0) }, version: 2 }
}

export function sampleData(role: 'admin' | 'analyst' = 'admin', delivery: DeliveryScenario = 'active'): Data {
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
      sub(4, 'eva.kralova@example.com', { locked: true, erasure_request_id: '9a250000-0000-4000-8000-000000000001' }),
    ],
    purposes: [newsletter, tracking],
    forms: [{ id: '9e000000-0000-4000-8000-000000000001', name: 'Patička webu', status: 'active', locale: 'cs-CZ', purpose_ids: [newsletter.id, tracking.id], fields: ['first_name'], allowed_origins: ['https://www.example.com'], allow_without_script: true, form_key: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBB', created_at: '2026-12-02T08:00:00Z', updated_at: '2026-12-10T08:00:00Z', version: 2 }],
    suppressions: [
      { id: '9f000000-0000-4000-8000-000000000001', reason: 'complaint', subscriber_id: null, email: null, created_at: '2026-12-15T08:00:00Z', created_by: null },
      { id: '9f000000-0000-4000-8000-000000000002', reason: 'manual', subscriber_id: '9c000000-0000-4000-8000-000000000001', email: 'jana.novakova@example.com', created_at: '2026-12-16T08:00:00Z', created_by: '0b000000-0000-4000-8000-000000000001' },
    ],
    origins: [{ id: '9a100000-0000-4000-8000-000000000001', origin: 'https://www.example.com', created_at: '2026-12-01T08:00:00Z' }],
    policies: {
      values: { template_locales: ['cs-CZ', 'en-GB', 'en-US', 'de-DE', 'pl-PL', 'es-ES', 'it-IT'], template_image_hosts: ['img.example.com'], template_max_blocks: 150, template_version_retention_days: 365, template_test_sends_per_user_per_day: 20, double_opt_in_ttl_hours: 72, double_opt_in_max_per_address_per_day: 3, pending_subscriber_retention_days: 7, form_min_fill_seconds: 3, form_token_ttl_seconds: 7200, form_pow_difficulty: 16, form_quota_per_minute: 120, form_quota_per_ip_per_minute: 10, unsubscribe_quota_per_ip_per_minute: 120, crm_reconciliation_interval_hours: 24, crm_sync_page_size: 100, outbox_retry_base_seconds: 30, outbox_retry_max_seconds: 21600, outbox_max_attempts: 15, soft_bounce_suppress_after: 5, crm_field_catalog_refresh_hours: 24, crm_field_mappings_max_active: 50, crm_mapping_preview_sample_size: 50, crm_mapping_previews_per_day: 20, crm_attribute_recalculations_per_day: 2, erasure_request_due_days: 30, segment_condition_max_nodes: 50, segments_max_active: 200, segment_statement_timeout_ms: 15000, segment_previews_per_user_per_hour: 120, campaign_batch_size: 200, campaign_max_recipients: 200000, ...DELIVERY_POLICIES },
      defaults: { template_locales: ['cs-CZ', 'en-GB', 'en-US', 'de-DE', 'pl-PL', 'es-ES', 'it-IT'], template_image_hosts: [], template_max_blocks: 150, template_version_retention_days: 365, template_test_sends_per_user_per_day: 20, double_opt_in_ttl_hours: 72, double_opt_in_max_per_address_per_day: 3, pending_subscriber_retention_days: 7, form_min_fill_seconds: 3, form_token_ttl_seconds: 7200, form_pow_difficulty: 16, form_quota_per_minute: 120, form_quota_per_ip_per_minute: 10, unsubscribe_quota_per_ip_per_minute: 120, crm_reconciliation_interval_hours: 24, crm_sync_page_size: 100, outbox_retry_base_seconds: 30, outbox_retry_max_seconds: 21600, outbox_max_attempts: 15, soft_bounce_suppress_after: 5, crm_field_catalog_refresh_hours: 24, crm_field_mappings_max_active: 50, crm_mapping_preview_sample_size: 50, crm_mapping_previews_per_day: 20, crm_attribute_recalculations_per_day: 2, erasure_request_due_days: 30, segment_condition_max_nodes: 50, segments_max_active: 200, segment_statement_timeout_ms: 15000, segment_previews_per_user_per_hour: 120, campaign_batch_size: 200, campaign_max_recipients: 200000, ...DELIVERY_POLICIES },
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
      { id: '9a250000-0000-4000-8000-000000000001', subscriber_id: '9c000000-0000-4000-8000-000000000004', email: 'eva.kralova@example.com', state: 'pending', reason_code: 'subject_request', requested_by: OTHER_ADMIN, requested_at: '2026-12-29T08:00:00Z', due_at: '2027-01-28T08:00:00Z', overdue: false, decided_by: null, decided_at: null, rejection_code: null, counts: null, version: 1 },
      { id: '9a250000-0000-4000-8000-000000000002', subscriber_id: '9c000000-0000-4000-8000-000000000003', email: null, state: 'completed', reason_code: 'objection', requested_by: '0b000000-0000-4000-8000-000000000001', requested_at: '2026-12-10T08:00:00Z', due_at: '2027-01-09T08:00:00Z', overdue: false, decided_by: OTHER_ADMIN, decided_at: '2026-12-11T08:00:00Z', rejection_code: null, counts: { subscribers: 1, consent_states: 2, doi_requests: 0, attributes: 0 }, version: 2 },
    ],
    templates: [sampleTemplate()],
    identity: { legal_name: 'Example s.r.o.', address: 'Ukázková 1, 110 00 Praha 1', registration: 'IČO 12345678', version: 1, updated_at: '2026-12-20T08:00:00Z' },
    locales: [
      { locale: 'cs-CZ', footer_texts: true },
      { locale: 'en-GB', footer_texts: true },
      { locale: 'en-US', footer_texts: true },
      { locale: 'de-DE', footer_texts: false },
      { locale: 'pl-PL', footer_texts: false },
      { locale: 'es-ES', footer_texts: false },
      { locale: 'it-IT', footer_texts: false },
    ],
    segmentFields: [
      { key: 'locale', type: 'string', group: 'subscriber', label: null, personal: false },
      { key: 'source', type: 'enum', values: ['form', 'crm', 'api'], group: 'subscriber', label: null, personal: false },
      { key: 'created_at', type: 'datetime', group: 'subscriber', label: null, personal: false },
      { key: 'attr.segment', type: 'string', group: 'attribute', label: 'Segment', personal: false },
      { key: 'attr.obrat', type: 'number', group: 'attribute', label: 'Roční obrat', personal: false },
      { key: 'attr.jmeno', type: 'string', group: 'attribute', label: 'Jméno', personal: true },
      { key: 'consent.newsletter', type: 'enum', values: ['none', 'pending', 'granted', 'withdrawn', 'objected'], group: 'consent', label: 'Newsletter', personal: false },
      { key: 'suppressed', type: 'boolean', group: 'delivery', label: null, personal: false },
      { key: 'clicks_30d', type: 'number', group: 'engagement', label: null, personal: false },
      { key: 'last_click_at', type: 'datetime', group: 'engagement', label: null, personal: false },
      { key: 'last_open_at', type: 'datetime', group: 'engagement', label: null, personal: false },
      { key: 'campaigns_received_30d', type: 'number', group: 'engagement', label: null, personal: false },
      { key: 'score', type: 'number', group: 'engagement', label: null, personal: false },
      { key: 'score_handover', type: 'enum', values: ['none', 'pending', 'done', 'blocked', 'failed'], group: 'engagement', label: null, personal: false },
      { key: 'crm_won_at', type: 'datetime', group: 'engagement', label: null, personal: false },
    ],
    segments: [{ id: '9a500000-0000-4000-8000-000000000001', name: 'Velkoobchod', description: 'Odběratelé ze segmentu Velkoobchod', condition: { all: [{ field: 'attr.segment', op: 'eq', value: 'Velkoobchod' }, { field: 'attr.obrat', op: 'gte', value: '100000' }] }, status: 'active', created_by: '0b000000-0000-4000-8000-000000000001', created_at: '2026-12-29T08:00:00Z', updated_at: '2026-12-29T08:00:00Z', version: 1 }],
    campaigns: [
      campaign({ id: '9a600000-0000-4000-8000-000000000001', name: 'Prosincový newsletter', status: 'sent', template_version: 1, scheduled_at: '2026-12-20T08:00:00.000Z', scheduled_local: '2026-12-20T09:00', snapshot_at: '2026-12-20T08:00:05.000Z', completed_at: '2026-12-20T08:03:00.000Z', stats: { outcomes: { delivered: 1221, bounced: 9, complained: 1, rejected: 0 }, engagement: { measured: 512, opens: { unique: 201, total: 284, machine: 143 }, clicks: { unique: 64, total: 81, suspected_bot: 37 } }, recipients: 1250, queued: 0, sent: 1238, failed: 0, cancelled: 0, skipped: { no_consent: 7, suppressed: 4, locked: 1, erased: 0 }, excluded_at_snapshot: { no_consent: 310, suppressed: 22, locked: 2 } } }),
      campaign({ id: '9a600000-0000-4000-8000-000000000002', name: 'Lednová nabídka', status: 'draft' }),
    ],
    templateAttributes: [
      { key: 'obrat', type: 'number', label: 'Roční obrat', personal: false },
      { key: 'vip', type: 'boolean', label: 'VIP zákazník', personal: false },
    ],
    delivery: sampleDelivery(delivery),
    sequences: sampleSequences(),
    scoring: sampleScoring(),
    audit: [],
    segmentValues: [
      { id: '9c000000-0000-4000-8000-000000000001', locked: false, values: { locale: 'cs-CZ', source: 'form', 'consent.newsletter': 'granted', suppressed: true, campaigns_received_30d: 1 } },
      { id: '9c000000-0000-4000-8000-000000000002', locked: true, values: { locale: 'cs-CZ', source: 'crm', 'attr.segment': 'Velkoobchod', 'attr.obrat': 125000, 'consent.newsletter': 'granted', suppressed: false, campaigns_received_30d: 1 } },
      { id: '9c000000-0000-4000-8000-000000000004', locked: false, values: { locale: 'en-GB', source: 'form', 'consent.newsletter': 'withdrawn', suppressed: false, campaigns_received_30d: 0 } },
      { id: '9c000000-0000-4000-8000-000000000005', locked: false, values: { locale: 'cs-CZ', source: 'crm', 'attr.segment': 'Velkoobchod', 'attr.obrat': 340000, 'consent.newsletter': 'granted', suppressed: false, campaigns_received_30d: 2 } },
    ],
  }
}

function campaign(over: Partial<Schemas['Campaign']> & { id: string; name: string; status: Schemas['Campaign']['status'] }): Schemas['Campaign'] {
  return {
    template_id: '9a200000-0000-4000-8000-000000000001',
    template_version: 2,
    segment_id: '9a500000-0000-4000-8000-000000000001',
    purpose_key: 'newsletter',
    scheduled_at: null,
    scheduled_local: null,
    time_zone: 'Europe/Prague',
    snapshot_at: null,
    completed_at: null,
    cancelled_at: null,
    failure_code: null,
    stats: { outcomes: { delivered: 0, bounced: 0, complained: 0, rejected: 0 }, engagement: { measured: 0, opens: { unique: 0, total: 0, machine: 0 }, clicks: { unique: 0, total: 0, suspected_bot: 0 } }, recipients: 0, queued: 0, sent: 0, failed: 0, cancelled: 0, skipped: { no_consent: 0, suppressed: 0, locked: 0, erased: 0 }, excluded_at_snapshot: { no_consent: 0, suppressed: 0, locked: 0 } },
    created_by: '0b000000-0000-4000-8000-000000000001',
    created_at: '2026-12-29T08:00:00Z',
    updated_at: '2026-12-29T08:00:00Z',
    version: 1,
    ...over,
  }
}

// Chyby podmínky stejnou kontrolou a stejnými texty jako API (api.conditions.<kód>).
const fill = (template: string, params: Record<string, unknown> = {}) => Object.entries(params).reduce((m, [k, v]) => m.replace(`{${k}}`, Array.isArray(v) ? new Intl.ListFormat('cs', { type: 'conjunction' }).format(v.map(String)) : String(v)), template)
function conditionErrors(data: Data, condition: unknown) {
  const fields = data.segmentFields.map((f) => ({ ...f, label: f.label ?? null }))
  const errors = checkCondition(condition, fields, { ...DEFAULT_LIMITS, maxNodes: (data.policies.values as Record<string, number>).segment_condition_max_nodes ?? 50 }, 'condition', { previous: false })
  return (errors.length ? errors : personalValueFilters(condition, fields)).map((e) => ({ field: e.path, message: fill(text(`api.conditions.${e.code}`), e.params) }))
}

// Ukázková šablona newsletteru se dvěma verzemi, starší používá kampaň.
function sampleTemplate(): Data['templates'][number] {
  const content = (heading: string): TemplateContent => ({
    locales: ['cs-CZ'],
    default_locale: 'cs-CZ',
    subject: { 'cs-CZ': [{ type: 'text', text: 'Prosincové novinky pro ' }, { type: 'var', name: 'first_name', fallback: 'vás' }] },
    preheader: { 'cs-CZ': 'Co je nového' },
    theme: { ...DEFAULT_THEME },
    blocks: [
      { id: 'h1', type: 'heading', level: 1, align: 'left', text: { 'cs-CZ': [{ type: 'text', text: heading }, { type: 'var', name: 'first_name', fallback: 'příteli' }] } },
      { id: 't1', type: 'text', align: 'left', content: { 'cs-CZ': [{ type: 'paragraph', children: [{ type: 'text', text: 'Máme pro vás ' }, { type: 'text', text: 'nové funkce', bold: true }, { type: 'text', text: '. Více na ' }, { type: 'link', href: 'https://www.example.com/novinky', children: [{ type: 'text', text: 'webu' }] }, { type: 'text', text: '.' }] }] } },
      { id: 'b1', type: 'button', label: { 'cs-CZ': 'Vyzkoušet' }, href: { 'cs-CZ': 'https://www.example.com/zkusit' }, align: 'center', color: '#0b5d4b', text_color: '#ffffff' },
      { id: 'f1', type: 'footer' },
    ],
  })
  return {
    summary: { id: '9a200000-0000-4000-8000-000000000001', name: 'Prosincový newsletter', status: 'active', default_locale: 'cs-CZ', locales: ['cs-CZ'], current_version: 2, created_at: '2026-12-10T08:00:00Z', updated_at: '2026-12-22T08:00:00Z', version: 2 },
    versions: [
      { version: 1, content: content('Ahoj, '), created_at: '2026-12-10T08:00:00Z', pinned: true },
      { version: 2, content: content('Dobrý den, '), created_at: '2026-12-22T08:00:00Z', pinned: false },
    ],
  }
}

const FOOTER: Record<string, { notice: string; unsubscribe: string; preferences: string }> = {
  cs: { notice: text('email.footer.notice'), unsubscribe: text('email.footer.unsubscribe'), preferences: text('email.footer.preferences') },
  en: { notice: 'This is a commercial communication. Sender: {legal_name}', unsubscribe: 'Unsubscribe', preferences: 'Manage subscription' },
}

// Náhled stejným vykreslením jako API, s neaktivními odkazy patičky a ukázkovými daty.
function previewOf(data: Data, content: TemplateContent, locale: string, recipient: Record<string, string | Date | null>): Schemas['TemplatePreview'] {
  const f = FOOTER[locale.split('-')[0]!] ?? FOOTER.cs!
  const r = renderEmail(content, {
    locale,
    data: recipient,
    formatDate: (d) => d.toISOString().slice(0, 10),
    footer: { notice: f.notice.replace('{legal_name}', data.identity.legal_name ?? ''), identity: [data.identity.address ?? '', ...(data.identity.registration ? [data.identity.registration] : [])], unsubscribe: { label: f.unsubscribe, url: 'https://forms.example.cz/v1/public/preferences' }, preferences: { label: f.preferences, url: 'https://forms.example.cz/v1/public/preferences' } },
  })
  return {
    locale,
    subject: r.subject,
    preheader: r.preheader,
    html: r.html,
    text: r.text,
    warnings: [...r.emptyVariables.map((path) => ({ path, code: 'variable_empty' as const, message: text('api.templates.varovani_promenna_prazdna') })), ...r.conditionalBlocks.map((path) => ({ path, code: 'conditional_block' as const, message: text('api.templates.varovani_podmineny_blok') }))],
  }
}

function checkTemplate(data: Data, content: TemplateContent) {
  const values = data.policies.values as Record<string, unknown>
  const attrs = data.templateAttributes
  const issues = validateContent(content, { allowedLocales: data.locales.filter((l) => l.footer_texts).map((l) => l.locale), imageHosts: values.template_image_hosts as string[], blockedLinkHosts: ['forms.example.cz'], maxBlocks: values.template_max_blocks as number, attributes: attrs.map((a) => ({ key: a.key, type: a.type })), conditionFields: attrs.map((a) => ({ key: `attr.${a.key}`, type: a.type === 'string_list' ? 'multi_enum' : a.type, personal: a.personal })) })
  if (issues.length)
    throw problem(
      422,
      'validation',
      issues.map((i) => ({ field: i.path, message: Object.entries(i.params ?? {}).reduce((m, [k, v]) => m.replace(`{${k}}`, String(v)), text(issueMessageKey(i.code))) })),
    )
}

const embedOf = (f: Schemas['Form']): Schemas['FormEmbed'] => ({
  form_key: f.form_key,
  hosted_url: `https://forms.example.cz/v1/public/forms/${f.form_key}`,
  html: `<form method="post" action="https://forms.example.cz/v1/public/forms/${f.form_key}/submissions" data-mk-form="${f.form_key}">…</form>`,
  script: '<script src="https://forms.example.cz/v1/public/embed.js" async></script>',
})

export function fakeApi(opts: { role?: 'admin' | 'analyst'; delivery?: DeliveryScenario } = {}) {
  const data = sampleData(opts.role ?? 'admin', opts.delivery ?? 'active')
  const calls: { method: string; path: string; body?: unknown }[] = []
  const can = (p: string) => data.user.permissions.includes(p)
  const need = (p: string) => {
    if (!can(p)) throw problem(403, 'forbidden')
  }
  const clone = <T>(v: T): T => structuredClone(v)
  const seqCtx = {
    text,
    fill,
    need,
    problem,
    id,
    now,
    fields: () => data.segmentFields.map((f) => ({ ...f, label: f.label ?? null })),
    maxSteps: () => Number((data.policies.values as Record<string, unknown>).sequence_max_steps ?? 50),
    templateVersion: (tid: string) => data.templates.find((x) => x.summary.id === tid)?.summary.current_version ?? null,
    userId: data.user.id,
  }
  const scoringCtx = { ...seqCtx, policy: (key: string) => (data.policies.values as Record<string, unknown>)[key] }
  const api: Api = {
    async get<T>(path: string, query: Query = {}): Promise<T> {
      const handled = sequencesApi(data.sequences, seqCtx, 'GET', path, {}, { query })
      if (handled !== NOT_HANDLED) return handled as T
      const scored = scoringApi(data.scoring, scoringCtx, 'GET', path, {}, { query })
      if (scored !== NOT_HANDLED) return scored as T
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
      if (path === '/v1/templates') {
        need('mk:templates:read')
        return { items: clone(data.templates.map((x) => x.summary).filter((x) => !query.status || x.status === query.status)) } as T
      }
      if (path === '/v1/template-attributes') return { items: clone(data.templateAttributes) } as T
      if (path === '/v1/segment-fields') {
        need('mk:segments:read')
        return { items: clone(data.segmentFields), limits: { max_nodes: 50, max_depth: 6, max_list: 100 } } as T
      }
      if (path === '/v1/segments') {
        need('mk:segments:read')
        return { items: clone(data.segments.filter((x) => !query.status || x.status === query.status)) } as T
      }
      const seg = /^\/v1\/segments\/([^/]+)$/.exec(path)
      if (seg) {
        const x = data.segments.find((y) => y.id === seg[1])
        if (!x) throw problem(404, 'not-found')
        return clone(x) as T
      }
      if (path === '/v1/campaigns') {
        need('mk:campaigns:read')
        return { items: clone(data.campaigns.filter((x) => !query.status || x.status === query.status)) } as T
      }
      const camp = /^\/v1\/campaigns\/([^/]+)$/.exec(path)
      if (camp) {
        const x = data.campaigns.find((y) => y.id === camp[1])
        if (!x) throw problem(404, 'not-found')
        return clone(x) as T
      }
      if (path === '/v1/template-locales') return { items: clone(data.locales) } as T
      if (path === '/v1/settings/sender-identity') return clone(data.identity) as T
      const tpl = /^\/v1\/templates\/([^/]+)(\/versions)?(?:\/(\d+))?$/.exec(path)
      if (tpl) {
        const x = data.templates.find((y) => y.summary.id === tpl[1])
        if (!x) throw problem(404, 'not-found')
        const current = x.summary.current_version
        const version = (v: Data['templates'][number]['versions'][number]) => ({ version: v.version, locales: v.content.locales, created_at: v.created_at, created_by: data.user.id, current: v.version === current, pinned: v.pinned })
        if (tpl[3]) {
          const v = x.versions.find((y) => y.version === Number(tpl[3]))
          if (!v) throw problem(404, 'not-found')
          return clone({ ...version(v), template_id: x.summary.id, content: v.content }) as T
        }
        if (tpl[2]) return { items: clone([...x.versions].reverse().map(version)) } as T
        return clone({ ...x.summary, content: x.versions.find((v) => v.version === current)!.content }) as T
      }
      if (path === '/v1/suppressions') return { items: clone(data.suppressions), next_cursor: null } as T
      if (path === '/v1/settings/allowed-origins') return { items: clone(data.origins) } as T
      if (path === '/v1/settings/policies') {
        need('mk:settings:read')
        return clone(data.policies) as T
      }
      if (path === '/v1/delivery/status') {
        need('mk:delivery:read')
        return clone(data.delivery) as T
      }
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
      const handled = sequencesApi(data.sequences, seqCtx, 'POST', path, b, opts)
      if (handled !== NOT_HANDLED) return handled as T
      const scored = scoringApi(data.scoring, scoringCtx, 'POST', path, b, opts)
      if (scored !== NOT_HANDLED) return scored as T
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
      if (path === '/v1/templates') {
        need('mk:templates:write')
        const content = b.content as TemplateContent
        checkTemplate(data, content)
        const summary: Schemas['TemplateSummary'] = { id: id(), name: String(b.name), status: 'active', default_locale: content.default_locale, locales: content.locales, current_version: 1, created_at: now(), updated_at: now(), version: 1 }
        data.templates.unshift({ summary, versions: [{ version: 1, content: clone(content), created_at: now(), pinned: false }] })
        return clone({ ...summary, content }) as T
      }
      if (path === '/v1/template-previews') {
        need('mk:templates:read')
        const content = b.content as TemplateContent
        checkTemplate(data, content)
        const locale = (b.locale as string | undefined) ?? content.default_locale
        if (!content.locales.includes(locale)) throw problem(422, 'validation', [{ field: 'locale', message: text('api.templates.jazyk_neni_v_sablone') }])
        const sample = locale.startsWith('en') ? { first_name: 'Jane', last_name: 'Doe', email: 'jane.doe@example.com' } : { first_name: text('email.sample.first_name'), last_name: text('email.sample.last_name'), email: text('email.sample.email') }
        return previewOf(data, content, locale, { ...sample, confirmed_at: new Date('2026-12-20T10:00:00Z') }) as T
      }
      if (path === '/v1/template-previews/subscriber') {
        need('mk:templates:preview_personal')
        const content = b.content as TemplateContent
        checkTemplate(data, content)
        const s = data.subscribers.find((x) => x.id === b.subscriber_id && x.status === 'active')
        if (!s) throw problem(404, 'not-found')
        return previewOf(data, content, chooseLocale(content, s.locale), { first_name: null, last_name: null, email: s.email, confirmed_at: s.confirmed_at }) as T
      }
      const test = /^\/v1\/templates\/([^/]+)\/test-sends$/.exec(path)
      if (test) {
        need('mk:templates:test_send')
        const x = data.templates.find((y) => y.summary.id === test[1])
        if (!x) throw problem(404, 'not-found')
        return { id: id(), template_id: x.summary.id, version: Number(b.version ?? x.summary.current_version), locale: String(b.locale), status: 'queued', recipient: 'marie.marketingova@example.cz' } as T
      }
      if (path === '/v1/segments') {
        need('mk:segments:write')
        const errors = conditionErrors(data, b.condition)
        if (errors.length) throw problem(422, 'validation', errors)
        const x: Schemas['Segment'] = { id: id(), name: String(b.name), description: (b.description as string | null) ?? null, condition: b.condition as Schemas['SegmentCondition'], status: 'active', created_by: data.user.id, created_at: now(), updated_at: now(), version: 1 }
        data.segments.unshift(x)
        return clone(x) as T
      }
      if (path === '/v1/segment-previews') {
        need('mk:segments:read')
        const errors = conditionErrors(data, b.condition)
        if (errors.length) throw problem(422, 'validation', errors)
        const fields = data.segmentFields
        const hits = data.segmentValues.filter((v) => evaluate(b.condition as Condition, fields, v.values, null, { today: '2026-12-29' }))
        const purpose = b.purpose_key as string | undefined
        if (!purpose) return { matching: hits.length, eligible: null, excluded: null, evaluated_at: now() } as T
        const consent = hits.filter((v) => v.values[`consent.${purpose}`] === 'granted')
        const unsuppressed = consent.filter((v) => !v.values.suppressed)
        const eligible = unsuppressed.filter((v) => !v.locked)
        return { matching: hits.length, eligible: eligible.length, excluded: { no_consent: hits.length - consent.length, suppressed: consent.length - unsuppressed.length, locked: unsuppressed.length - eligible.length }, evaluated_at: now() } as T
      }
      if (path === '/v1/campaigns') {
        need('mk:campaigns:write')
        const errors: { field: string; message: string }[] = []
        const tplx = data.templates.find((y) => y.summary.id === b.template_id && y.summary.status === 'active')
        if (!tplx || (b.template_version !== undefined && !tplx.versions.some((v) => v.version === b.template_version))) errors.push({ field: b.template_version !== undefined ? 'template_version' : 'template_id', message: text('api.campaigns.sablona_neexistuje') })
        if (!data.segments.some((y) => y.id === b.segment_id)) errors.push({ field: 'segment_id', message: text('api.campaigns.segment_neexistuje') })
        const p = data.purposes.find((y) => y.key === b.purpose_key)
        if (!p || p.type !== 'marketing' || p.legal_basis !== 'consent' || p.status !== 'active') errors.push({ field: 'purpose_key', message: text('api.campaigns.ucel_nevhodny') })
        if (errors.length) throw problem(422, 'validation', errors)
        const x = campaign({ id: id(), name: String(b.name), status: 'draft', template_id: String(b.template_id), template_version: Number(b.template_version ?? tplx!.summary.current_version), segment_id: String(b.segment_id), purpose_key: String(b.purpose_key), created_at: now(), updated_at: now() })
        data.campaigns.unshift(x)
        return clone(x) as T
      }
      const bulk = /^\/v1\/delivery\/bulk-sending\/(pause|resume)$/.exec(path)
      if (bulk) {
        // Stejné pořadí kontrol jako API: oprávnění, verze z If-Match (412), stav (409 jen u obnovení), ADR-278.
        need('mk:delivery:manage')
        // Tělo s kódem důvodu a poznámkou jako API (ADR-298): výčet podle operace, poznámka podle stejných pravidel.
        const reason = (body ?? {}) as { reason_code?: string; note?: string | null }
        if (!reason.reason_code || !reasonsFor(bulk[1] as 'pause' | 'resume').includes(reason.reason_code)) throw problem(422, 'validation', [{ field: 'reason_code', message: text('api.schema.enum') }])
        const noteIssue = noteProblem(reason.reason_code, reason.note ?? '')
        if (noteIssue) throw problem(422, 'validation', [{ field: 'note', message: text(NOTE_PROBLEM_KEYS[noteIssue]) }])
        const d = data.delivery
        if (d.version !== opts?.ifMatch) throw problem(412, 'precondition-failed')
        if (bulk[1] === 'pause') {
          if (d.bulk.state !== 'paused') Object.assign(d, { bulk: { ...d.bulk, state: 'paused', reason: 'manual' }, version: d.version + 1 })
        } else {
          if (d.bulk.state !== 'paused') throw problem(409, 'conflict', undefined, text('api.delivery.odesilani_neni_zastavene'))
          const limits = DELIVERY_POLICIES.warmup_daily_limits
          const full = limits[d.bulk.warmup_day]
          const daily = full === undefined ? null : Math.floor((full * DELIVERY_POLICIES.warmup_slowdown_percent) / 100)
          Object.assign(d, { bulk: { ...d.bulk, state: 'slowed', reason: null, daily_limit: daily, reputation: { ...d.bulk.reputation, sample: 0, bounce_rate: null, complaint_rate: null, evaluated_at: null } }, version: d.version + 1 })
        }
        data.audit.push({ action: bulk[1] === 'pause' ? 'delivery.bulk_paused' : 'delivery.bulk_resumed', reason_code: reason.reason_code, note: reason.note?.trim() || null })
        return clone(d) as T
      }
      const action = /^\/v1\/campaigns\/([^/]+)\/(schedule|unschedule|cancel)$/.exec(path)
      if (action) {
        need('mk:campaigns:send')
        const x = data.campaigns.find((y) => y.id === action[1])
        if (!x) throw problem(404, 'not-found')
        if (x.version !== opts?.ifMatch) throw problem(412, 'precondition-failed')
        const allowed = { schedule: ['draft'], unschedule: ['scheduled'], cancel: ['draft', 'scheduled', 'sending'] }[action[2] as 'schedule']
        if (!allowed.includes(x.status)) throw problem(409, 'conflict', undefined, fill(text('api.campaigns.nepovoleny_stav'), { status: x.status }))
        if (action[2] === 'schedule') {
          const local = b.send_at_local as string | undefined
          const at = local ? zonedInstant(local, x.time_zone) : now()
          if (local && new Date(at).getTime() < new Date(now()).getTime()) throw problem(422, 'validation', [{ field: 'send_at_local', message: text('api.campaigns.cas_v_minulosti') }])
          Object.assign(x, { status: 'scheduled', scheduled_at: at, scheduled_local: local ?? zonedInput(at, x.time_zone) })
        } else if (action[2] === 'unschedule') Object.assign(x, { status: 'draft', scheduled_at: null, scheduled_local: null })
        else Object.assign(x, { status: 'cancelled', cancelled_at: now(), stats: { ...x.stats, cancelled: x.stats.cancelled + x.stats.queued, queued: 0 } })
        x.version += 1
        x.updated_at = now()
        return clone(x) as T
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
      const handled = sequencesApi(data.sequences, seqCtx, 'PATCH', path, b, opts)
      if (handled !== NOT_HANDLED) return handled as T
      const scored = scoringApi(data.scoring, scoringCtx, 'PATCH', path, b, opts)
      if (scored !== NOT_HANDLED) return scored as T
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
      const tplPatch = /^\/v1\/templates\/([^/]+)$/.exec(path)
      if (tplPatch) {
        need('mk:templates:write')
        const x = data.templates.find((y) => y.summary.id === tplPatch[1])!
        if (x.summary.version !== opts.ifMatch) throw problem(412, 'precondition-failed')
        if (b.content) {
          const content = b.content as TemplateContent
          checkTemplate(data, content)
          x.summary.current_version += 1
          x.versions.push({ version: x.summary.current_version, content: clone(content), created_at: now(), pinned: false })
          x.summary.locales = content.locales
          x.summary.default_locale = content.default_locale
        }
        if (b.name) x.summary.name = String(b.name)
        x.summary.version += 1
        x.summary.updated_at = now()
        return clone({ ...x.summary, content: x.versions.at(-1)!.content }) as T
      }
      const segPatch = /^\/v1\/segments\/([^/]+)$/.exec(path)
      if (segPatch) {
        need('mk:segments:write')
        const x = data.segments.find((y) => y.id === segPatch[1])!
        if (x.version !== opts.ifMatch) throw problem(412, 'precondition-failed')
        if (b.condition !== undefined) {
          const errors = conditionErrors(data, b.condition)
          if (errors.length) throw problem(422, 'validation', errors)
        }
        Object.assign(x, b, { version: x.version + 1, updated_at: now() })
        return clone(x) as T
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
        const values = b.values as Record<string, unknown>
        const bad = Object.entries(values).filter(([k, v]) => (k === 'template_image_hosts' ? !Array.isArray(v) || v.some((h) => !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(String(h))) : k === 'score_disqualified_action' ? !['reset_and_stop', 'none'].includes(String(v)) : !Number.isInteger(v)))
        if (bad.length) throw problem(422, 'validation', bad.map(([k]) => ({ field: `values.${k}`, message: text('api.schema.type').replace('{type}', 'integer') })))
        Object.assign(data.policies.values, values)
        data.policies.version += 1
        return clone(data.policies) as T
      }
      throw problem(404, 'not-found')
    },
    async put<T>(path: string, body: unknown, opts: { ifMatch: number }): Promise<T> {
      calls.push({ method: 'PUT', path, body })
      if (path === '/v1/settings/sender-identity') {
        need('mk:settings:admin')
        if (data.identity.version !== opts.ifMatch) throw problem(412, 'precondition-failed')
        const b = body as { legal_name: string; address: string; registration: string | null }
        data.identity = { ...b, version: data.identity.version + 1, updated_at: now() }
        return clone(data.identity) as T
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
