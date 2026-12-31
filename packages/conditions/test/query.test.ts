import { describe, expect, it } from 'vitest'
import { checkCondition, evaluate, evaluateQuery, operatorsFor, personalValueFilters, toQuery, UnsupportedForQuery, type Condition, type ConditionField, type FieldType } from '../src/index.js'

// Překlad podmínky pro dotaz nad databází (ADR-282). Test vlastností: pro náhodné platné podmínky a náhodné záznamy dává
// neutrální strom stejný výsledek jako evaluate bez stavu před zápisem. Generátor je vlastní se semínkem, aby test byl
// opakovatelný a nepotřeboval závislost.

function rng(seed: number) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1))
  const pick = <T,>(xs: readonly T[]): T => xs[int(0, xs.length - 1)]!
  return { next, int, pick }
}
type R = ReturnType<typeof rng>

const FIELDS: ConditionField[] = [
  { key: 's', type: 'string' },
  { key: 'e', type: 'enum', values: ['a', 'b', 'c'] },
  { key: 'b', type: 'boolean' },
  { key: 'n', type: 'number' },
  { key: 'd', type: 'date' },
  { key: 't', type: 'datetime' },
  { key: 'm', type: 'multi_enum', values: ['x', 'y', 'z'] },
  { key: 'r', type: 'ref' },
  { key: 'money', type: 'money' },
]
const CTX = { today: '2026-12-31' }
const TEXTS = ['Alfa', 'alfa', 'Beta', 'Čeněk', 'čeněk', 'ŘEŽ', 'řež', 'al', 'Be', '']
const UUIDS = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222']

function value(r: R, type: FieldType, forRecord: boolean): unknown {
  switch (type) {
    case 'string':
      return forRecord ? r.pick(TEXTS) : r.pick(TEXTS.filter(Boolean))
    case 'enum':
      return r.pick(['a', 'b', 'c'])
    case 'boolean':
      return r.next() < 0.5
    case 'number':
      return forRecord ? r.pick([0, -1, 1.5, 2, 10, 100.25]) : r.pick(['0', '-1', '1.5', '2.0', '10', '100.25', 2])
    case 'date':
      if (!forRecord && r.next() < 0.3) return { today_offset_days: r.int(-3, 3) }
      return `2026-12-${String(r.int(27, 31)).padStart(2, '0')}`
    case 'datetime':
      return `2026-12-31T${String(r.int(8, 12)).padStart(2, '0')}:00:00.000Z`
    case 'multi_enum':
      return forRecord ? ['x', 'y', 'z'].filter(() => r.next() < 0.5) : r.pick(['x', 'y', 'z'])
    case 'ref':
      return forRecord ? r.pick([...UUIDS, UUIDS[0]!.toUpperCase()]) : r.pick(UUIDS)
    case 'money':
      return { amount: r.pick(['1.00', '2.50', '10.00']), currency: r.pick(['CZK', 'EUR']) }
    default:
      return null
  }
}

function predicate(r: R): Condition {
  const f = r.pick(FIELDS)
  const op = r.pick(operatorsFor(f.type, { previous: false }))
  if (op === 'is_empty' || op === 'is_not_empty') return { field: f.key, op }
  if (op === 'in' || op === 'not_in') return { field: f.key, op, value: Array.from({ length: r.int(1, 3) }, () => value(r, f.type, false)) }
  if (op === 'between') {
    const a = value(r, f.type, false)
    const b = value(r, f.type, false)
    const pair = f.type === 'money' ? [a, { ...(b as object), currency: (a as { currency: string }).currency }] : [a, b]
    // Pevné meze musí jít vzestupně, jinak je kontrola odmítne. Obrácené pořadí se prohodí.
    const p: Condition = { field: f.key, op, value: pair }
    return checkCondition(p, FIELDS, undefined, 'condition', { previous: false }).length ? { field: f.key, op, value: [pair[1], pair[0]] } : p
  }
  return { field: f.key, op, value: value(r, f.type, false) }
}

function condition(r: R, depth: number): Condition {
  const k = depth > 2 ? 0 : r.int(0, 3)
  if (k === 1) return { all: Array.from({ length: r.int(1, 3) }, () => condition(r, depth + 1)) }
  if (k === 2) return { any: Array.from({ length: r.int(1, 3) }, () => condition(r, depth + 1)) }
  if (k === 3) return { not: condition(r, depth + 1) }
  return predicate(r)
}

function record(r: R): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const f of FIELDS) if (r.next() < 0.75) out[f.key] = value(r, f.type, true)
  if (r.next() < 0.2) out.s = null
  return out
}

describe('překlad podmínky pro dotaz', () => {
  it('bez stavu před zápisem kontrola odmítne changed a previous', () => {
    expect(checkCondition({ field: 's', op: 'changed' }, FIELDS, undefined, 'condition', { previous: false })).toEqual([{ path: 'condition.op', code: 'operator_not_allowed', params: { op: 'changed', type: 'string' } }])
    expect(checkCondition({ field: 's', op: 'eq', value: 'a', previous: true }, FIELDS, undefined, 'condition', { previous: false })).toEqual([{ path: 'condition.previous', code: 'previous_not_allowed' }])
    expect(operatorsFor('boolean', { previous: false })).toEqual(['eq', 'is_empty', 'is_not_empty'])
    expect(() => toQuery({ field: 's', op: 'changed' }, FIELDS, CTX)).toThrow(UnsupportedForQuery)
  })

  it('osobní údaj jde v uložené podmínce jen jako prázdný nebo vyplněný', () => {
    const fields = [{ key: 'jmeno', type: 'string' as const, personal: true }, { key: 'mesto', type: 'string' as const }]
    expect(personalValueFilters({ all: [{ field: 'jmeno', op: 'is_not_empty' }, { not: { field: 'jmeno', op: 'eq', value: 'Jana' } }, { field: 'mesto', op: 'eq', value: 'Brno' }] }, fields)).toEqual([{ path: 'condition.all.1.not.op', code: 'personal_value_filter', params: { field: 'jmeno' } }])
  })

  it('relativní den převede podle dneška, ne a not_in jsou negace', () => {
    expect(toQuery({ field: 'd', op: 'gte', value: { today_offset_days: -30 } }, FIELDS, CTX)).toEqual({ kind: 'compare', field: 'd', type: 'date', op: 'gte', value: '2026-12-01' })
    expect(toQuery({ field: 'e', op: 'not_in', value: ['a'] }, FIELDS, CTX)).toEqual({ kind: 'not', item: { kind: 'any_of', field: 'e', type: 'enum', values: ['a'] } })
    expect(toQuery({ field: 'neznamy', op: 'eq', value: 'x' }, FIELDS, CTX)).toMatchObject({ kind: 'compare', type: 'string' })
  })

  it('test vlastností: strom dává stejný výsledek jako evaluate', () => {
    const seed = Number(process.env.CONDITIONS_SEED ?? 20261231)
    const r = rng(seed)
    let checked = 0
    for (let i = 0; i < 3000; i++) {
      const c = condition(r, 0)
      expect(checkCondition(c, FIELDS, undefined, 'condition', { previous: false }), JSON.stringify(c)).toEqual([])
      const q = toQuery(c, FIELDS, CTX)
      for (let j = 0; j < 5; j++) {
        const rec = record(r)
        const expected = evaluate(c, FIELDS, rec, null, CTX)
        expect(evaluateQuery(q, rec), `semínko ${seed}, podmínka ${JSON.stringify(c)}, záznam ${JSON.stringify(rec)}`).toBe(expected)
        checked++
      }
    }
    expect(checked).toBe(15000)
  })
})
