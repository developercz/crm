import { msg, problems } from '../platform/problem.js'

// Kurzor stránkování přes (čas, id) jako base64url. Tvar hlídá kontrakt, obsah se ověří tady a neplatný vrací 422.
export function encodeCursor(t: Date, id: string): string {
  return Buffer.from(JSON.stringify({ t: t.toISOString(), id })).toString('base64url')
}

export function decodeCursor(raw: unknown): { t: string; id: string } | null {
  if (raw === undefined || raw === null || raw === '') return null
  try {
    const v = JSON.parse(Buffer.from(String(raw), 'base64url').toString('utf8')) as { t?: unknown; id?: unknown }
    if (typeof v.t === 'string' && !Number.isNaN(Date.parse(v.t)) && typeof v.id === 'string' && /^[0-9a-f-]{36}$/.test(v.id)) return { t: v.t, id: v.id }
  } catch {
    // Neplatný JSON je stejná chyba jako neplatný obsah níže.
  }
  throw problems.validation([{ field: 'cursor', message: msg('api.platform.neplatny_kurzor') }])
}
