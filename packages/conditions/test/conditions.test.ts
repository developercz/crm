import { describe, expect, it } from 'vitest'
import { checkCondition, compareDecimal, countNodes, customFieldConditionType, evaluate, flattenRecord, referencedFields, violatedRules, DEFAULT_LIMITS, OPERATORS, OPERATORS_BY_TYPE, type Condition, type ConditionField } from '../src/index.js'

const FIELDS: ConditionField[] = [
  { key: 'name', type: 'string' },
  { key: 'status', type: 'enum', values: ['open', 'won', 'lost'] },
  { key: 'on_hold', type: 'boolean' },
  { key: 'account_id', type: 'ref' },
  { key: 'owner_id', type: 'user' },
  { key: 'probability', type: 'number' },
  { key: 'amount', type: 'money' },
  { key: 'expected_close_date', type: 'date' },
  { key: 'created_at', type: 'datetime' },
  { key: 'custom.tags', type: 'multi_enum', values: ['a', 'b', 'c'] },
  { key: 'custom.reason', type: 'string' },
]
const CTX = { today: '2026-12-26' }
const U1 = '11111111-1111-4111-8111-111111111111'
const U2 = '22222222-2222-4222-8222-222222222222'
const record = {
  name: 'Dodávka Alfa',
  status: 'won',
  on_hold: false,
  account_id: U1.toUpperCase(),
  owner_id: U1,
  probability: 0.3,
  amount: { amount: '150000.00', currency: 'CZK' },
  expected_close_date: '2026-12-20',
  created_at: '2026-12-01T10:00:00Z',
  'custom.tags': ['a', 'b'],
}
const ev = (c: Condition, current: Record<string, unknown> = record, previous: Record<string, unknown> | null = null) => {
  expect(checkCondition(c, FIELDS)).toEqual([])
  return evaluate(c, FIELDS, current, previous, CTX)
}

describe('operátory', () => {
  it('každý operátor má aspoň jeden typ a každý typ jen známé operátory', () => {
    const used = new Set(Object.values(OPERATORS_BY_TYPE).flat())
    expect([...used].sort()).toEqual([...OPERATORS].sort())
  })

  it('eq a ne podle typu', () => {
    expect(ev({ field: 'name', op: 'eq', value: 'Dodávka Alfa' })).toBe(true)
    expect(ev({ field: 'name', op: 'eq', value: 'dodávka alfa' })).toBe(false)
    expect(ev({ field: 'status', op: 'eq', value: 'won' })).toBe(true)
    expect(ev({ field: 'status', op: 'ne', value: 'won' })).toBe(false)
    expect(ev({ field: 'on_hold', op: 'eq', value: false })).toBe(true)
    expect(ev({ field: 'account_id', op: 'eq', value: U1 })).toBe(true)
    expect(ev({ field: 'owner_id', op: 'ne', value: U2 })).toBe(true)
    expect(ev({ field: 'probability', op: 'eq', value: '0.30' })).toBe(true)
    expect(ev({ field: 'amount', op: 'eq', value: { amount: '150000.00', currency: 'CZK' } })).toBe(true)
    expect(ev({ field: 'expected_close_date', op: 'eq', value: '2026-12-20' })).toBe(true)
  })

  it('gt, gte, lt, lte a between u čísla, částky, data a okamžiku', () => {
    expect(ev({ field: 'probability', op: 'gt', value: 0.29 })).toBe(true)
    expect(ev({ field: 'probability', op: 'gte', value: '0.3' })).toBe(true)
    expect(ev({ field: 'probability', op: 'lt', value: '0.3' })).toBe(false)
    expect(ev({ field: 'probability', op: 'lte', value: '0.3' })).toBe(true)
    expect(ev({ field: 'amount', op: 'gt', value: { amount: '100000.00', currency: 'CZK' } })).toBe(true)
    expect(ev({ field: 'amount', op: 'between', value: [{ amount: '100000.00', currency: 'CZK' }, { amount: '150000.00', currency: 'CZK' }] })).toBe(true)
    expect(ev({ field: 'expected_close_date', op: 'lt', value: { today_offset_days: 0 } })).toBe(true)
    expect(ev({ field: 'expected_close_date', op: 'gte', value: { today_offset_days: -6 } })).toBe(true)
    expect(ev({ field: 'expected_close_date', op: 'gte', value: { today_offset_days: -5 } })).toBe(false)
    expect(ev({ field: 'created_at', op: 'lt', value: '2026-12-01T11:00:00+01:00' })).toBe(false)
    expect(ev({ field: 'created_at', op: 'lte', value: '2026-12-01T11:00:00+01:00' })).toBe(true)
    expect(ev({ field: 'created_at', op: 'between', value: ['2026-11-01T00:00:00Z', '2026-12-02T00:00:00Z'] })).toBe(true)
  })

  it('částka v jiné měně se nepřepočítává a porovnání neplatí', () => {
    const eur = { ...record, amount: { amount: '999999.00', currency: 'EUR' } }
    expect(ev({ field: 'amount', op: 'gt', value: { amount: '100000.00', currency: 'CZK' } }, eur)).toBe(false)
    expect(ev({ field: 'amount', op: 'ne', value: { amount: '100000.00', currency: 'CZK' } }, eur)).toBe(true)
  })

  it('in a not_in včetně vícenásobného číselníku', () => {
    expect(ev({ field: 'status', op: 'in', value: ['won', 'lost'] })).toBe(true)
    expect(ev({ field: 'status', op: 'not_in', value: ['won', 'lost'] })).toBe(false)
    expect(ev({ field: 'owner_id', op: 'in', value: [U2] })).toBe(false)
    expect(ev({ field: 'custom.tags', op: 'in', value: ['c', 'b'] })).toBe(true)
    expect(ev({ field: 'custom.tags', op: 'not_in', value: ['c'] })).toBe(true)
    expect(ev({ field: 'name', op: 'in', value: ['Dodávka Alfa', 'Jiná'] })).toBe(true)
  })

  it('contains a starts_with bez ohledu na velikost písmen', () => {
    expect(ev({ field: 'name', op: 'contains', value: 'ALFA' })).toBe(true)
    expect(ev({ field: 'name', op: 'starts_with', value: 'dod' })).toBe(true)
    expect(ev({ field: 'name', op: 'starts_with', value: 'alfa' })).toBe(false)
  })

  it('is_empty a is_not_empty, prázdná hodnota se nerovná ničemu', () => {
    expect(ev({ field: 'custom.reason', op: 'is_empty' })).toBe(true)
    expect(ev({ field: 'custom.reason', op: 'is_empty' }, { ...record, 'custom.reason': '' })).toBe(true)
    expect(ev({ field: 'custom.tags', op: 'is_not_empty' })).toBe(true)
    expect(ev({ field: 'custom.tags', op: 'is_empty' }, { ...record, 'custom.tags': [] })).toBe(true)
    expect(ev({ field: 'custom.reason', op: 'eq', value: 'x' })).toBe(false)
    expect(ev({ field: 'custom.reason', op: 'ne', value: 'x' })).toBe(true)
    expect(ev({ field: 'custom.reason', op: 'not_in', value: ['x'] })).toBe(true)
    expect(ev({ field: 'probability', op: 'gt', value: 0 }, { ...record, probability: null })).toBe(false)
  })

  it('changed a previous porovnávají s předchozím stavem, při založení s prázdným záznamem', () => {
    const before = { ...record, status: 'open', 'custom.tags': ['b', 'a'] }
    expect(ev({ field: 'status', op: 'changed' }, record, before)).toBe(true)
    expect(ev({ field: 'custom.tags', op: 'changed' }, record, before)).toBe(false)
    expect(ev({ field: 'status', op: 'eq', value: 'open', previous: true }, record, before)).toBe(true)
    expect(ev({ field: 'status', op: 'changed' }, record, null)).toBe(true)
    expect(ev({ field: 'custom.reason', op: 'changed' }, record, null)).toBe(false)
    expect(ev({ field: 'status', op: 'is_empty', previous: true }, record, null)).toBe(true)
  })

  it('logické spojky all, any a not', () => {
    const wonWithoutReason: Condition = { all: [{ field: 'status', op: 'eq', value: 'won' }, { field: 'custom.reason', op: 'is_empty' }] }
    expect(ev(wonWithoutReason)).toBe(true)
    expect(ev({ not: wonWithoutReason })).toBe(false)
    expect(ev({ any: [{ field: 'status', op: 'eq', value: 'lost' }, { field: 'on_hold', op: 'eq', value: true }] })).toBe(false)
    expect(ev({ any: [{ field: 'status', op: 'eq', value: 'lost' }, { not: { field: 'on_hold', op: 'eq', value: true } }] })).toBe(true)
  })
})

describe('statická kontrola', () => {
  const codes = (c: unknown, limits = DEFAULT_LIMITS) => checkCondition(c, FIELDS, limits).map((e: { path: string; code: string }) => `${e.path}:${e.code}`)

  it('neznámé pole, operátor mimo typ a hodnota špatného typu', () => {
    expect(codes({ field: 'custom.nope', op: 'is_empty' })).toEqual(['condition.field:unknown_field'])
    expect(codes({ field: 'on_hold', op: 'gt', value: true })).toEqual(['condition.op:operator_not_allowed'])
    expect(codes({ field: 'probability', op: 'gt', value: 'abc' })).toEqual(['condition.value:value_type'])
    expect(codes({ field: 'status', op: 'eq', value: 'neznamy' })).toEqual(['condition.value:value_not_in_enum'])
    expect(codes({ field: 'expected_close_date', op: 'eq', value: '2026-02-30' })).toEqual(['condition.value:value_type'])
    expect(codes({ field: 'owner_id', op: 'eq', value: 'jan' })).toEqual(['condition.value:value_type'])
    expect(codes({ field: 'amount', op: 'gt', value: { amount: '10', currency: 'CZK' } })).toEqual(['condition.value:value_type'])
  })

  it('hodnota povinná, zakázaná, seznam a rozsah', () => {
    expect(codes({ field: 'name', op: 'eq' })).toEqual(['condition.value:value_required'])
    expect(codes({ field: 'name', op: 'is_empty', value: 'x' })).toEqual(['condition.value:value_not_allowed'])
    expect(codes({ field: 'status', op: 'in', value: [] })).toEqual(['condition.value:value_list_required'])
    expect(codes({ field: 'status', op: 'in', value: ['won', 'x'] })).toEqual(['condition.value.1:value_not_in_enum'])
    expect(codes({ field: 'probability', op: 'between', value: [2, 1] })).toEqual(['condition.value:value_range_order'])
    expect(codes({ field: 'amount', op: 'between', value: [{ amount: '1.00', currency: 'CZK' }, { amount: '2.00', currency: 'EUR' }] })).toEqual(['condition.value:value_range_currency'])
    expect(codes({ field: 'name', op: 'changed', previous: true })).toEqual(['condition.previous:previous_not_allowed'])
  })

  it('tvar uzlu a prázdná skupina', () => {
    expect(codes({ all: [] })).toEqual(['condition.all:empty_group'])
    expect(codes({ all: [{ field: 'name', op: 'is_empty' }], any: [] })).toContain('condition:invalid_node')
    expect(codes({ field: 'name', op: 'is_empty', extra: 1 })).toEqual(['condition:invalid_node'])
    expect(codes('text')).toEqual(['condition:invalid_node'])
  })

  it('strop počtu uzlů, hloubky a délky seznamu', () => {
    const many = { any: Array.from({ length: 60 }, () => ({ field: 'name', op: 'is_empty' })) }
    expect(codes(many)[0]).toBe('condition:too_many_nodes')
    expect(codes(many, { ...DEFAULT_LIMITS, maxNodes: 61 })).toEqual([])
    let deep: unknown = { field: 'name', op: 'is_empty' }
    for (let i = 0; i < 7; i++) deep = { not: deep }
    expect(codes(deep).some((c: string) => c.endsWith(':too_deep'))).toBe(true)
    const list = { field: 'name', op: 'in', value: Array.from({ length: 101 }, (_, i) => `x${i}`) }
    expect(codes(list)).toEqual(['condition.value:value_list_too_long'])
  })
})

describe('pomocné funkce', () => {
  it('přesné porovnání desetinných čísel', () => {
    expect(compareDecimal('10.10', '10.1')).toBe(0)
    expect(compareDecimal('-0.00', '0')).toBe(0)
    expect(compareDecimal('-2', '-10')).toBe(1)
    expect(compareDecimal('999999999999999999.99', '999999999999999999.98')).toBe(1)
    expect(compareDecimal('0001', '1')).toBe(0)
  })

  it('rovný záznam, odkazovaná pole, počet uzlů a typy vlastních polí', () => {
    expect(flattenRecord({ name: 'x', custom: { obor: 'it' } })).toEqual({ name: 'x', 'custom.obor': 'it' })
    const c: Condition = { all: [{ field: 'name', op: 'is_empty' }, { not: { field: 'custom.reason', op: 'is_empty' } }] }
    expect(referencedFields(c).sort()).toEqual(['custom.reason', 'name'])
    expect(countNodes(c)).toBe(4)
    expect(customFieldConditionType('picklist')).toBe('enum')
    expect(customFieldConditionType('multi_picklist')).toBe('multi_enum')
    expect(customFieldConditionType('record')).toBe('ref')
    expect(customFieldConditionType('long_text')).toBe('string')
  })

  it('porušená pravidla jen pro uvedené operace', () => {
    const rule = { id: 'r1', condition: { field: 'custom.reason', op: 'is_empty' } as Condition, error_field: 'custom.reason', operations: ['transition'] as const }
    expect(violatedRules([rule], 'update', FIELDS, record, record, CTX)).toEqual([])
    expect(violatedRules([rule], 'transition', FIELDS, record, record, CTX)).toEqual([rule])
  })
})
