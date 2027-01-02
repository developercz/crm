import type { Condition } from '@crm/conditions'

// Model automatické řady (ADR-300). Definice je strom kroků: větev má seznamy then a else a po jejich konci běh
// pokračuje krokem za větví. Cykly tak vzniknout nemohou, každý krok proběhne v běhu nejvýš jednou a id kroku je
// zároveň klíč idempotence kroku v běhu. Tvar odpovídá schématu SequenceDefinition kontraktu Marketingu v0.9.

export type Duration = { days: number; hours: number; minutes: number }
export type LeadStatus = 'new' | 'contacted' | 'qualified' | 'disqualified' | 'converted'
export const LEAD_STATUSES: readonly LeadStatus[] = ['new', 'contacted', 'qualified', 'disqualified', 'converted']

export type Trigger =
  | { type: 'segment_entry'; segment_id: string; include_existing: boolean }
  | { type: 'form_submitted'; form_id: string }
  | { type: 'crm_lead_status'; statuses: LeadStatus[] }
  | { type: 'crm_activity'; direction: 'inbound' | 'outbound' | 'any' }
  | { type: 'manual' }
export type TriggerType = Trigger['type']
export const TRIGGER_TYPES: readonly TriggerType[] = ['segment_entry', 'form_submitted', 'crm_lead_status', 'crm_activity', 'manual']

export type EmailStep = { id: string; kind: 'email'; template_id: string; template_version: number | null; reply_to: 'owner' | 'none' }
export type WaitStep = { id: string; kind: 'wait'; duration: Duration }
export type WaitEvent = 'crm_reply' | 'lead_status' | 'form_submitted'
export const WAIT_EVENTS: readonly WaitEvent[] = ['crm_reply', 'lead_status', 'form_submitted']
export type WaitEventStep = { id: string; kind: 'wait_event'; event: WaitEvent; lead_statuses?: LeadStatus[]; form_id?: string; timeout: Duration; on_timeout: 'continue' | 'exit' }
export type BranchStep = { id: string; kind: 'branch'; condition: Condition; then: Step[]; else: Step[] }
export type CrmTaskStep = { id: string; kind: 'crm_task'; title: string; due_in: Duration }
export type CrmActivityStep = { id: string; kind: 'crm_activity'; subject: string }
export type ExitStep = { id: string; kind: 'exit' }
// Zápis skóre: přičte nebo odečte body skóre odběratele s důvodem krok řady (ADR-315). Zápis atributu přijde až
// s vlastními atributy Marketingu, dnes má odběratel jen atributy z CRM, které Marketing nemění (ADR-224).
export type ScoreStep = { id: string; kind: 'score'; points: number }
export type Step = EmailStep | WaitStep | WaitEventStep | BranchStep | CrmTaskStep | CrmActivityStep | ScoreStep | ExitStep
export type StepKind = Step['kind']
export const STEP_KINDS: readonly StepKind[] = ['email', 'wait', 'wait_event', 'branch', 'crm_task', 'crm_activity', 'score', 'exit']

export type Definition = {
  purpose_key: string
  trigger: Trigger
  goal: Condition | null
  exit: { on_reply: boolean; on_lead_statuses: LeadStatus[] }
  reentry: 'never' | 'after_exit'
  steps: Step[]
}

// Technické meze stromu, ne obchodní pravidla: hloubka vnoření větví a délka textů. Počet kroků je politika
// sequence_max_steps.
export const LIMITS = { depth: 4, title: 200, subject: 300, maxDurationMinutes: 365 * 24 * 60, scorePoints: 100 } as const
export const STEP_ID_PATTERN = /^[a-z][a-z0-9_]{0,39}$/
export const PURPOSE_KEY_PATTERN = /^[a-z][a-z0-9_]{1,39}$/
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export const durationMinutes = (d: Duration) => d.days * 1440 + d.hours * 60 + d.minutes

// Nová prázdná definice pro editor: ruční spouštěč, jeden krok e-mailu k doplnění, odpověď a stav leadu ukončí běh.
export function emptyDefinition(purposeKey = ''): Definition {
  return { purpose_key: purposeKey, trigger: { type: 'manual' }, goal: null, exit: { on_reply: true, on_lead_statuses: ['qualified', 'converted', 'disqualified'] }, reentry: 'never', steps: [] }
}
