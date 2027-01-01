import { issueMessageKey, validateDefinition, walk, type Definition, type Duration, type Step, type StepKind } from '@crm/sequences'
import type { Limits } from '@crm/conditions'
import type { EditorField } from '../conditions/conditionModel'

// Pravidla editoru řad (ADR-307). Definice je strom kroků ze sdíleného balíčku @crm/sequences, kontrola před uložením
// je stejná funkce jako v API se stejnými cestami chyb (draft.steps.2.then.0.template_id). Odkazy na šablony, segmenty
// a formuláře ověří až API.

export type Translate = (key: string, params?: Record<string, string | number>) => string
export type FieldIssue = { field: string; message: string }
export type Place = { parentId: string | null; branch: 'then' | 'else' | null }

export const ADDABLE: readonly StepKind[] = ['email', 'wait', 'wait_event', 'branch', 'crm_task', 'crm_activity', 'score', 'exit']
const EMPTY_DURATION: Duration = { days: 1, hours: 0, minutes: 0 }

// Nové id kroku jedinečné v řadě: druh a pořadové číslo.
export function newStepId(def: Definition, kind: StepKind): string {
  const ids = new Set(walk(def).map((l) => l.step.id))
  for (let i = 1; ; i++) if (!ids.has(`${kind}_${i}`)) return `${kind}_${i}`
}

export function newStep(def: Definition, kind: StepKind): Step {
  const id = newStepId(def, kind)
  switch (kind) {
    case 'email':
      return { id, kind, template_id: '', template_version: null, reply_to: 'owner' }
    case 'wait':
      return { id, kind, duration: { ...EMPTY_DURATION } }
    case 'wait_event':
      return { id, kind, event: 'crm_reply', timeout: { days: 3, hours: 0, minutes: 0 }, on_timeout: 'continue' }
    case 'branch':
      return { id, kind, condition: { all: [] }, then: [], else: [] }
    case 'crm_task':
      return { id, kind, title: '', due_in: { ...EMPTY_DURATION } }
    case 'crm_activity':
      return { id, kind, subject: '' }
    case 'score':
      return { id, kind, points: 10 }
    case 'exit':
      return { id, kind }
  }
}

// Seznam kroků v daném místě stromu (kořen nebo větev then či else).
function listAt(def: Definition, place: Place): Step[] | null {
  if (!place.parentId) return def.steps
  const parent = walk(def).find((l) => l.step.id === place.parentId)?.step
  return parent && parent.kind === 'branch' && place.branch ? parent[place.branch] : null
}

const clone = (def: Definition): Definition => structuredClone(def)

export function addStep(def: Definition, place: Place, kind: StepKind): { def: Definition; id: string } {
  const next = clone(def)
  const step = newStep(next, kind)
  const list = listAt(next, place)
  if (!list) return { def, id: '' }
  // Nový krok jde před krok konec, za ním by nikdy neproběhl.
  const exitAt = list.findIndex((s) => s.kind === 'exit')
  if (exitAt >= 0 && kind !== 'exit') list.splice(exitAt, 0, step)
  else list.push(step)
  return { def: next, id: step.id }
}

export function removeStep(def: Definition, id: string): Definition {
  const next = clone(def)
  const l = walk(next).find((x) => x.step.id === id)
  if (l) l.list.splice(l.index, 1)
  return next
}

// Posun kroku o jedno místo ve stejném seznamu. Vrací null, když posun nejde.
export function moveStep(def: Definition, id: string, delta: -1 | 1): Definition | null {
  const next = clone(def)
  const l = walk(next).find((x) => x.step.id === id)
  if (!l) return null
  const to = l.index + delta
  if (to < 0 || to >= l.list.length) return null
  const [s] = l.list.splice(l.index, 1)
  l.list.splice(to, 0, s!)
  return next
}

export function updateStep(def: Definition, id: string, fn: (s: Step) => Step): Definition {
  const next = clone(def)
  const l = walk(next).find((x) => x.step.id === id)
  if (l) l.list[l.index] = fn(l.step)
  return next
}

export function findStep(def: Definition, id: string | null): { step: Step; path: string; depth: number } | null {
  if (!id) return null
  const l = walk(def, 'draft.steps').find((x) => x.step.id === id)
  return l ? { step: l.step, path: l.path, depth: l.depth } : null
}

// Kontrola konceptu stejnou funkcí jako API, texty z katalogu podle kódu.
export function validateDraft(def: Definition, opts: { fields: readonly EditorField[]; limits: Limits; maxSteps: number }, t: Translate, list: (items: string[]) => string): FieldIssue[] {
  const issues = validateDefinition(def, { maxSteps: opts.maxSteps, conditionFields: opts.fields, conditionLimits: opts.limits, crmAvailable: null })
  return issues.map((i) => ({ field: i.path, message: t(issueMessageKey(i.code), Object.fromEntries(Object.entries(i.params ?? {}).map(([k, v]) => [k, Array.isArray(v) ? list(v.map(String)) : v]))) }))
}

// Chyby podle kroku: chyba patří kroku s nejdelší cestou, která je jejím začátkem. Chyby podmínky větve zůstávají
// s cestou pro editor podmínky.
export function errorsByStep(def: Definition, errors: readonly FieldIssue[]): Map<string, FieldIssue[]> {
  const located = walk(def, 'draft.steps').sort((a, b) => b.path.length - a.path.length)
  const out = new Map<string, FieldIssue[]>()
  for (const e of errors) {
    const owner = located.find((l) => e.field === l.path || e.field.startsWith(`${l.path}.`))
    if (!owner) continue
    // Chyba v seznamu then nebo else patří vnořenému kroku, ne větvi.
    const rest = e.field.slice(owner.path.length)
    if (owner.step.kind === 'branch' && /^\.(then|else)\.\d/.test(rest)) continue
    out.set(owner.step.id, [...(out.get(owner.step.id) ?? []), e])
  }
  return out
}

export const durationText = (d: Duration, t: Translate) =>
  [d.days ? t('web.sequences.days', { count: d.days }) : null, d.hours ? t('web.sequences.hours', { count: d.hours }) : null, d.minutes ? t('web.sequences.minutes', { count: d.minutes }) : null].filter(Boolean).join(' ') || t('web.sequences.now')

// Body kroku zápisu skóre z textu pole. Neplatný text dá NaN a kontrola ho odmítne se stejnou cestou jako API.
export const parsePoints = (v: string) => (/^-?\d{1,4}$/.test(v.trim()) ? Number(v.trim()) : Number.NaN)

// Popisek kroku v seznamu: druh a nejdůležitější vlastnost.
export function stepSummary(step: Step, t: Translate, names: { template(id: string): string | null; form(id: string): string | null }): string {
  switch (step.kind) {
    case 'email':
      return names.template(step.template_id) ?? t('web.sequences.no_template')
    case 'wait':
      return durationText(step.duration, t)
    case 'wait_event':
      return t('web.sequences.wait_event_summary', { event: t(`web.sequence_event.${step.event}`), timeout: durationText(step.timeout, t) })
    case 'branch':
      return t('web.sequences.branch_summary', { then: step.then.length, else: step.else.length })
    case 'crm_task':
      return step.title || t('web.sequences.no_text')
    case 'crm_activity':
      return step.subject || t('web.sequences.no_text')
    case 'score':
      return t('web.sequences.score_summary', { points: step.points })
    case 'exit':
      return ''
  }
}
