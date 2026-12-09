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

// Kurzor přichází od klienta, proto se ověří typ id i čas dřív, než se dostane do SQL. Neplatný kurzor je 422, ne chyba databáze.
// Seznamy s číselným klíčem, například historie, předají idKind bigint.
export function decodeCursor(raw: string | undefined, idKind: 'uuid' | 'bigint' = 'uuid'): CursorValue | null {
  if (!raw) return null
  try {
    const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
    const idOk = typeof c.id === 'string' && (idKind === 'uuid' ? UUID : BIGINT).test(c.id)
    const tOk = typeof c.t === 'string' && (c.t === '' || !Number.isNaN(Date.parse(c.t)))
    if (idOk && tOk) return { t: c.t, id: c.id }
  } catch {
    // neplatný kurzor se hlásí níže
  }
  throw problems.validation([{ field: 'cursor', message: msg('api.platform.neplatny_kurzor') }])
}
