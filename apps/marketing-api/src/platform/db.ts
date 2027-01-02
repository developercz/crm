import { Kysely, PostgresDialect, sql, type ColumnType, type Generated, type Transaction } from 'kysely'
import pg from 'pg'
import { instrumentPgClient } from './tracing.js'

// Typy tabulek Marketingu podle migrací. Modul přistupuje jen do svého schématu, hlídá to architektonický test (ADR-35, ADR-240).
type Ts = ColumnType<Date, Date | string | undefined, Date | string>
type TsNull = ColumnType<Date | null, Date | string | null | undefined, Date | string | null>
type Json<T = unknown> = ColumnType<T, string, string>
type OptText = ColumnType<string | null, string | null | undefined, string | null>

export type Database = {
  'platform.outbox': { tenant_id: string; id: Generated<string>; type: string; payload: Json; status: Generated<string>; attempts: Generated<number>; available_at: Ts; lease_until: TsNull; last_error_code: string | null; correlation_id: string | null; created_at: Ts; done_at: TsNull; traceparent: OptText }
  'platform.inbox': { tenant_id: string; id: Generated<string>; source: string; sender_event_id: string; type: string; payload: Json; status: Generated<string>; attempts: Generated<number>; available_at: Ts; lease_until: TsNull; last_error_code: string | null; received_at: Ts; processed_at: TsNull }
  'platform.job_runs': { tenant_id: string; job: string; next_run_at: Ts; last_started_at: TsNull; last_finished_at: TsNull; last_error_code: string | null; lease_until: TsNull }
  'tenants.tenants': { id: string; key: string; name: string; default_locale: string; time_zone: string; status: string; created_at: Ts }
  'tenants.identities': { tenant_id: string; issuer: string; organization: string }
  'settings.policy_state': { tenant_id: string; version: Generated<number>; changed_by: string | null; changed_at: TsNull }
  'settings.policies': { tenant_id: string; key: string; value: Json; changed_by: string | null; changed_at: Ts }
  'settings.allowed_origins': { tenant_id: string; id: Generated<string>; origin: string; created_by: string | null; created_at: Ts; removed_at: TsNull }
  'audit.log': { tenant_id: string; id: Generated<string>; actor_type: string; actor_id: string | null; action: string; entity_type: string; entity_id: string | null; outcome: Generated<string>; changed_fields: Generated<string[]>; correlation_id: string | null; reason_code: ColumnType<string | null, string | null | undefined, string | null>; note: ColumnType<string | null, string | null | undefined, string | null>; created_at: Ts }
  'audience.subscribers': { tenant_id: string; id: Generated<string>; email: string | null; email_hash: Buffer | null; first_name: string | null; last_name: string | null; locale: string; status: Generated<string>; source: string; crm_contact_id: string | null; crm_lead_id: string | null; confirmed_at: TsNull; created_at: Ts; updated_at: Ts; erased_at: TsNull; version: Generated<number> }
  'audience.erasure_locks': { tenant_id: string; subscriber_id: string; request_id: string; acquired_at: Ts; origin: Generated<string> }
  'audience.attributes': { tenant_id: string; id: Generated<string>; key: string; type: string; source: string; created_at: Ts }
  'audience.subscriber_attributes': { tenant_id: string; subscriber_id: string; attribute_id: string; crm_type: string; crm_id: string; value: Json; updated_at: Ts }
  'consent.purposes': { tenant_id: string; id: Generated<string>; key: string; type: string; legal_basis: string; status: Generated<string>; current_version: Generated<number>; created_at: Ts; version: Generated<number> }
  'consent.purpose_versions': { tenant_id: string; purpose_id: string; version: number; texts: Json<Record<string, { label: string; description: string }>>; created_by: string | null; created_at: Ts }
  'consent.states': { tenant_id: string; subscriber_id: string; purpose_id: string; state: string; purpose_version: number | null; changed_at: Ts }
  'consent.evidence': { tenant_id: string; id: Generated<string>; subscriber_id: string; purpose_id: string; purpose_key: string; action: string; state_after: string; purpose_version: number; locale: string; channel: string; form_id: string | null; doi_request_id: string | null; doi_confirmed_at: TsNull; actor_id: string | null; journal_entry_id: string | null; occurred_at: Ts }
  'consent.doi_requests': { tenant_id: string; id: Generated<string>; subscriber_id: string; purpose_ids: string[]; form_id: string | null; locale: string; message_id: Generated<string>; created_at: Ts; expires_at: Ts; confirmed_at: TsNull }
  'consent.journal_replays': { tenant_id: string; entry_id: string; outcome: string; applied_at: Ts }
  'forms.forms': { tenant_id: string; id: Generated<string>; name: string; status: Generated<string>; locale: string; purpose_ids: string[]; fields: string[]; allowed_origins: string[]; allow_without_script: boolean; created_by: string | null; created_at: Ts; updated_at: Ts; version: Generated<number> }
  'delivery.suppressions': { tenant_id: string; id: Generated<string>; email_hash: Buffer; reason: string; created_by: string | null; created_at: Ts; removed_at: TsNull; removed_by: string | null }
  'delivery.messages': { tenant_id: string; id: string; kind: string; stream: string; subscriber_id: string; status: Generated<string>; skip_reason: string | null; provider_message_id: string | null; created_at: Ts; sent_at: TsNull }
  'delivery.doi_daily': { tenant_id: string; email_hash: Buffer; day: ColumnType<string, string, string>; count: number }
  'delivery.soft_bounces': { tenant_id: string; email_hash: Buffer; occurred_at: Ts; provider_event_id: string }
  'delivery.sending_gate': { tenant_id: string; state: string; restore_point: TsNull; changed_at: Ts }
  'delivery.outgoing': { tenant_id: string; id: string; dedupe_key: string; stream: string; kind: string; subscriber_id: string | null; purpose_key: string | null; ref_id: string | null; params: Json<Record<string, unknown>>; status: Generated<string>; skip_reason: string | null; attempts: Generated<number>; available_at: Ts; lease_until: TsNull; usage_day: ColumnType<string | null, string | null | undefined, string | null>; email_hash: Buffer | null; provider_message_id: string | null; last_error_code: string | null; outcome: string | null; created_at: Ts; sending_at: TsNull; sent_at: TsNull; traceparent: OptText }
  'delivery.outgoing_summaries': { tenant_id: string; kind: string; ref_id: string; outcome: string; count: number; updated_at: Ts }
  'delivery.events': { tenant_id: string; provider_event_id: string; message_id: string | null; stream: string | null; type: string; subtype: string | null; occurred_at: Ts; received_at: Ts }
  'delivery.daily_usage': { tenant_id: string; day: ColumnType<string, string, string>; stream: string; sent: number }
  'delivery.warmup': { tenant_id: string; state: Generated<string>; reason: string | null; started_on: ColumnType<string | null, string | null | undefined, string | null>; current_day: ColumnType<string | null, string | null | undefined, string | null>; day_index: Generated<number>; evaluated_since: TsNull; bounce_rate: ColumnType<string | null, number | null | undefined, number | null>; complaint_rate: ColumnType<string | null, number | null | undefined, number | null>; sample: Generated<number>; evaluated_at: TsNull; changed_at: Ts; changed_by: string | null; version: Generated<number> }
  'delivery.sender_domains': { tenant_id: string; domain: string; stream: string; verified: boolean; dkim: string; mail_from: string; error_code: string | null; checked_at: Ts }
  'privacy.erasure_requests': { tenant_id: string; id: Generated<string>; subscriber_id: string; state: Generated<string>; reason_code: string; requested_by: string; requested_at: Ts; due_at: Ts; decided_by: string | null; decided_at: TsNull; rejection_code: string | null; counts: Json | null; journal_entry_id: string | null; version: Generated<number> }
  'settings.sender_identity': { tenant_id: string; legal_name: string; address: string; registration: string | null; version: Generated<number>; changed_by: string | null; changed_at: Ts }
  'templates.templates': { tenant_id: string; id: Generated<string>; name: string; status: Generated<string>; default_locale: string; locales: string[]; current_version: Generated<number>; created_by: string | null; created_at: Ts; updated_at: Ts; version: Generated<number> }
  'templates.template_versions': { tenant_id: string; template_id: string; version: number; content: Json; locales: string[]; created_by: string | null; created_at: Ts }
  'templates.version_pins': { tenant_id: string; template_id: string; version: number; kind: string; ref_id: string; created_at: Ts }
  'templates.test_sends': { tenant_id: string; id: Generated<string>; template_id: string; version: number; locale: string; requested_by: string; recipient: string | null; status: Generated<string>; skip_reason: string | null; provider_message_id: string | null; created_at: Ts; sent_at: TsNull }
  'privacy.erasures': { tenant_id: string; id: Generated<string>; request_id: string | null; origin: string; subscriber_ids: string[]; counts: Json; journal_entry_id: string; erased_at: Ts }
  'crm_connector.records': { tenant_id: string; crm_type: string; crm_id: string; record_version: number; email: string | null; first_name: string | null; last_name: string | null; owner_id: string | null; legal_entity_id: string | null; crm_status: string | null; merged_into_id: string | null; anonymized: boolean; synced_at: Ts }
  'crm_connector.sync_state': { tenant_id: string; crm_type: string; updated_since: TsNull; last_success_at: TsNull; last_error_code: string | null }
  'crm_connector.field_catalog': { tenant_id: string; crm_type: string; fields: Json; fetched_at: TsNull; error_code: string | null; refresh_requested_at: TsNull }
  'crm_connector.field_mappings': { tenant_id: string; id: Generated<string>; crm_type: string; crm_field: string; crm_field_type: string; attribute_key: string; attribute_type: string; currency: string | null; label: string; purposes: string[]; personal: boolean; status: Generated<string>; created_by: string | null; created_at: Ts; updated_by: string | null; updated_at: Ts; version: Generated<number> }
  'crm_connector.mapping_warnings': { tenant_id: string; mapping_id: string; crm_type: string; crm_id: string; code: string; occurred_at: Ts }
  'crm_connector.mapping_previews': { tenant_id: string; id: Generated<string>; crm_type: string; crm_field: string; attribute_type: string; currency: string | null; state: Generated<string>; sampled: Generated<number>; accepted: Generated<number>; empty: Generated<number>; rejected: Json; linked_subscribers: Generated<number>; error_code: string | null; requested_by: string | null; created_at: Ts; finished_at: TsNull }
  'crm_connector.attribute_recalculations': { tenant_id: string; id: Generated<string>; state: Generated<string>; records: Generated<number>; subscribers: Generated<number>; accepted: Generated<number>; rejected: Generated<number>; removed: Generated<number>; error_code: string | null; requested_by: string | null; created_at: Ts; started_at: TsNull; finished_at: TsNull }
  'segments.segments': { tenant_id: string; id: Generated<string>; name: string; description: string | null; condition: Json; status: Generated<string>; created_by: string | null; created_at: Ts; updated_by: string | null; updated_at: Ts; version: Generated<number> }
  'campaigns.campaigns': { tenant_id: string; id: Generated<string>; name: string; status: Generated<string>; template_id: string; template_version: number; segment_id: string; purpose_key: string; scheduled_at: TsNull; scheduled_local: string | null; time_zone: string | null; snapshot_at: TsNull; completed_at: TsNull; cancelled_at: TsNull; failure_code: string | null; excluded_no_consent: Generated<number>; excluded_suppressed: Generated<number>; excluded_locked: Generated<number>; snapshot_attempts: Generated<number>; created_by: string | null; created_at: Ts; updated_by: string | null; updated_at: Ts; version: Generated<number> }
  'campaigns.recipients': { tenant_id: string; id: Generated<string>; campaign_id: string; subscriber_id: string; status: Generated<string>; skip_reason: string | null; failure_code: string | null; provider_message_id: string | null; created_at: Ts; sent_at: TsNull }
  'tracking.messages': { tenant_id: string; message_id: string; subscriber_id: string | null; kind: string; ref_id: string; composed_at: Ts; summarized_at: TsNull }
  'tracking.links': { tenant_id: string; message_id: string; idx: number; link_id: string; url: string }
  'tracking.events': { tenant_id: string; id: Generated<string>; message_id: string; subscriber_id: string; type: string; link_idx: number | null; classification: string; signals: Generated<string[]>; occurred_at: Ts }
  'tracking.summaries': { tenant_id: string; kind: string; ref_id: string; messages: Generated<number>; opens_total: Generated<number>; opens_unique: Generated<number>; opens_machine: Generated<number>; clicks_total: Generated<number>; clicks_unique: Generated<number>; clicks_suspected_bot: Generated<number>; updated_at: Ts }
  'crm_connector.users': { tenant_id: string; id: string; email: string; synced_at: Ts }
  'templates.sequence_pins': { tenant_id: string; template_id: string; version: number; ref_id: string; created_at: Ts }
  'sequences.sequences': { tenant_id: string; id: Generated<string>; name: string; description: string | null; status: Generated<string>; draft: Json; published_version: number | null; paused_at: TsNull; created_by: string | null; created_at: Ts; updated_by: string | null; updated_at: Ts; version: Generated<number> }
  'sequences.versions': { tenant_id: string; sequence_id: string; version: number; id: Generated<string>; definition: Json; purpose_key: string; trigger_type: string; published_by: string | null; published_at: Ts }
  'sequences.runs': { tenant_id: string; id: Generated<string>; sequence_id: string; version: number; subscriber_id: string; purpose_key: string; trigger: string; status: Generated<string>; step_id: string | null; step_state: string | null; step_started_at: TsNull; due_at: TsNull; paused_due_at: TsNull; lease_until: TsNull; attempts: Generated<number>; steps_executed: Generated<number>; exit_reason: string | null; entered_at: Ts; finished_at: TsNull; updated_at: Ts; version_lock: Generated<number> }
  'sequences.run_steps': { tenant_id: string; run_id: string; step_id: string; outcome: string; sequence_id: string; version: number; kind: string; detail_code: string | null; at: Ts }
  'sequences.segment_members': { tenant_id: string; sequence_id: string; subscriber_id: string; seen_at: Ts }
  'sequences.segment_checks': { tenant_id: string; sequence_id: string; segment_id: string; checked_at: Ts }
  'sequences.step_log': { tenant_id: string; run_id: string; step_id: string; outcome: string; sequence_id: string; version: number; kind: string; detail_code: string | null; at: Ts }
  'scoring.rules': { tenant_id: string; id: Generated<string>; name: string; description: string | null; event: string; definition: Json; status: Generated<string>; created_by: string | null; created_at: Ts; updated_by: string | null; updated_at: Ts; version: Generated<number> }
  'scoring.scores': { tenant_id: string; subscriber_id: string; value: number; score: number; value_at: Ts; won_at: TsNull; handover_state: Generated<string>; handover_code: string | null; handover_seq: Generated<number>; crm_type: string | null; crm_id: string | null; handover_requested_at: TsNull; handover_completed_at: TsNull; blocked_at: TsNull; crm_synced_score: number | null; crm_sync_pending: Generated<boolean>; updated_at: Ts }
  'scoring.history': { tenant_id: string; id: Generated<string>; subscriber_id: string; source: string; rule_id: string | null; sequence_id: string | null; points: number; capped: Generated<boolean>; source_ref: string | null; occurred_at: Ts }
  'scoring.recalculations': { tenant_id: string; id: Generated<string>; status: Generated<string>; requested_by: string | null; requested_at: Ts; finished_at: TsNull; subscribers: Generated<number>; changed: Generated<number>; handovers: Generated<number> }
  'crm_connector.erasure_requests': { tenant_id: string; request_id: string; state: string; records: Json; subscriber_ids: string[]; counts: Json | null; acquired_at: Ts; completed_at: TsNull; confirmed_at: TsNull }
}

export type Db = Kysely<Database>
// Transakce s nastaveným tenantem. Jen v ní RLS pustí řádky tenanta (ADR-229).
export type TenantTx = Transaction<Database> & { readonly tenantId: string }

export function createDb(connectionString: string, opts: { max?: number } = {}): { db: Db; pool: pg.Pool } {
  const pool = new pg.Pool({ connectionString, max: opts.max ?? 10 })
  // Každé spojení poolu dostane spany dotazů (ADR-323). Bez aktivního spanu dotaz projde beze změny.
  const server = serverOf(connectionString)
  pool.on('connect', (client) => instrumentPgClient(client as never, server))
  return { db: new Kysely<Database>({ dialect: new PostgresDialect({ pool }) }), pool }
}

// Hostitel a port databáze pro atributy spanů, bez uživatele a hesla.
function serverOf(connectionString: string): { address?: string; port?: number } {
  try {
    const u = new URL(connectionString)
    return { ...(u.hostname ? { address: u.hostname } : {}), port: Number(u.port || 5432) }
  } catch {
    return {}
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

// Transakce s tenantem nastaveným přes set_config s platností jen pro transakci. Tenant mimo tvar UUID se odmítne dřív,
// než se dostane do databáze.
// repeatableRead dává konzistentní snímek dat pro celou transakci, například snímek příjemců kampaně po stránkách (ADR-286).
export async function withTenant<T>(db: Db, tenantId: string, fn: (tx: TenantTx) => Promise<T>, opts: { repeatableRead?: boolean } = {}): Promise<T> {
  if (!UUID.test(tenantId)) throw new Error('Neplatné id tenanta')
  const builder = opts.repeatableRead ? db.transaction().setIsolationLevel('repeatable read') : db.transaction()
  return builder.execute(async (tx) => {
    await sql`SELECT set_config('marketing.tenant_id', ${tenantId}, true)`.execute(tx)
    return fn(Object.assign(tx, { tenantId }) as TenantTx)
  })
}

// Tenant podle vydavatele tokenu a organizace (funkce SECURITY DEFINER, ADR-241).
export async function resolveTenant(db: Db, issuer: string, organization: string | null): Promise<string | null> {
  const r = await sql<{ id: string | null }>`SELECT tenants.resolve_tenant(${issuer}, ${organization ?? ''}) AS id`.execute(db)
  return r.rows[0]?.id ?? null
}

export async function activeTenants(db: Db): Promise<string[]> {
  const r = await sql<{ id: string }>`SELECT id FROM tenants.active_tenant_ids() AS id`.execute(db)
  return r.rows.map((x) => x.id)
}

export function json(value: unknown): string {
  return JSON.stringify(value)
}
