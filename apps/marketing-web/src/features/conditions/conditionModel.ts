import { checkCondition, DEFAULT_LIMITS, operatorsFor, personalValueFilters, type CheckError, type Condition, type ConditionField, type FieldType, type Limits, type Operator, type Predicate } from '@crm/conditions'

// Model editoru podmínek segmentu a podmínky zobrazení bloku šablony (ADR-282, ADR-288). Editor drží skupinu řádků
// a nejvýš jednu úroveň podskupin, převod na strom @crm/conditions je vždy ve tvaru {all|any: [...]}, takže cesty
// chyb kontroly ve webu jsou stejné jako cesty chyb API (condition.all.0.value). Kontrola je funkce sdíleného balíčku
// se stejnými kódy a texty api.conditions.<kód> jako v API.

export type EditorField = ConditionField & { group: string; label: string | null; personal: boolean }
export type Mode = 'all' | 'any'
export type Row = { kind: 'row'; id: string; field: string; op: Operator | ''; value: string; value2: string; relative: boolean }
export type Group = { kind: 'group'; id: string; mode: Mode; items: (Row | Group)[] }

let seq = 0
const nextId = () => `c${++seq}`

export const newRow = (): Row => ({ kind: 'row', id: nextId(), field: '', op: '', value: '', value2: '', relative: false })
export const newGroup = (mode: Mode = 'all', items: (Row | Group)[] = [newRow()]): Group => ({ kind: 'group', id: nextId(), mode, items })

// Operátory pole v editoru: bez stavu před zápisem, u osobního údaje jen prázdné a vyplněné (ADR-282).
export function operatorsOf(f: EditorField | undefined): Operator[] {
  if (!f) return []
  const ops = operatorsFor(f.type, { previous: false })
  return f.personal ? ops.filter((o) => o === 'is_empty' || o === 'is_not_empty') : [...ops]
}

export const NO_VALUE_OPS: Operator[] = ['is_empty', 'is_not_empty']
const isList = (op: Operator | '') => op === 'in' || op === 'not_in'

export type ValueContext = {
  // Desetinné číslo podle jazyka uživatele (parseDecimal z @crm/i18n-runtime), null pro neplatný vstup.
  parseDecimal(input: string): string | null
  // Místní čas v pásmu tenanta jako okamžik ISO (zonedInstant z @crm/i18n-runtime).
  instant(local: string): string
}

// Hodnota řádku podle typu pole. Neplatný vstup se předá beze změny, aby ho kontrola ohlásila u správné cesty.
function scalar(type: FieldType, raw: string, relative: boolean, ctx: ValueContext): unknown {
  const v = raw.trim()
  switch (type) {
    case 'boolean':
      return v === 'true' ? true : v === 'false' ? false : v
    case 'number':
      return ctx.parseDecimal(v) ?? v
    case 'date':
      if (relative) return /^-?\d+$/.test(v) ? { today_offset_days: Number(v) } : v
      return v
    case 'datetime':
      try {
        return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v) ? ctx.instant(v) : v
      } catch {
        return v
      }
    default:
      return raw
  }
}

function predicate(row: Row, fields: Map<string, EditorField>, ctx: ValueContext): Predicate {
  const f = fields.get(row.field)
  const op = (row.op || 'eq') as Operator
  if (NO_VALUE_OPS.includes(op)) return { field: row.field, op }
  const type = f?.type ?? 'string'
  if (isList(op)) {
    const lines = row.value.split('\n')
    return { field: row.field, op, value: lines.map((l) => l.trim()).filter(Boolean).map((l) => scalar(type, l, row.relative, ctx)) }
  }
  if (op === 'between') return { field: row.field, op, value: [scalar(type, row.value, row.relative, ctx), scalar(type, row.value2, row.relative, ctx)] }
  return { field: row.field, op, value: scalar(type, row.value, row.relative, ctx) }
}

export function toCondition(g: Group, fields: readonly EditorField[], ctx: ValueContext): Condition {
  const byKey = new Map(fields.map((f) => [f.key, f]))
  const walk = (x: Group): Condition => {
    const items = x.items.map((i) => (i.kind === 'group' ? walk(i) : predicate(i, byKey, ctx)))
    return x.mode === 'all' ? { all: items } : { any: items }
  }
  return walk(g)
}

// Text hodnoty pro editor z uložené podmínky. Okamžik se ukáže v pásmu tenanta.
function text(type: FieldType, v: unknown, zonedInput: (iso: string) => string, decimalInput: (v: string | number) => string): { value: string; relative: boolean } {
  if (type === 'date' && v && typeof v === 'object' && 'today_offset_days' in v) return { value: String((v as { today_offset_days: number }).today_offset_days), relative: true }
  if (type === 'datetime' && typeof v === 'string') {
    try {
      return { value: zonedInput(v), relative: false }
    } catch {
      return { value: v, relative: false }
    }
  }
  if (type === 'number' && (typeof v === 'string' || typeof v === 'number')) return { value: decimalInput(v), relative: false }
  return { value: v === undefined || v === null ? '' : String(v), relative: false }
}

// Editor zobrazí podmínku jen ve tvaru skupiny řádků s nejvýš jednou úrovní podskupin. Jiný tvar vrátí null a editor
// nabídne podmínku nahradit, nikdy ji tiše nepřepíše.
export function fromCondition(c: Condition | undefined | null, fields: readonly EditorField[], fmt: { zonedInput(iso: string): string; decimalInput(v: string | number): string }): Group | null {
  if (!c) return newGroup()
  const byKey = new Map(fields.map((f) => [f.key, f]))
  const row = (p: unknown): Row | null => {
    if (!p || typeof p !== 'object' || !('field' in p)) return null
    const x = p as Predicate
    if (x.previous) return null
    const type = byKey.get(x.field)?.type ?? 'string'
    const r: Row = { ...newRow(), field: x.field, op: x.op }
    if (Array.isArray(x.value) && isList(x.op)) r.value = x.value.map((v) => text(type, v, fmt.zonedInput, fmt.decimalInput).value).join('\n')
    else if (Array.isArray(x.value) && x.op === 'between') {
      const a = text(type, x.value[0], fmt.zonedInput, fmt.decimalInput)
      const b = text(type, x.value[1], fmt.zonedInput, fmt.decimalInput)
      Object.assign(r, { value: a.value, value2: b.value, relative: a.relative })
    } else if (x.value !== undefined) Object.assign(r, text(type, x.value, fmt.zonedInput, fmt.decimalInput))
    return r
  }
  const group = (x: unknown, depth: number): Group | null => {
    if (!x || typeof x !== 'object') return null
    const mode: Mode | null = 'all' in x ? 'all' : 'any' in x ? 'any' : null
    if (!mode) return null
    const items: (Row | Group)[] = []
    for (const i of (x as Record<Mode, unknown[]>)[mode]) {
      const r = row(i)
      if (r) items.push(r)
      else if (depth === 0) {
        const g = group(i, 1)
        if (!g) return null
        items.push(g)
      } else return null
    }
    return newGroup(mode, items)
  }
  if ('field' in c) {
    const r = row(c)
    return r ? newGroup('all', [r]) : null
  }
  return group(c, 0)
}

// Cesty řádků a skupin v těle požadavku: condition.all.0, condition.all.1.any.0 a podobně.
export function paths(g: Group, prefix = 'condition'): Map<string, string> {
  const out = new Map<string, string>([[g.id, prefix]])
  g.items.forEach((i, n) => {
    const p = `${prefix}.${g.mode}.${n}`
    if (i.kind === 'group') for (const [k, v] of paths(i, p)) out.set(k, v)
    else out.set(i.id, p)
  })
  return out
}

// Chyby podle řádku nebo skupiny podle nejdelší shody cesty. Chyba bez řádku (například počet uzlů) je chyba celku.
export function errorsByItem(g: Group, errors: readonly { field: string; message: string }[], prefix = 'condition'): { items: Map<string, string[]>; general: string[] } {
  const p = [...paths(g, prefix)].sort((a, b) => b[1].length - a[1].length)
  const items = new Map<string, string[]>()
  const general: string[] = []
  for (const e of errors) {
    const hit = p.find(([, path]) => e.field === path || e.field.startsWith(`${path}.`))
    if (hit && hit[1] !== prefix) items.set(hit[0], [...(items.get(hit[0]) ?? []), e.message])
    else general.push(e.message)
  }
  return { items, general }
}

export type Translate = (key: string, params?: Record<string, string | number>) => string

// Stejná kontrola jako API (checkCondition s previous false a pravidlo osobních údajů), texty api.conditions.<kód>.
export function check(condition: Condition, fields: readonly EditorField[], t: Translate, opts: { limits?: Limits; list(items: string[]): string; prefix?: string }): { field: string; message: string }[] {
  const prefix = opts.prefix ?? 'condition'
  const errors: CheckError[] = checkCondition(condition, fields, opts.limits ?? DEFAULT_LIMITS, prefix, { previous: false })
  const all = errors.length ? errors : personalValueFilters(condition, fields, prefix)
  return all.map((e) => ({ field: e.path, message: t(`api.conditions.${e.code}`, Object.fromEntries(Object.entries(e.params ?? {}).map(([k, v]) => [k, Array.isArray(v) ? opts.list(v) : v]))) }))
}

export function updateItem(g: Group, id: string, fn: (x: Row | Group) => Row | Group | null): Group {
  const items = g.items.flatMap((i) => {
    if (i.id === id) {
      const r = fn(i)
      return r ? [r] : []
    }
    return i.kind === 'group' ? [updateItem(i, id, fn)] : [i]
  })
  return { ...g, items }
}
