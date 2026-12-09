import { sql, type RawBuilder } from 'kysely'
import type { Db, Tx } from './db.js'

// Globální hledání (ADR-112). Modul s hledatelnými záznamy registruje poskytovatele pro svůj typ.
export type SearchType = 'account' | 'contact' | 'lead' | 'deal'

export type SearchHit = { id: string; type: SearchType; title: string; subtitle: string | null; status: string }

export type SearchQuery = {
  // Výraz, jak ho uživatel zadal, bez okrajových mezer. Diakritiku a velikost písmen sjednotí až databáze.
  raw: string
  // Číslice výrazu, pokud jich je dost na hledání telefonu, jinak null.
  digits: string | null
  // Vlastníci v rozsahu dat uživatele, null znamená všechny (ADR-28).
  owners: string[] | null
  // Poskytovatel vrátí nejvýš limit + 1 záznamů, aby šlo poznat, že jich je víc.
  limit: number
}

export type SearchProvider = {
  type: SearchType
  // Oprávnění ke čtení typu. Bez něj skupina ve výsledku chybí.
  permission: string
  find(db: Db | Tx, query: SearchQuery): Promise<SearchHit[]>
}

// Pořadí skupin ve výsledku podle kontraktu.
export const SEARCH_TYPES: SearchType[] = ['account', 'contact', 'lead', 'deal']

const MIN_PHONE_DIGITS = 6

export function searchQuery(term: string, owners: string[] | null, limit: number): SearchQuery {
  const raw = term.trim()
  const digits = raw.replace(/\D/g, '')
  return { raw, digits: digits.length >= MIN_PHONE_DIGITS ? digits : null, owners, limit }
}

// Text malými písmeny bez diakritiky. Sloupec i výraz skládá stejná funkce v databázi, aby se shodovaly všechny znaky.
// Slovník unaccent je kvalifikovaný schématem, aby nezávisel na search_path.
const fold = (value: unknown) => sql<string>`lower(public.unaccent('public.unaccent'::regdictionary, coalesce(${value}, '')))`

export function folded(column: RawBuilder<unknown> | string): RawBuilder<string> {
  return fold(typeof column === 'string' ? sql.ref(column) : column)
}

// Metaznaky regulárního výrazu se escapují až po složení výrazu v databázi, protože unaccent mění například … na ...
// a ⑴ na (1). Escapování v JS před složením by tak metaznaky propustilo.
const REGEX_META = '([.*+?^${}()|\\[\\]\\\\])'
const REGEX_ESCAPED = '\\\\\\1'

// Přesná shoda bez ohledu na diakritiku a velikost písmen, například e-mail.
export function equalsFolded(value: RawBuilder<string>, q: SearchQuery): RawBuilder<boolean> {
  return sql<boolean>`${value} = ${fold(q.raw)}`
}

// Výraz je začátkem hodnoty.
export function startsWith(value: RawBuilder<string>, q: SearchQuery): RawBuilder<boolean> {
  return sql<boolean>`starts_with(${value}, ${fold(q.raw)})`
}

// Výraz je začátkem hodnoty nebo kteréhokoli slova v ní.
export function wordStartsWith(value: RawBuilder<string>, q: SearchQuery): RawBuilder<boolean> {
  return sql<boolean>`${value} ~ ('(^|[^[:alnum:]])' || regexp_replace(${fold(q.raw)}, ${REGEX_META}, ${REGEX_ESCAPED}, 'g'))`
}

// Číslice telefonu obsahují číslice výrazu. Bez dostatku číslic se telefon nehledá.
export function phoneMatches(column: string, q: SearchQuery): RawBuilder<boolean> {
  if (!q.digits) return sql<boolean>`false`
  return sql<boolean>`regexp_replace(coalesce(${sql.ref(column)}, ''), '\\D', '', 'g') like ${'%' + q.digits + '%'}`
}

export function phoneEquals(column: string, q: SearchQuery): RawBuilder<boolean> {
  if (!q.digits) return sql<boolean>`false`
  return sql<boolean>`regexp_replace(coalesce(${sql.ref(column)}, ''), '\\D', '', 'g') = ${q.digits}`
}
