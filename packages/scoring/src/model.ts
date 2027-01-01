import type { Condition } from '@crm/conditions'

// Model pravidla bodů skórování (ADR-310). Pravidlo je konfigurace tenanta: událost, filtr podle události, volitelná
// podmínka jazyka podmínek nad poli segmentů, body a volitelný strop bodů za období. Tvar odpovídá schématu
// ScoringRuleDefinition kontraktu Marketingu v0.8.

export type ScoringEvent =
  | 'email_click'
  | 'email_open'
  | 'landing_visit'
  | 'form_confirmed'
  | 'crm_lead_status'
  | 'crm_lead_converted'
  | 'crm_deal_created'
  | 'crm_deal_won'
  | 'crm_deal_lost'
  | 'crm_activity'
export const SCORING_EVENTS: readonly ScoringEvent[] = ['email_click', 'email_open', 'landing_visit', 'form_confirmed', 'crm_lead_status', 'crm_lead_converted', 'crm_deal_created', 'crm_deal_won', 'crm_deal_lost', 'crm_activity']
// Události ze signálů CRM. Bez připojeného CRM je pravidlo nesmyslné, kontrola ho odmítne.
export const CRM_EVENTS: readonly ScoringEvent[] = ['crm_lead_status', 'crm_lead_converted', 'crm_deal_created', 'crm_deal_won', 'crm_deal_lost', 'crm_activity']
// Události z měření. Bez souhlasu s měřením nevzniknou, skóre pak stojí jen na formulářích a CRM (ADR-230 bod 1).
export const TRACKING_EVENTS: readonly ScoringEvent[] = ['email_click', 'email_open', 'landing_visit']

// Stavy leadu, za které jde dát body. Nový lead je jeho vznik, převod má vlastní událost a diskvalifikaci řídí politika
// score_disqualified_action (ADR-314).
export type RuleLeadStatus = 'contacted' | 'qualified'
export const RULE_LEAD_STATUSES: readonly RuleLeadStatus[] = ['contacted', 'qualified']
export type ActivityDirection = 'inbound' | 'outbound' | 'any'

export type RuleFilter = {
  // form_confirmed: jen potvrzení z tohoto formuláře, null z kteréhokoli.
  form_id?: string | null
  // crm_lead_status: jen změna na některý z těchto stavů.
  lead_statuses?: RuleLeadStatus[]
  // crm_activity: směr aktivity.
  direction?: ActivityDirection
}

export type RuleCap = { points: number; days: number }

export type RuleDefinition = {
  event: ScoringEvent
  filter: RuleFilter
  condition: Condition | null
  points: number
  cap: RuleCap | null
}

// Technické meze, ne obchodní pravidla. Strop bodů za otevření je politika score_open_max_points.
export const LIMITS = { points: 100, capPoints: 10_000, capDays: 365 } as const
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

// Nové pravidlo pro editor: body za klik bez stropu.
export function emptyRule(): RuleDefinition {
  return { event: 'email_click', filter: {}, condition: null, points: 5, cap: null }
}

// Filtr, který událost používá. Editor ho nabízí a kontrola odmítne jiné klíče.
export function filterKeys(event: ScoringEvent): (keyof RuleFilter)[] {
  if (event === 'form_confirmed') return ['form_id']
  if (event === 'crm_lead_status') return ['lead_statuses']
  if (event === 'crm_activity') return ['direction']
  return []
}

// Výchozí filtr pro událost v editoru.
export function defaultFilter(event: ScoringEvent): RuleFilter {
  if (event === 'form_confirmed') return { form_id: null }
  if (event === 'crm_lead_status') return { lead_statuses: ['qualified'] }
  if (event === 'crm_activity') return { direction: 'inbound' }
  return {}
}
