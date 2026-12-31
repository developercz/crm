import { sql, type RawBuilder, type SqlBool } from 'kysely'
import { UnsupportedForQuery, type ConditionField, type FieldType, type QueryNode } from '@crm/conditions'
import type { TenantTx } from './db.js'

// Pole odběratele pro podmínky segmentu a jejich překlad do SQL (ADR-282). Pole dodávají moduly, které data vlastní,
// jako poskytovatele s jsonb výrazem hodnoty nad řádkem odběratele. Modul tak čte jen své schéma (ADR-35) a segmenty
// jen skládají strom z @crm/conditions. Hodnoty podmínky jdou do dotazu vždy jako parametry, nikdy jako text dotazu.

export type SegmentFieldGroup = 'subscriber' | 'attribute' | 'consent' | 'delivery' | 'engagement'

export type SegmentFieldDef = ConditionField & {
  type: FieldType
  group: SegmentFieldGroup
  label: string | null
  personal: boolean
  // Vnitřní odkaz poskytovatele (id atributu, id účelu). Do API se nevrací.
  ref?: string
}

// Odkazy na sloupce řádku odběratele ve vnějším dotazu modulu audience.
export type SubscriberRow = { id: RawBuilder<string>; emailHash: RawBuilder<Buffer | null> }
export type SubscriberKey = { id: string; emailHash: Buffer | null }

export type SegmentFieldProvider = {
  group: SegmentFieldGroup
  fields(tx: TenantTx, locale: string): Promise<SegmentFieldDef[]>
  // jsonb výraz hodnoty pole pro řádek odběratele. SQL NULL znamená prázdnou hodnotu.
  valueSql(field: SegmentFieldDef, row: SubscriberRow): RawBuilder<unknown>
  // Hodnoty polí v paměti ve stejném tvaru jako jsonb výraz (test shody SQL s vyhodnocením a vyhodnocení jednoho odběratele).
  values(tx: TenantTx, subscribers: SubscriberKey[], fields: SegmentFieldDef[]): Promise<Map<string, Record<string, unknown>>>
}

const T = sql<SqlBool>`TRUE`
const F = sql<SqlBool>`FALSE`
const JSON_EMPTY = sql`('null'::jsonb, '""'::jsonb, '[]'::jsonb)`

// Desetinné číslo jako řetězec bez exponentu stejně jako vyhodnocení v paměti.
const decimal = (v: unknown) => (typeof v === 'number' ? v.toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 20 }) : String(v))

const OPS: Record<'eq' | 'gt' | 'gte' | 'lt' | 'lte', RawBuilder<unknown>> = { eq: sql.raw('='), gt: sql.raw('>'), gte: sql.raw('>='), lt: sql.raw('<'), lte: sql.raw('<=') }

function compareSql(v: RawBuilder<unknown>, type: FieldType, op: keyof typeof OPS, value: unknown, at: string): RawBuilder<SqlBool> {
  const o = OPS[op]
  switch (type) {
    case 'number':
      // CASE drží pořadí vyhodnocení, takže převod na číslo nikdy nedostane jinou hodnotu než číslo.
      return sql<SqlBool>`(CASE WHEN jsonb_typeof(${v}) = 'number' THEN (${v} #>> '{}')::numeric ${o} ${decimal(value)}::numeric ELSE FALSE END)`
    case 'date':
      // Datum porovná prvních deset znaků jako text ve stejném pořadí jako vyhodnocení v paměti.
      return sql<SqlBool>`(jsonb_typeof(${v}) = 'string' AND left(${v} #>> '{}', 10) COLLATE "C" ${o} left(${String(value)}, 10) COLLATE "C")`
    case 'datetime':
      return sql<SqlBool>`(CASE WHEN jsonb_typeof(${v}) = 'string' THEN (${v} #>> '{}')::timestamptz ${o} ${String(value)}::timestamptz ELSE FALSE END)`
    case 'boolean':
      return op === 'eq' && typeof value === 'boolean' ? sql<SqlBool>`(${v} = to_jsonb(${value}::boolean))` : F
    case 'ref':
    case 'user':
      return op === 'eq' ? sql<SqlBool>`(jsonb_typeof(${v}) = 'string' AND lower(${v} #>> '{}') = lower(${String(value)}))` : F
    case 'string':
    case 'enum':
    case 'multi_enum':
      // Text porovná eq přesně, pořadí textu jazyk nemá (vyhodnocení v paměti vrací nesrovnatelné).
      return op === 'eq' ? sql<SqlBool>`(jsonb_typeof(${v}) = 'string' AND (${v} #>> '{}') = ${String(value)})` : F
    case 'money':
      // Pole typu částka segmenty nemají. Kdyby přibylo, překlad selže místo tiché odchylky od vyhodnocení (fail-closed).
      throw new UnsupportedForQuery(at)
  }
}

function anyOfSql(v: RawBuilder<unknown>, type: FieldType, values: unknown[], at: string): RawBuilder<SqlBool> {
  switch (type) {
    case 'string':
    case 'enum':
    case 'multi_enum':
      // Seznam textů i jeden text: shoda s některou hodnotou (u seznamu některý prvek).
      return sql<SqlBool>`(jsonb_typeof(${v}) IN ('string', 'array') AND ${v} ?| ${values.map(String)}::text[])`
    case 'ref':
    case 'user':
      return sql<SqlBool>`(jsonb_typeof(${v}) = 'string' AND lower(${v} #>> '{}') = ANY(${values.map((x) => String(x).toLowerCase())}::text[]))`
    default:
      throw new UnsupportedForQuery(at)
  }
}

// Přeloží neutrální strom na SQL výraz. value(field) vrací jsonb výraz pole, null pro pole, které žádný poskytovatel
// nezná: takové pole je prázdné stejně jako v evaluate. Každý list je pravda nebo nepravda, nikdy NULL, aby NOT
// odpovídalo negaci v paměti.
export function querySql(node: QueryNode, value: (field: string) => RawBuilder<unknown> | null, at = 'condition'): RawBuilder<SqlBool> {
  switch (node.kind) {
    case 'and':
      return node.items.length ? sql<SqlBool>`(${sql.join(node.items.map((n, i) => querySql(n, value, `${at}.${i}`)), sql` AND `)})` : T
    case 'or':
      return node.items.length ? sql<SqlBool>`(${sql.join(node.items.map((n, i) => querySql(n, value, `${at}.${i}`)), sql` OR `)})` : F
    case 'not':
      return sql<SqlBool>`(NOT ${querySql(node.item, value, at)})`
    case 'empty': {
      const v = value(node.field)
      return v ? sql<SqlBool>`(${v} IS NULL OR ${v} IN ${JSON_EMPTY})` : T
    }
    default:
      break
  }
  const v = value(node.field)
  if (!v) return F
  let leaf: RawBuilder<SqlBool>
  if (node.kind === 'compare') leaf = compareSql(v, node.type, node.op, node.value, at)
  else if (node.kind === 'any_of') leaf = anyOfSql(v, node.type, node.values, at)
  else {
    const fn = node.op === 'contains' ? sql<SqlBool>`strpos(lower((${v} #>> '{}') COLLATE "und-x-icu"), lower(${node.value} COLLATE "und-x-icu")) > 0` : sql<SqlBool>`starts_with(lower((${v} #>> '{}') COLLATE "und-x-icu"), lower(${node.value} COLLATE "und-x-icu"))`
    leaf = sql<SqlBool>`(jsonb_typeof(${v}) = 'string' AND ${fn})`
  }
  // Prázdná hodnota se nerovná ničemu.
  return sql<SqlBool>`coalesce(${v} IS NOT NULL AND ${v} NOT IN ${JSON_EMPTY} AND ${leaf}, FALSE)`
}
