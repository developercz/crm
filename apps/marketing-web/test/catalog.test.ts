import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import messages from '../../../i18n/marketing/cs-CZ.json'

const SRC = resolve(import.meta.dirname, '../src')
const files = (dir: string): string[] => readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? files(join(dir, n)) : /\.tsx?$/.test(n) && !n.endsWith('.d.ts') ? [join(dir, n)] : []))
const catalog = messages as Record<string, string>

// Texty UI jen jako klíče katalogu, nikdy natvrdo (ADR-96, ADR-108). Formátování jen přes useI18n (ADR-180).
describe('katalog textů webu', () => {
  it('každý klíč z kódu je v katalogu a dynamické klíče mají všechny hodnoty výčtu', () => {
    const missing: string[] = []
    for (const f of files(SRC)) {
      const code = readFileSync(f, 'utf8')
      for (const m of code.matchAll(/['`](web\.[a-z_]+\.[a-z_]+)['`]/g)) if (!(m[1]! in catalog)) missing.push(m[1]!)
    }
    expect(missing).toEqual([])
    const families: Record<string, string[]> = {
      'web.state': ['none', 'pending', 'granted', 'withdrawn', 'objected'],
      'web.action': ['request', 'grant', 'withdraw', 'unsubscribe', 'object'],
      'web.channel': ['form', 'double_opt_in', 'preference_center', 'one_click', 'admin', 'complaint', 'erasure', 'journal_replay'],
      'web.suppression_reason': ['manual', 'hard_bounce', 'soft_bounce', 'complaint', 'erasure'],
      'web.source': ['form', 'crm', 'api'],
      'web.attribute_type': ['string', 'number', 'boolean', 'date', 'datetime', 'string_list'],
      'web.mapping_purpose': ['segmentation', 'personalization'],
      'web.mapping_status': ['active', 'archived'],
      'web.mapping_warning': ['text_too_long', 'not_a_number', 'number_out_of_range', 'other_currency', 'not_a_boolean', 'not_a_date', 'not_a_datetime', 'list_too_long', 'unexpected_type'],
      'web.not_mappable': ['subscriber_address', 'not_needed_for_email', 'free_text', 'synced_separately', 'managed_by_marketing', 'archived', 'unsupported_type'],
      'web.recalc_state': ['queued', 'running', 'done', 'failed'],
      'web.crm_entity': ['contact', 'lead'],
      'web.erasure_reason': ['subject_request', 'objection', 'unlawful_processing', 'retention_expired'],
      'web.erasure_state': ['pending', 'completed', 'rejected', 'withdrawn'],
      'web.erasure_rejection': ['identity_not_verified', 'legal_retention', 'duplicate_request'],
      'web.templates.block_': ['heading', 'text', 'image', 'button', 'divider', 'spacer', 'columns', 'footer'],
      'web.templates.align_': ['left', 'center', 'right'],
      'web.templates.padding_': ['none', 'small', 'medium', 'large'],
      'web.campaign_status': ['draft', 'scheduled', 'sending', 'sent', 'cancelled', 'failed'],
      'web.campaign_failure': ['segment_invalid', 'segment_archived', 'template_invalid', 'purpose_invalid', 'sender_identity_missing', 'sender_not_configured', 'too_many_recipients'],
      'web.operator': ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'between', 'in', 'not_in', 'contains', 'starts_with', 'is_empty', 'is_not_empty'],
      'web.segment_group': ['subscriber', 'attribute', 'consent', 'delivery', 'engagement'],
      'web.segment_field': ['locale', 'source', 'created_at', 'confirmed_at', 'crm_contact_linked', 'crm_lead_linked', 'suppressed', 'clicks_30d', 'last_click_at', 'last_open_at', 'campaigns_received_30d', 'last_campaign_sent_at', 'score', 'score_handover', 'crm_won_at'],
      'web.delivery_provider': ['disabled', 'memory', 'ses'],
      'web.delivery_state': ['running', 'active', 'slowed', 'paused', 'blocked'],
      'web.delivery_reason': ['bounce_rate', 'complaint_rate', 'manual', 'provider_account'],
      'web.delivery_stream': ['transactional', 'bulk'],
      'web.domain_check': ['verified', 'pending', 'failed', 'not_configured'],
      'web.rate_level': ['not_evaluated', 'small_sample', 'ok', 'slow', 'pause'],
      'web.delivery.rate_': ['bounce', 'complaint'],
      'web.sequence_status': ['draft', 'active', 'paused', 'archived'],
      'web.sequence_step': ['email', 'wait', 'wait_event', 'branch', 'crm_task', 'crm_activity', 'score', 'exit'],
      'web.scoring_event': ['email_click', 'email_open', 'landing_visit', 'form_confirmed', 'crm_lead_status', 'crm_lead_converted', 'crm_deal_created', 'crm_deal_won', 'crm_deal_lost', 'crm_activity'],
      'web.scoring_event_hint': ['email_click', 'email_open', 'landing_visit', 'form_confirmed', 'crm_lead_status', 'crm_lead_converted', 'crm_deal_created', 'crm_deal_won', 'crm_deal_lost', 'crm_activity'],
      'web.score_source': ['email_click', 'email_open', 'landing_visit', 'form_confirmed', 'crm_lead_status', 'crm_lead_converted', 'crm_deal_created', 'crm_deal_won', 'crm_deal_lost', 'crm_activity', 'sequence_step', 'crm_disqualified', 'recalculation'],
      'web.handover_state': ['none', 'pending', 'done', 'blocked', 'failed'],
      'web.handover_code': ['crm_not_connected', 'name_missing', 'fields_missing', 'locked', 'erased', 'no_record', 'crm_rejected', 'dead_letter'],
      'web.crm_field_status': ['ok', 'missing', 'not_owned', 'wrong_type', 'unknown'],
      'web.disqualified_action': ['reset_and_stop', 'none'],
      'web.policy': ['mql_threshold', 'score_half_life_days', 'score_open_max_points', 'score_crm_sync_min_delta', 'score_history_retention_days', 'score_disqualified_action'],
      'web.sequence_trigger': ['manual', 'segment_entry', 'form_submitted', 'crm_lead_status', 'crm_activity'],
      'web.sequence_trigger_hint': ['manual', 'segment_entry', 'form_submitted', 'crm_lead_status', 'crm_activity'],
      'web.sequence_event': ['crm_reply', 'lead_status', 'form_submitted'],
      'web.sequence_direction': ['inbound', 'outbound', 'any'],
      'web.sequence_on_timeout': ['continue', 'exit'],
      'web.sequence_reentry': ['never', 'after_exit'],
      'web.sequence_reply_to': ['owner', 'none'],
      'web.sequence_reason': ['content_error', 'data_error', 'legal', 'business', 'other'],
      'web.sequence_run_status': ['active', 'completed', 'stopped'],
      'web.sequence_exit': ['completed', 'goal_met', 'wait_timeout', 'unsubscribed', 'consent_withdrawn', 'no_consent', 'suppressed', 'erased', 'locked', 'handed_over', 'replied', 'lead_status', 'manual', 'sequence_archived'],
      'web.sequence_outcome': ['queued', 'sent', 'skipped', 'failed', 'done', 'then', 'else', 'event', 'timeout'],
      'web.sequence_step_state': ['ready', 'waiting_time', 'waiting_event', 'waiting_delivery', 'crm_pending'],
      'web.lead_status': ['new', 'contacted', 'qualified', 'disqualified', 'converted'],
      'web.sequences.add_in_': ['then', 'else'],
      'web.sequences.branch_': ['then', 'else'],
      'web.sequences.pause_': ['title', 'text'],
      'web.sequences.resume_': ['title', 'text'],
      'web.sequences.archive_': ['title', 'text'],
      'web.sequences.paused_': ['notice'],
      'web.sequences.resumed_': ['notice'],
      'web.sequences.archived_': ['notice'],
      'web.campaigns.stat_': ['recipients', 'sent', 'queued', 'failed', 'cancelled', 'skipped_no_consent', 'skipped_suppressed', 'skipped_locked', 'skipped_erased', 'excluded_no_consent', 'excluded_suppressed', 'excluded_locked', 'outcome_delivered', 'outcome_bounced', 'outcome_complained', 'outcome_rejected', 'clicks_unique', 'clicks_total', 'clicks_suspected_bot', 'opens_unique', 'opens_total', 'opens_machine'],
      'web.pause_reason': ['reputation_investigation', 'content_review', 'list_quality', 'provider_issue', 'planned_maintenance', 'other'],
      'web.resume_reason': ['cause_resolved', 'false_alarm', 'provider_resolved', 'maintenance_finished', 'other'],
    }
    for (const [prefix, values] of Object.entries(families))
      for (const v of values) {
        const key = prefix.endsWith('_') ? `${prefix}${v}` : `${prefix}.${v}`
        expect(catalog[key], key).toBeTruthy()
      }
  })

  it('kód webu neformátuje ručně a nemá text natvrdo v JSX', () => {
    const bad: string[] = []
    for (const f of files(SRC)) {
      const code = readFileSync(f, 'utf8')
      if (/new Intl\.|toLocale(Date|Time)?String\(/.test(code)) bad.push(`${f}: ruční formátování`)
      // Text mezi značkami JSX. Generika TypeScriptu (api.get<Page>(...)) obsahují závorky a dvojtečky, proto se vynechají.
      if (f.endsWith('.tsx')) for (const m of code.matchAll(/<[A-Za-z][\w.]*(?:\s[^<>]*)?>([^<>{}()=;:|&]*[A-Za-zÁ-ž]{2}[^<>{}()=;:|&]*)</g)) bad.push(`${f}: text ${m[1]!.trim()}`)
    }
    expect(bad).toEqual([])
  })
})
