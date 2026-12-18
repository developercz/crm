import { sql } from 'kysely'
import { msg, problems } from './problem.js'

export function etag(version: number): string {
  return `"${version}"`
}

// If-Match nese verzi agregátu z ETag, přijímá se s uvozovkami i bez nich.
export function parseIfMatch(value: string | undefined): number | null {
  if (value === undefined) return null
  const m = /^(?:W\/)?"?(\d+)"?$/.exec(value.trim())
  if (!m) throw problems.validation([{ field: 'If-Match', message: msg('api.platform.musi_byt_verze_z') }])
  return Number(m[1])
}

export function requireVersion(ifMatch: number | null, current: number) {
  if (ifMatch === null) throw problems.validation([{ field: 'If-Match', message: msg('api.platform.povinna_hlavicka') }])
  if (ifMatch !== current) throw problems.preconditionFailed()
}

export type CursorValue = { t: string; id: string }

export function encodeCursor(c: CursorValue): string {
  return Buffer.from(JSON.stringify(c)).toString('base64url')
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const BIGINT = /^[0-9]{1,18}$/

// Čas v kurzoru je ISO 8601 z Postgresu v plné přesnosti na mikrosekundy (například 2026-12-18T10:00:00.123456+00:00).
// Starý kurzor nese ISO čas jen na milisekundy, ten tvar prochází také.
const TIMESTAMPTZ = /^(\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))[ T]([01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-](?:[01]\d|2[0-3])(?::?[0-5]\d)?)$/

export function isTimestamptz(v: string): boolean {
  const m = TIMESTAMPTZ.exec(v)
  if (!m) return false
  // Neexistující den, například 30. únor, by Postgres odmítl chybou 500.
  const day = new Date(`${m[1]}T00:00:00Z`)
  return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(m[1]!)
}

// Čas z kurzoru jako parametr přetypovaný v databázi, bez převodu přes Date, který by zahodil mikrosekundy.
export function cursorTime(t: string) {
  return sql<Date>`${t}::timestamptz`
}

// Sloupec načtený jako text v plné přesnosti pro kurzor. Objekt Date z driveru má jen milisekundy.
// to_json dává ISO 8601 bez ohledu na nastavení DateStyle v databázi, prostý převod na text by na něm závisel.
export function timeText(column: string) {
  return sql<string>`to_json(${sql.ref(column)}) #>> '{}'`.as('cursor_t')
}

// Kurzor přichází od klienta, proto se ověří typ id i čas dřív, než se dostane do SQL. Neplatný kurzor je 422, ne chyba databáze.
// Seznamy s číselným klíčem, například historie, předají idKind bigint.
export function decodeCursor(raw: string | undefined, idKind: 'uuid' | 'bigint' = 'uuid'): CursorValue | null {
  if (!raw) return null
  try {
    const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
    const idOk = typeof c.id === 'string' && (idKind === 'uuid' ? UUID : BIGINT).test(c.id)
    const tOk = typeof c.t === 'string' && (c.t === '' || isTimestamptz(c.t))
    if (idOk && tOk) return { t: c.t, id: c.id }
  } catch {
    // neplatný kurzor se hlásí níže
  }
  throw problems.validation([{ field: 'cursor', message: msg('api.platform.neplatny_kurzor') }])
}
