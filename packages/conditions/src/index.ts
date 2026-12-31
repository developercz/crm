// Jazyk podmínek validačních pravidel a automatizace (ADR-200). Podmínka je strom JSON, ne text ani kód: skupiny all, any
// a not a predikáty nad jedním polem záznamu s operátorem z uzavřeného seznamu. Vyhodnocení nemá vedlejší účinky, nevolá
// nic mimo předaný záznam, nemá smyčky ani regulární výrazy, takže jeho čas roste jen s počtem uzlů a délkou seznamů,
// které omezuje statická kontrola. Stejný kód používá API při zápisu i web pro okamžitou zpětnou vazbu ve formuláři.
// Balíček nemá závislosti a nepoužívá API prohlížeče ani Node.

export type FieldType = 'string' | 'enum' | 'boolean' | 'ref' | 'user' | 'number' | 'money' | 'date' | 'datetime' | 'multi_enum'

export type Operator =
  | 'eq'
  | 'ne'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'between'
  | 'in'
  | 'not_in'
  | 'contains'
  | 'starts_with'
  | 'is_empty'
  | 'is_not_empty'
  | 'changed'

export const OPERATORS: readonly Operator[] = ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'between', 'in', 'not_in', 'contains', 'starts_with', 'is_empty', 'is_not_empty', 'changed']

// Operátory podle typu pole. Pořadí je pořadí nabídky v editoru.
export const OPERATORS_BY_TYPE: Readonly<Record<FieldType, readonly Operator[]>> = {
  string: ['eq', 'ne', 'contains', 'starts_with', 'in', 'not_in', 'is_empty', 'is_not_empty', 'changed'],
  enum: ['eq', 'ne', 'in', 'not_in', 'is_empty', 'is_not_empty', 'changed'],
  boolean: ['eq', 'is_empty', 'is_not_empty', 'changed'],
  ref: ['eq', 'ne', 'in', 'not_in', 'is_empty', 'is_not_empty', 'changed'],
  user: ['eq', 'ne', 'in', 'not_in', 'is_empty', 'is_not_empty', 'changed'],
  number: ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'between', 'is_empty', 'is_not_empty', 'changed'],
  money: ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'between', 'is_empty', 'is_not_empty', 'changed'],
  date: ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'between', 'is_empty', 'is_not_empty', 'changed'],
  datetime: ['gt', 'gte', 'lt', 'lte', 'between', 'is_empty', 'is_not_empty', 'changed'],
  multi_enum: ['in', 'not_in', 'is_empty', 'is_not_empty', 'changed'],
}

// Operátory bez hodnoty.
export const NO_VALUE: readonly Operator[] = ['is_empty', 'is_not_empty', 'changed']

export type Money = { amount: string; currency: string }
// Den relativně k dnešku v pásmu firmy, například -30 je před třiceti dny.
export type RelativeDay = { today_offset_days: number }

export type Predicate = { field: string; op: Operator; value?: unknown; previous?: boolean }
export type Condition = { all: Condition[] } | { any: Condition[] } | { not: Condition } | Predicate

// Pole, nad kterým jde psát podmínky: standardní pole entity podle kontraktu nebo vlastní pole pod klíčem custom.<klíč>.
export type ConditionField = { key: string; type: FieldType; values?: readonly string[] }

export type Limits = { maxNodes: number; maxDepth: number; maxList: number; maxText: number }
// Hloubka a délky jsou technické meze proti zahlcení zásobníku a paměti, počet uzlů mění politika (ADR-200).
export const DEFAULT_LIMITS: Limits = { maxNodes: 50, maxDepth: 6, maxList: 100, maxText: 500 }

// Chyba statické kontroly. code je klíč textu api.validation_rules.<code> v katalogu textů, path cesta v těle požadavku.
export type CheckError = { path: string; code: string; params?: Record<string, string | number | string[]> }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DECIMAL = /^-?\d{1,18}(\.\d{1,6})?$/
const AMOUNT = /^-?\d{1,16}\.\d{2}$/
const CURRENCY = /^[A-Z]{3}$/
const DATE = /^\d{4}-\d{2}-\d{2}$/
const DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/
const MAX_OFFSET_DAYS = 36500

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

function validDate(s: string): boolean {
  if (!DATE.test(s)) return false
  const d = new Date(`${s}T00:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
}

const validDateTime = (s: string) => DATETIME.test(s) && !Number.isNaN(Date.parse(s))
const isRelativeDay = (v: unknown): v is RelativeDay =>
  isObject(v) && Object.keys(v).length === 1 && Number.isInteger(v.today_offset_days) && Math.abs(v.today_offset_days as number) <= MAX_OFFSET_DAYS
const isMoney = (v: unknown): v is Money =>
  isObject(v) && Object.keys(v).length === 2 && typeof v.amount === 'string' && AMOUNT.test(v.amount) && typeof v.currency === 'string' && CURRENCY.test(v.currency)

export const isGroup = (c: Condition): c is { all: Condition[] } | { any: Condition[] } => 'all' in c || 'any' in c
export const isNot = (c: Condition): c is { not: Condition } => 'not' in c
export const isPredicate = (c: Condition): c is Predicate => 'field' in c

// ---------- statická kontrola ----------

// Volby kontroly. previous false je podmínka bez stavu před zápisem (segment odběratelů, viditelnost bloku šablony,
// ADR-282): operátor changed a příznak previous tam nemají význam a kontrola je odmítne.
export type CheckOptions = { previous?: boolean }

// Operátory typu pole podle kontextu podmínky. Bez stavu před zápisem není changed.
export function operatorsFor(type: FieldType, options: CheckOptions = {}): readonly Operator[] {
  return options.previous === false ? OPERATORS_BY_TYPE[type].filter((o) => o !== 'changed') : OPERATORS_BY_TYPE[type]
}

// Ověří podmínku proti polím entity a mezím (ADR-200). Vrací všechny chyby s cestou, prázdný seznam znamená platnou podmínku.
// Kontroluje tvar uzlu, známé pole, operátor podle typu, hodnotu podle typu a operátoru, počet uzlů, hloubku a délku seznamů.
export function checkCondition(condition: unknown, fields: readonly ConditionField[], limits: Limits = DEFAULT_LIMITS, path = 'condition', options: CheckOptions = {}): CheckError[] {
  const byKey = new Map(fields.map((f) => [f.key, f]))
  const errors: CheckError[] = []
  let nodes = 0

  const visit = (node: unknown, at: string, depth: number) => {
    nodes += 1
    if (depth > limits.maxDepth) {
      errors.push({ path: at, code: 'too_deep', params: { max: limits.maxDepth } })
      return
    }
    if (!isObject(node)) {
      errors.push({ path: at, code: 'invalid_node' })
      return
    }
    const keys = Object.keys(node)
    if ('all' in node || 'any' in node) {
      const kind = 'all' in node ? 'all' : 'any'
      if (keys.length !== 1) errors.push({ path: at, code: 'invalid_node' })
      const items = node[kind]
      if (!Array.isArray(items) || items.length === 0) {
        errors.push({ path: `${at}.${kind}`, code: 'empty_group' })
        return
      }
      items.forEach((child, i) => visit(child, `${at}.${kind}.${i}`, depth + 1))
      return
    }
    if ('not' in node) {
      if (keys.length !== 1) errors.push({ path: at, code: 'invalid_node' })
      visit(node.not, `${at}.not`, depth + 1)
      return
    }
    if (!('field' in node) || typeof node.field !== 'string' || typeof node.op !== 'string' || keys.some((k) => !['field', 'op', 'value', 'previous'].includes(k))) {
      errors.push({ path: at, code: 'invalid_node' })
      return
    }
    const field = byKey.get(node.field)
    if (!field) {
      errors.push({ path: `${at}.field`, code: 'unknown_field', params: { field: node.field } })
      return
    }
    const op = node.op as Operator
    if (!operatorsFor(field.type, options).includes(op)) {
      errors.push({ path: `${at}.op`, code: 'operator_not_allowed', params: { op: node.op, type: field.type } })
      return
    }
    if (node.previous !== undefined && (typeof node.previous !== 'boolean' || (node.previous && op === 'changed') || (node.previous && options.previous === false))) {
      errors.push({ path: `${at}.previous`, code: 'previous_not_allowed' })
    }
    if (NO_VALUE.includes(op)) {
      if (node.value !== undefined) errors.push({ path: `${at}.value`, code: 'value_not_allowed' })
      return
    }
    if (node.value === undefined) {
      errors.push({ path: `${at}.value`, code: 'value_required' })
      return
    }
    errors.push(...checkValue(field, op, node.value, `${at}.value`, limits))
  }

  visit(condition, path, 1)
  if (nodes > limits.maxNodes) errors.unshift({ path, code: 'too_many_nodes', params: { max: limits.maxNodes } })
  return errors
}

// Jedna skalární hodnota podle typu pole, bez seznamů.
function scalarError(field: ConditionField, v: unknown, limits: Limits): string | null {
  switch (field.type) {
    case 'string':
      return typeof v === 'string' && v.length >= 1 && v.length <= limits.maxText ? null : 'value_type'
    case 'enum':
    case 'multi_enum':
      if (typeof v !== 'string') return 'value_type'
      return field.values && !field.values.includes(v) ? 'value_not_in_enum' : null
    case 'boolean':
      return typeof v === 'boolean' ? null : 'value_type'
    case 'ref':
    case 'user':
      return typeof v === 'string' && UUID.test(v) ? null : 'value_type'
    case 'number':
      return (typeof v === 'string' && DECIMAL.test(v)) || (typeof v === 'number' && Number.isFinite(v)) ? null : 'value_type'
    case 'money':
      return isMoney(v) ? null : 'value_type'
    case 'date':
      return (typeof v === 'string' && validDate(v)) || isRelativeDay(v) ? null : 'value_type'
    case 'datetime':
      return typeof v === 'string' && validDateTime(v) ? null : 'value_type'
  }
}

function checkValue(field: ConditionField, op: Operator, value: unknown, at: string, limits: Limits): CheckError[] {
  const scalar = (v: unknown, p: string): CheckError[] => {
    const code = scalarError(field, v, limits)
    if (!code) return []
    return [{ path: p, code, params: code === 'value_not_in_enum' ? { values: [...(field.values ?? [])] } : { type: field.type } }]
  }
  if (op === 'in' || op === 'not_in') {
    if (!Array.isArray(value) || value.length === 0) return [{ path: at, code: 'value_list_required' }]
    if (value.length > limits.maxList) return [{ path: at, code: 'value_list_too_long', params: { max: limits.maxList } }]
    return value.flatMap((v, i) => scalar(v, `${at}.${i}`))
  }
  if (op === 'between') {
    if (!Array.isArray(value) || value.length !== 2) return [{ path: at, code: 'value_range_required' }]
    const errs = value.flatMap((v, i) => scalar(v, `${at}.${i}`))
    if (errs.length) return errs
    if (field.type === 'money' && (value[0] as Money).currency !== (value[1] as Money).currency) return [{ path: at, code: 'value_range_currency' }]
    // Relativní dny se porovnají až při vyhodnocení, pevné meze musí jít vzestupně.
    const lo = value[0]
    const hi = value[1]
    if (!isRelativeDay(lo) && !isRelativeDay(hi) && compareTyped(field.type, lo, hi, null) === 1) return [{ path: at, code: 'value_range_order' }]
    return []
  }
  if ((op === 'contains' || op === 'starts_with') && field.type !== 'string') return [{ path: at, code: 'value_type', params: { type: field.type } }]
  return scalar(value, at)
}

// ---------- vyhodnocení ----------

export type RecordValues = Readonly<Record<string, unknown>>
// today je dnešní den v pásmu firmy (YYYY-MM-DD), protože den lhůty a relativní dny jsou firemní pojem (ADR-180).
export type EvaluationContext = { today: string }

export const isEmpty = (v: unknown) => v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0)

// Záznam v rovném tvaru pro podmínky: standardní pole pod svým názvem a vlastní pole pod custom.<klíč>.
export function flattenRecord(record: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(record)) {
    if (k === 'custom') {
      if (isObject(v)) for (const [ck, cv] of Object.entries(v)) out[`custom.${ck}`] = cv
    } else out[k] = v
  }
  return out
}

function addDays(day: string, offset: number): string {
  const d = new Date(`${day}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + offset)
  return d.toISOString().slice(0, 10)
}

// Desetinné číslo jako řetězec bez exponentu, aby porovnání bylo přesné i u částek a čísel s mnoha místy.
function decimalString(v: unknown): string | null {
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return null
    return v.toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 20 })
  }
  if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v)) return v
  return null
}

export function compareDecimal(a: string, b: string): -1 | 0 | 1 {
  const parse = (s: string) => {
    const negative = s.startsWith('-')
    const [int = '0', frac = ''] = (negative ? s.slice(1) : s).split('.')
    return { negative, int: int.replace(/^0+(?=\d)/, ''), frac: frac.replace(/0+$/, '') }
  }
  const x = parse(a)
  const y = parse(b)
  const zero = (n: { int: string; frac: string }) => /^0*$/.test(n.int) && n.frac === ''
  if (zero(x)) x.negative = false
  if (zero(y)) y.negative = false
  if (x.negative !== y.negative) return x.negative ? -1 : 1
  const sign = x.negative ? -1 : 1
  let r: number
  if (x.int.length !== y.int.length) r = x.int.length < y.int.length ? -1 : 1
  else if (x.int !== y.int) r = x.int < y.int ? -1 : 1
  else {
    const len = Math.max(x.frac.length, y.frac.length)
    const fx = x.frac.padEnd(len, '0')
    const fy = y.frac.padEnd(len, '0')
    r = fx === fy ? 0 : fx < fy ? -1 : 1
  }
  return (r * sign) as -1 | 0 | 1
}

// Porovnání dvou neprázdných hodnot téhož typu. null znamená, že hodnoty porovnat nejde (jiná měna, neplatný tvar).
function compareTyped(type: FieldType, a: unknown, b: unknown, ctx: EvaluationContext | null): -1 | 0 | 1 | null {
  switch (type) {
    case 'number': {
      const x = decimalString(a)
      const y = decimalString(b)
      return x === null || y === null ? null : compareDecimal(x, y)
    }
    case 'money': {
      if (!isObject(a) || !isObject(b)) return null
      // Částky v různých měnách se nepřepočítávají kurzem, stejně jako prahy slev (ADR-77).
      if (a.currency !== b.currency) return null
      const x = decimalString(a.amount)
      const y = decimalString(b.amount)
      return x === null || y === null ? null : compareDecimal(x, y)
    }
    case 'date': {
      const resolve = (v: unknown) => (isRelativeDay(v) ? (ctx ? addDays(ctx.today, v.today_offset_days) : null) : typeof v === 'string' ? v.slice(0, 10) : null)
      const x = resolve(a)
      const y = resolve(b)
      if (x === null || y === null) return null
      return x === y ? 0 : x < y ? -1 : 1
    }
    case 'datetime': {
      const x = typeof a === 'string' ? Date.parse(a) : NaN
      const y = typeof b === 'string' ? Date.parse(b) : NaN
      if (Number.isNaN(x) || Number.isNaN(y)) return null
      return x === y ? 0 : x < y ? -1 : 1
    }
    case 'ref':
    case 'user':
      if (typeof a !== 'string' || typeof b !== 'string') return null
      return a.toLowerCase() === b.toLowerCase() ? 0 : null
    default:
      return a === b ? 0 : null
  }
}

const canonical = (v: unknown): string => {
  if (isEmpty(v)) return ''
  if (Array.isArray(v)) return JSON.stringify([...v].map(String).sort())
  if (isObject(v)) return JSON.stringify(Object.keys(v).sort().map((k) => [k, v[k]]))
  return JSON.stringify(v)
}

function evalPredicate(p: Predicate, type: FieldType, current: RecordValues, previous: RecordValues | null, ctx: EvaluationContext): boolean {
  // Při založení je předchozí stav prázdný záznam, takže changed znamená vyplněné pole a previous porovnává prázdnou hodnotu.
  const source = p.previous ? (previous ?? {}) : current
  const v = source[p.field]
  switch (p.op) {
    case 'is_empty':
      return isEmpty(v)
    case 'is_not_empty':
      return !isEmpty(v)
    case 'changed':
      return canonical(current[p.field]) !== canonical((previous ?? {})[p.field])
    default:
      break
  }
  // Prázdná hodnota se nerovná ničemu: eq, porovnání, in a hledání textu jsou nepravdivé, ne a not_in pravdivé.
  if (isEmpty(v)) return p.op === 'ne' || p.op === 'not_in'
  switch (p.op) {
    case 'eq':
      return compareTyped(type, v, p.value, ctx) === 0
    case 'ne':
      return compareTyped(type, v, p.value, ctx) !== 0
    case 'gt':
      return compareTyped(type, v, p.value, ctx) === 1
    case 'gte': {
      const r = compareTyped(type, v, p.value, ctx)
      return r === 1 || r === 0
    }
    case 'lt':
      return compareTyped(type, v, p.value, ctx) === -1
    case 'lte': {
      const r = compareTyped(type, v, p.value, ctx)
      return r === -1 || r === 0
    }
    case 'between': {
      const [lo, hi] = p.value as [unknown, unknown]
      const a = compareTyped(type, v, lo, ctx)
      const b = compareTyped(type, v, hi, ctx)
      return (a === 1 || a === 0) && (b === -1 || b === 0)
    }
    case 'in':
    case 'not_in': {
      const list = p.value as unknown[]
      const hit = Array.isArray(v) ? v.some((x) => list.some((y) => compareTyped(type === 'multi_enum' ? 'enum' : type, x, y, ctx) === 0)) : list.some((y) => compareTyped(type, v, y, ctx) === 0)
      return p.op === 'in' ? hit : !hit
    }
    case 'contains':
      return typeof v === 'string' && v.toLocaleLowerCase().includes(String(p.value).toLocaleLowerCase())
    case 'starts_with':
      return typeof v === 'string' && v.toLocaleLowerCase().startsWith(String(p.value).toLocaleLowerCase())
  }
}

// Vyhodnotí podmínku, která prošla statickou kontrolou. Pole, které záznam nenese, je prázdné. Neznámé pole (například
// pravidlo uložené nad polem z novější verze) vyhodnotí jako prázdné, protože typ se bere z předaného seznamu polí.
export function evaluate(condition: Condition, fields: readonly ConditionField[] | ReadonlyMap<string, ConditionField>, current: RecordValues, previous: RecordValues | null, ctx: EvaluationContext): boolean {
  const byKey = fields instanceof Map ? fields : new Map((fields as readonly ConditionField[]).map((f) => [f.key, f]))
  const walk = (c: Condition): boolean => {
    if ('all' in c) return c.all.every(walk)
    if ('any' in c) return c.any.some(walk)
    if ('not' in c) return !walk(c.not)
    const type = byKey.get(c.field)?.type ?? 'string'
    return evalPredicate(c, type, current, previous, ctx)
  }
  return walk(condition)
}

// Pole, na která podmínka odkazuje, například pro kontrolu, že pravidlo nepoužívá archivované pole.
export function referencedFields(condition: Condition): string[] {
  const out = new Set<string>()
  const walk = (c: Condition) => {
    if ('all' in c) c.all.forEach(walk)
    else if ('any' in c) c.any.forEach(walk)
    else if ('not' in c) walk(c.not)
    else out.add(c.field)
  }
  walk(condition)
  return [...out]
}

export function countNodes(condition: Condition): number {
  if ('all' in condition) return 1 + condition.all.reduce((n, c) => n + countNodes(c), 0)
  if ('any' in condition) return 1 + condition.any.reduce((n, c) => n + countNodes(c), 0)
  if ('not' in condition) return 1 + countNodes(condition.not)
  return 1
}

// ---------- typy vlastních polí ----------

// Typ pole podmínky podle typu vlastního pole (ADR-197). Dlouhý text je text, odkaz na záznam je ref.
export function customFieldConditionType(type: string): FieldType {
  switch (type) {
    case 'text':
    case 'long_text':
      return 'string'
    case 'number':
      return 'number'
    case 'money':
      return 'money'
    case 'date':
      return 'date'
    case 'datetime':
      return 'datetime'
    case 'boolean':
      return 'boolean'
    case 'picklist':
      return 'enum'
    case 'multi_picklist':
      return 'multi_enum'
    case 'user':
      return 'user'
    default:
      return 'ref'
  }
}

// ---------- validační pravidla ----------

export type RuleOperation = 'create' | 'update' | 'transition'
export type RuleLike = { id: string; condition: Condition; error_field: string; operations: readonly RuleOperation[] }

// Pravidla, jejichž podmínka chyby na záznamu platí. Pravidlo se uplatní jen na operace, které uvádí.
export function violatedRules<R extends RuleLike>(rules: readonly R[], operation: RuleOperation, fields: readonly ConditionField[], current: RecordValues, previous: RecordValues | null, ctx: EvaluationContext): R[] {
  const byKey = new Map(fields.map((f) => [f.key, f]))
  return rules.filter((r) => r.operations.includes(operation) && evaluate(r.condition, byKey, current, previous, ctx))
}

// ---------- překlad pro dotaz nad databází ----------

// Neutrální strom pro překlad podmínky do dotazu nad databází (ADR-282). Balíček nezná databázi ani Kysely, aplikace strom
// převede na SQL s hodnotami jen jako parametry. Strom vyjadřuje přesně sémantiku vyhodnocení v paměti bez stavu před
// zápisem: compare, any_of a text platí jen pro neprázdnou porovnatelnou hodnotu, prázdná hodnota se nerovná ničemu,
// ne a not_in jsou negace, relativní den je už převedený na datum podle ctx.today. Shodu s evaluate hlídá test vlastností
// v balíčku a shodu SQL s evaluate test vlastností v Marketingu.
export type CompareOp = 'eq' | 'gt' | 'gte' | 'lt' | 'lte'
export type QueryNode =
  | { kind: 'and'; items: QueryNode[] }
  | { kind: 'or'; items: QueryNode[] }
  | { kind: 'not'; item: QueryNode }
  | { kind: 'empty'; field: string }
  | { kind: 'compare'; field: string; type: FieldType; op: CompareOp; value: unknown }
  | { kind: 'any_of'; field: string; type: FieldType; values: unknown[] }
  | { kind: 'text'; field: string; op: 'contains' | 'starts_with'; value: string }

export class UnsupportedForQuery extends Error {
  constructor(readonly path: string) {
    super(`Podmínku nejde přeložit pro dotaz: ${path}`)
  }
}

// Přeloží podmínku, která prošla kontrolou s previous false, do neutrálního stromu. Neznámé pole má typ string jako
// v evaluate a aplikace ho vyhodnotí jako prázdné. changed a previous strom nemá a vyhodí UnsupportedForQuery.
export function toQuery(condition: Condition, fields: readonly ConditionField[] | ReadonlyMap<string, ConditionField>, ctx: EvaluationContext): QueryNode {
  const byKey = fields instanceof Map ? fields : new Map((fields as readonly ConditionField[]).map((f) => [f.key, f]))
  const resolve = (type: FieldType, v: unknown): unknown => (type === 'date' && isRelativeDay(v) ? addDays(ctx.today, v.today_offset_days) : v)
  const walk = (c: Condition, at: string): QueryNode => {
    if ('all' in c) return { kind: 'and', items: c.all.map((x, i) => walk(x, `${at}.all.${i}`)) }
    if ('any' in c) return { kind: 'or', items: c.any.map((x, i) => walk(x, `${at}.any.${i}`)) }
    if ('not' in c) return { kind: 'not', item: walk(c.not, `${at}.not`) }
    if (c.previous || c.op === 'changed') throw new UnsupportedForQuery(at)
    const type = byKey.get(c.field)?.type ?? 'string'
    const field = c.field
    const cmp = (op: CompareOp, value: unknown): QueryNode => ({ kind: 'compare', field, type, op, value: resolve(type, value) })
    switch (c.op) {
      case 'is_empty':
        return { kind: 'empty', field }
      case 'is_not_empty':
        return { kind: 'not', item: { kind: 'empty', field } }
      case 'eq':
      case 'gt':
      case 'gte':
      case 'lt':
      case 'lte':
        return cmp(c.op, c.value)
      case 'ne':
        return { kind: 'not', item: cmp('eq', c.value) }
      case 'between': {
        const [lo, hi] = c.value as [unknown, unknown]
        return { kind: 'and', items: [cmp('gte', lo), cmp('lte', hi)] }
      }
      case 'in':
        return { kind: 'any_of', field, type, values: (c.value as unknown[]).map((v) => resolve(type, v)) }
      case 'not_in':
        return { kind: 'not', item: { kind: 'any_of', field, type, values: (c.value as unknown[]).map((v) => resolve(type, v)) } }
      case 'contains':
      case 'starts_with':
        return { kind: 'text', field, op: c.op, value: String(c.value) }
      default:
        throw new UnsupportedForQuery(at)
    }
  }
  return walk(condition, 'condition')
}

// Vyhodnocení neutrálního stromu v paměti stejnými porovnáními jako evaluate. Slouží testu shody překladu a aplikacím,
// které chtějí vyhodnotit tentýž strom nad jedním záznamem.
export function evaluateQuery(node: QueryNode, values: RecordValues): boolean {
  switch (node.kind) {
    case 'and':
      return node.items.every((n) => evaluateQuery(n, values))
    case 'or':
      return node.items.some((n) => evaluateQuery(n, values))
    case 'not':
      return !evaluateQuery(node.item, values)
    case 'empty':
      return isEmpty(values[node.field])
    default:
      break
  }
  const v = values[node.field]
  if (isEmpty(v)) return false
  switch (node.kind) {
    case 'compare': {
      const r = compareTyped(node.type, v, node.value, null)
      if (r === null) return false
      return node.op === 'eq' ? r === 0 : node.op === 'gt' ? r === 1 : node.op === 'gte' ? r >= 0 : node.op === 'lt' ? r === -1 : r <= 0
    }
    case 'any_of':
      return Array.isArray(v) ? v.some((x) => node.values.some((y) => compareTyped(node.type === 'multi_enum' ? 'enum' : node.type, x, y, null) === 0)) : node.values.some((y) => compareTyped(node.type, v, y, null) === 0)
    case 'text':
      return typeof v === 'string' && (node.op === 'contains' ? v.toLocaleLowerCase().includes(node.value.toLocaleLowerCase()) : v.toLocaleLowerCase().startsWith(node.value.toLocaleLowerCase()))
  }
}

// ---------- osobní údaje v podmínce ----------

// Uložená podmínka nesmí nést osobní údaj jako hodnotu, jen dotaz na prázdnou nebo vyplněnou hodnotu, stejně jako uložená
// definice reportu (ADR-184, ADR-282). Jinak by se hodnota osobního údaje uložila do konfigurace, kterou výmaz nečistí.
// Vrací chyby s kódem personal_value_filter u operátoru predikátu nad polem s příznakem personal.
export function personalValueFilters(condition: unknown, fields: readonly (ConditionField & { personal?: boolean })[], path = 'condition'): CheckError[] {
  const personal = new Set(fields.filter((f) => f.personal).map((f) => f.key))
  const out: CheckError[] = []
  const walk = (node: unknown, at: string) => {
    if (!isObject(node)) return
    if (Array.isArray(node.all)) node.all.forEach((c, i) => walk(c, `${at}.all.${i}`))
    else if (Array.isArray(node.any)) node.any.forEach((c, i) => walk(c, `${at}.any.${i}`))
    else if ('not' in node) walk(node.not, `${at}.not`)
    else if (typeof node.field === 'string' && personal.has(node.field) && node.op !== 'is_empty' && node.op !== 'is_not_empty') out.push({ path: `${at}.op`, code: 'personal_value_filter', params: { field: node.field } })
  }
  walk(condition, path)
  return out
}
