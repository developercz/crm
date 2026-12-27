import { checkCondition, isEmpty, NO_VALUE, OPERATORS_BY_TYPE, type CheckError, type Condition, type ConditionField, type Limits, type Operator, type Predicate } from '@crm/conditions'
import type { RecordField, ValidationRule, ValidationRuleCreate, ValidationRuleOperation, ValidationRuleUpdate } from '../../api/types'
import type { I18n } from '../../i18n/I18n'

// Editor validačního pravidla (ADR-200). Podmínka se v editoru drží jako strom skupin a řádků se surovými texty vstupů,
// převod na ValidationCondition hlásí chyby se stejnými cestami a klíči textů jako API (condition.all.0.value).

export type PredDraft = { kind: 'pred'; id: string; field: string; op: Operator | ''; previous: boolean; text: string; text2: string; list: string[]; currency: string; relative: boolean }
export type GroupDraft = { kind: 'group'; id: string; mode: 'all' | 'any'; negate: boolean; children: NodeDraft[] }
export type NodeDraft = PredDraft | GroupDraft

export type RuleDraft = {
  name: string
  description: string
  active: boolean
  operations: ValidationRuleOperation[]
  root: GroupDraft
  error_field: string
  message: string
  message_translations: Record<string, string>
}

export type DraftError = { field: string; key: string; params?: Record<string, string | number | string[]> }

let seq = 0
const nextId = () => `n${++seq}`

export const newPredicate = (field = ''): PredDraft => ({ kind: 'pred', id: nextId(), field, op: '', previous: false, text: '', text2: '', list: [], currency: 'CZK', relative: false })
export const newGroup = (mode: 'all' | 'any' = 'all'): GroupDraft => ({ kind: 'group', id: nextId(), mode, negate: false, children: [newPredicate()] })

export const newRuleDraft = (): RuleDraft => ({ name: '', description: '', active: true, operations: ['create', 'update'], root: newGroup(), error_field: '', message: '', message_translations: {} })

// Operátory nabízené editorem. U odkazu se známým druhem záznamu editor nabídne výběr záznamu hledáním nebo ze seznamu
// a pravidlo uloží jen id (ADR-209). Odkaz bez druhu by šlo zadat jen jako id, proto má jen operátory bez hodnoty.
export function editorOperators(f: Pick<RecordField, 'type' | 'ref'> | undefined): readonly Operator[] {
  if (!f) return []
  if (f.type === 'ref' && !f.ref) return NO_VALUE
  return OPERATORS_BY_TYPE[f.type]
}

const isMoney = (v: unknown): v is { amount: string; currency: string } => typeof v === 'object' && v !== null && 'amount' in v && 'currency' in v
const isRelative = (v: unknown): v is { today_offset_days: number } => typeof v === 'object' && v !== null && 'today_offset_days' in v

function valueText(f: RecordField | undefined, v: unknown, i18n: I18n): string {
  if (v === undefined || v === null) return ''
  if (!f) return String(v)
  if (f.type === 'number') return i18n.decimalInput(String(v))
  if (f.type === 'money' && isMoney(v)) return i18n.decimalInput(v.amount)
  if (f.type === 'date' && isRelative(v)) return String(v.today_offset_days)
  if (f.type === 'datetime') return i18n.zonedInput(String(v))
  return String(v)
}

// Uložená podmínka do stromu editoru.
export function fromCondition(c: Condition, fields: readonly RecordField[], i18n: I18n): GroupDraft {
  const byKey = new Map(fields.map((f) => [f.key, f]))
  const node = (x: Condition): NodeDraft => {
    if ('all' in x || 'any' in x) {
      const mode = 'all' in x ? 'all' : 'any'
      return { kind: 'group', id: nextId(), mode, negate: false, children: ('all' in x ? x.all : x.any).map(node) }
    }
    if ('not' in x) {
      const inner = node(x.not)
      if (inner.kind === 'group' && !inner.negate) return { ...inner, negate: true }
      return { kind: 'group', id: nextId(), mode: 'all', negate: true, children: [inner] }
    }
    const p = x as Predicate
    const f = byKey.get(p.field)
    const d = newPredicate(p.field)
    d.op = p.op
    d.previous = p.previous === true
    if (Array.isArray(p.value)) {
      if (p.op === 'between') {
        d.text = valueText(f, p.value[0], i18n)
        d.text2 = valueText(f, p.value[1], i18n)
        d.relative = isRelative(p.value[0])
        if (isMoney(p.value[0])) d.currency = p.value[0].currency
      } else d.list = p.value.map(String)
    } else {
      d.text = valueText(f, p.value, i18n)
      d.relative = isRelative(p.value)
      if (isMoney(p.value)) d.currency = p.value.currency
    }
    return d
  }
  const root = node(c)
  return root.kind === 'group' ? root : { kind: 'group', id: nextId(), mode: 'all', negate: false, children: [root] }
}

export function draftOfRule(r: ValidationRule, fields: readonly RecordField[], i18n: I18n): RuleDraft {
  return {
    name: r.name,
    description: r.description ?? '',
    active: r.active,
    operations: [...r.operations],
    root: fromCondition(r.condition as Condition, fields, i18n),
    error_field: r.error_field,
    message: r.message,
    message_translations: { ...r.message_translations },
  }
}

// Strom editoru na podmínku. Hodnotu, kterou nejde přečíst (číslo, částka, den), hlásí jako value_type na cestě hodnoty.
export function toCondition(root: GroupDraft, fields: readonly RecordField[], i18n: I18n): { condition: Condition; errors: DraftError[] } {
  const byKey = new Map(fields.map((f) => [f.key, f]))
  const errors: DraftError[] = []
  const scalar = (f: RecordField, text: string, d: PredDraft, at: string): unknown => {
    const bad = () => {
      errors.push({ field: at, key: 'api.validation_rules.value_type' })
      return text
    }
    switch (f.type) {
      case 'number': {
        const v = i18n.parseDecimal(text, { maxFraction: 6, negative: true })
        return v === null ? bad() : v
      }
      case 'money': {
        const negative = /^[-\u2212]/.test(text.trim())
        const v = i18n.parseAmount(text.trim().replace(/^[-\u2212]\s*/, ''))
        return v === null ? bad() : { amount: negative && v !== '0.00' ? `-${v}` : v, currency: d.currency }
      }
      case 'date': {
        if (!d.relative) return text
        return /^-?\d{1,5}$/.test(text.trim()) ? { today_offset_days: Number(text.trim()) } : bad()
      }
      case 'datetime':
        return text ? i18n.instant(text) : text
      case 'boolean':
        return text === 'true' ? true : text === 'false' ? false : bad()
      default:
        return text
    }
  }
  const node = (n: NodeDraft, at: string): Condition => {
    if (n.kind === 'group') {
      const inner = n.negate ? `${at}.not` : at
      const children = n.children.map((c, i) => node(c, `${inner}.${n.mode}.${i}`))
      const group = (n.mode === 'all' ? { all: children } : { any: children }) as Condition
      return n.negate ? { not: group } : group
    }
    const f = byKey.get(n.field)
    const p: Predicate = { field: n.field, op: n.op as Operator }
    if (n.previous && n.op !== 'changed') p.previous = true
    if (!f || !n.op || NO_VALUE.includes(n.op)) return p
    if (n.op === 'in' || n.op === 'not_in') {
      p.value = f.type === 'string' ? n.text.split(',').map((x) => x.trim()).filter(Boolean) : n.list
      return p
    }
    if (n.op === 'between') {
      p.value = [scalar(f, n.text.trim(), n, `${at}.value.0`), scalar(f, n.text2.trim(), n, `${at}.value.1`)]
      return p
    }
    if (isEmpty(n.text.trim())) return p
    p.value = scalar(f, n.text.trim(), n, `${at}.value`)
    return p
  }
  return { condition: node(root, 'condition'), errors }
}

const condFields = (fields: readonly RecordField[]): ConditionField[] => fields.filter((f) => !f.archived).map((f) => ({ key: f.key, type: f.type, ...(f.values ? { values: f.values } : {}) }))

// Kontrola celého pravidla v prohlížeči stejnou statickou kontrolou jako API. Chyby jdou k polím editoru podle cesty.
export function ruleDraftErrors(d: RuleDraft, entity: string, fields: readonly RecordField[], limits: Limits, i18n: I18n): { errors: DraftError[]; condition: Condition } {
  const { condition, errors } = toCondition(d.root, fields, i18n)
  const out: DraftError[] = [...errors]
  if (!d.name.trim()) out.push({ field: 'name', key: 'validation_rules.name_required' })
  if (!d.message.trim()) out.push({ field: 'message', key: 'validation_rules.message_required' })
  if (!d.operations.length) out.push({ field: 'operations', key: 'validation_rules.operations_required' })
  if (d.operations.includes('transition') && entity !== 'lead' && entity !== 'deal') out.push({ field: 'operations', key: 'api.validation_rules.transition_jen_lead_a_obchod' })
  if (!condFields(fields).some((f) => f.key === d.error_field)) out.push({ field: 'error_field', key: 'validation_rules.error_field_required' })
  const known = new Set(out.map((e) => e.field))
  for (const e of checkCondition(condition, condFields(fields), limits)) if (!known.has(e.path)) out.push(fromCheck(e))
  return { errors: out, condition }
}

const fromCheck = (e: CheckError): DraftError => ({ field: e.path, key: `api.validation_rules.${e.code}`, ...(e.params ? { params: e.params } : {}) })

export function toCreate(entity: ValidationRuleCreate['entity'], d: RuleDraft, condition: Condition): ValidationRuleCreate {
  return {
    entity,
    name: d.name.trim(),
    description: d.description.trim() || null,
    active: d.active,
    operations: d.operations,
    condition: condition as ValidationRuleCreate['condition'],
    error_field: d.error_field,
    message: d.message.trim(),
    message_translations: Object.fromEntries(Object.entries(d.message_translations).filter(([, v]) => v.trim())),
  }
}

// Úprava posílá jen změněné vlastnosti. Neměněnou podmínku API znovu neověřuje, takže archivace pole pravidlo nerozbije.
export function toUpdate(rule: ValidationRule, d: RuleDraft, condition: Condition): ValidationRuleUpdate {
  const next = toCreate(rule.entity, d, condition)
  const out: ValidationRuleUpdate = {}
  if (next.name !== rule.name) out.name = next.name
  if ((next.description ?? null) !== (rule.description ?? null)) out.description = next.description ?? null
  if (next.active !== rule.active) out.active = next.active!
  if (JSON.stringify(next.operations) !== JSON.stringify(rule.operations)) out.operations = next.operations
  if (JSON.stringify(next.condition) !== JSON.stringify(rule.condition)) out.condition = next.condition
  if (next.error_field !== rule.error_field) out.error_field = next.error_field
  if (next.message !== rule.message) out.message = next.message
  if (JSON.stringify(next.message_translations) !== JSON.stringify(rule.message_translations)) out.message_translations = next.message_translations ?? {}
  return out
}

// Úprava stromu: změna, odebrání a přidání uzlu podle id.
export function updateNode(root: GroupDraft, id: string, fn: (n: NodeDraft) => NodeDraft | null): GroupDraft {
  const walk = (n: NodeDraft): NodeDraft | null => {
    if (n.id === id) return fn(n)
    if (n.kind === 'pred') return n
    return { ...n, children: n.children.map(walk).filter((c): c is NodeDraft => c !== null) }
  }
  return walk(root) as GroupDraft
}
