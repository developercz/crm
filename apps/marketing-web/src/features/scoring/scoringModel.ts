import { defaultFilter, issueMessageKey, validateRule, SCORING_EVENTS, type RuleDefinition, type ScoringEvent } from '@crm/scoring'
import type { Limits } from '@crm/conditions'
import type { EditorField } from '../conditions/conditionModel'

// Pravidla editoru pravidel bodů (ADR-319). Kontrola před uložením je stejná funkce sdíleného balíčku @crm/scoring
// jako v API se stejnými cestami chyb (definition.filter.lead_statuses). Existenci formuláře ověří až API.

export type Translate = (key: string, params?: Record<string, string | number>) => string
export type FieldIssue = { field: string; message: string }

export const EVENTS: readonly ScoringEvent[] = SCORING_EVENTS
// Politiky skórování na obrazovce Skórování. Čte je mk:settings:read, mění mk:settings:admin (ADR-311).
export const THRESHOLD_KEYS = ['mql_threshold', 'score_half_life_days', 'score_open_max_points', 'score_crm_sync_min_delta', 'score_history_retention_days'] as const
export const DISQUALIFIED_ACTIONS = ['reset_and_stop', 'none'] as const
export const HANDOVER_STATES = ['none', 'pending', 'done', 'blocked', 'failed'] as const

// Nová událost pravidla dostane výchozí filtr, aby se neposílaly klíče jiné události.
export function withEvent(def: RuleDefinition, event: ScoringEvent): RuleDefinition {
  return { ...def, event, filter: defaultFilter(event), cap: event === 'email_open' ? null : def.cap }
}

// Body a strop z textu polí. Neplatný text dá NaN a kontrola ho odmítne se stejnou cestou jako API.
export const parseInteger = (v: string) => (/^-?\d{1,5}$/.test(v.trim()) ? Number(v.trim()) : Number.NaN)

export function validateRuleDraft(def: RuleDefinition, opts: { openMaxPoints: number; fields: readonly EditorField[]; limits: Limits; name: string }, t: Translate): FieldIssue[] {
  const issues = validateRule(def, { openMaxPoints: opts.openMaxPoints, conditionFields: opts.fields, conditionLimits: opts.limits, crmAvailable: null }).map((i) => ({ field: i.path, message: t(issueMessageKey(i.code), i.params) }))
  if (!opts.name.trim()) issues.unshift({ field: 'name', message: t('api.schema.min_length', { limit: 1 }) })
  return issues
}

export const errorAt = (issues: readonly FieldIssue[], field: string) => issues.filter((i) => i.field === field).map((i) => i.message)
