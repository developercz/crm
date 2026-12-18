import { sql, type RawBuilder, type SelectQueryBuilder } from 'kysely'
import type { Db } from './db.js'
import type { PolicyReader } from './policies.js'
import { msg, problems } from './problem.js'
import { isTimestamptz, UUID } from './http.js'

// Řazení seznamu podle sloupce s kurzorovým stránkováním (ADR-125).
// Prázdné hodnoty jsou vždy na konci a shodné hodnoty rozhoduje id ve stejném směru.

export type SortColumn = {
  // Sloupec v dotazu, případně s aliasem tabulky.
  ref: string
  // Typ, na který se hodnota z kurzoru přetypuje při porovnání.
  type: 'text' | 'numeric' | 'date' | 'timestamptz'
  // Sloupec smí být prázdný. Prázdné hodnoty jsou pak na konci v obou směrech (NULLS LAST).
  // U sloupce NOT NULL se řadí jen hodnotou a id, aby řazení odpovídalo jednomu indexu.
  nullable: boolean
}

export type SortSpec = { columns: Record<string, SortColumn>; default: string }

const CURSOR_VALUE = '__cursor_value'

type Cursor = { s: string; v: string | null; id: string }

function encode(c: Cursor): string {
  return Buffer.from(JSON.stringify(c)).toString('base64url')
}

function invalidCursor(): never {
  throw problems.validation([{ field: 'cursor', message: msg('api.platform.neplatny_kurzor') }])
}

// Hodnota kurzoru musí odpovídat typu sloupce, jinak by ji přetypování v SQL odmítlo chybou 500.
const VALUE: Record<SortColumn['type'], (v: string) => boolean> = {
  text: () => true,
  numeric: (v) => /^-?[0-9]{1,20}(\.[0-9]{1,10})?$/.test(v),
  date: (v) => /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(v) && !Number.isNaN(Date.parse(v)),
  timestamptz: isTimestamptz,
}

function decode(raw: string, sort: string, column: SortColumn): Cursor {
  let c: Record<string, unknown>
  try {
    c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
  } catch {
    invalidCursor()
  }
  if (typeof c.id !== 'string' || !UUID.test(c.id)) invalidCursor()
  // Kurzor z doby před řazením nese jen čas vytvoření (ADR-125).
  if (!('s' in c) && typeof c.t === 'string') c = { s: '-created_at', v: c.t, id: c.id }
  if (c.v === null && !column.nullable) invalidCursor()
  if (c.s !== sort || !(c.v === null || (typeof c.v === 'string' && c.v.length <= 1000 && VALUE[column.type](c.v)))) invalidCursor()
  return c as Cursor
}

// Řazení textu se řídí jazykem firmy z politiky default_locale, ne jazykem uživatele,
// aby jména zákazníků měla stejné pořadí pro všechny. Kolace ICU se ověří v katalogu Postgresu.
const collations = new Map<string, string | null>()

export async function collationFor(db: Db, locale: string): Promise<string | null> {
  const lang = locale.split('-')[0]!.toLowerCase()
  if (collations.has(lang)) return collations.get(lang)!
  const names = [`${lang}-x-icu`, 'und-x-icu']
  const { rows } = await sql<{ collname: string }>`SELECT collname FROM pg_catalog.pg_collation WHERE collname IN (${sql.join(names)})`.execute(db)
  const found = names.find((n) => rows.some((r) => r.collname === n)) ?? null
  collations.set(lang, found)
  return found
}

export async function sortedPage<R extends { id: string }>(
  query: SelectQueryBuilder<any, any, R>,
  opts: { spec: SortSpec; sort: string | undefined; cursor: string | undefined; limit: number; idRef: string; ctx: { db: Db; policies: PolicyReader } },
): Promise<{ page: R[]; next_cursor: string | null }> {
  const sort = opts.sort ?? opts.spec.default
  const desc = sort.startsWith('-')
  const key = desc ? sort.slice(1) : sort
  const column = opts.spec.columns[key]
  if (!column) throw problems.validation([{ field: 'sort', message: msg('api.platform.nepodporovane_razeni') }])
  const ref = sql.ref(column.ref)
  const id = sql.ref(opts.idRef)
  const collation = column.type === 'text' ? await collationFor(opts.ctx.db, await opts.ctx.policies.get<string>('default_locale')) : null
  const collate = collation ? sql` COLLATE ${sql.id(collation)}` : sql``
  const col: RawBuilder<unknown> = sql`${ref}${collate}`
  const cmp = sql.raw(desc ? '<' : '>')
  const cast = sql.raw(column.type)
  // Hodnota řadicího sloupce se načte jako text, aby kurzor nesl přesnou hodnotu včetně mikrosekund.
  // to_json dává čas a datum vždy v ISO 8601 bez ohledu na nastavení DateStyle v databázi.
  let q = query.select(sql<string | null>`to_json(${ref}) #>> '{}'`.as(CURSOR_VALUE))
  if (opts.cursor) {
    const c = decode(opts.cursor, sort, column)
    if (c.v === null) q = q.where(sql<boolean>`${ref} IS NULL AND ${id} ${cmp} ${c.id}::uuid`)
    else if (column.nullable)
      q = q.where(
        sql<boolean>`(${ref} IS NULL OR ${col} ${cmp} ${c.v}::${cast}${collate} OR (${col} = ${c.v}::${cast}${collate} AND ${id} ${cmp} ${c.id}::uuid))`,
      )
    // Porovnání dvojice hodnoty a id odpovídá klíči indexu, takže ho planner použije jako podmínku indexu.
    else q = q.where(sql<boolean>`(${col}, ${id}) ${cmp} (${c.v}::${cast}${collate}, ${c.id}::uuid)`)
  }
  const dir = sql.raw(desc ? 'DESC' : 'ASC')
  // U sloupce NOT NULL výraz „sloupec je null“ na začátku řazení neodpovídá žádnému indexu, proto se vynechá.
  const rows = (await q
    .orderBy(sql`${col} ${dir}${column.nullable ? sql` NULLS LAST` : sql``}`)
    .orderBy(sql`${id} ${dir}`)
    .limit(opts.limit + 1)
    .execute()) as R[]
  const page = rows.slice(0, opts.limit)
  const last = page.at(-1)
  const nextValue = last ? ((last as Record<string, unknown>)[CURSOR_VALUE] as string | null) : null
  for (const r of page) delete (r as Record<string, unknown>)[CURSOR_VALUE]
  return {
    page,
    next_cursor: rows.length > opts.limit && last ? encode({ s: sort, v: nextValue, id: last.id }) : null,
  }
}
