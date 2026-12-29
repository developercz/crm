import { problems } from './problem.js'

// Pomocné funkce HTTP: verze z If-Match, ETag a čtení formulářových těl bez další závislosti.

export function parseIfMatch(header: string | undefined): number | null {
  if (!header) return null
  const m = /^(?:W\/)?"(\d+)"$/.exec(header.trim())
  return m ? Number(m[1]) : null
}

export const etag = (version: number) => `"${version}"`

// Ověří verzi z If-Match proti aktuální. Chybějící hlavičku odmítne už validace kontraktu.
export function requireVersion(ifMatch: number | null, current: number): void {
  if (ifMatch === null || ifMatch !== current) throw problems.preconditionFailed()
}

// application/x-www-form-urlencoded jako objekt. Opakované pole (zaškrtávací políčka) se vrací jako pole hodnot.
export function parseUrlEncoded(body: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  for (const [k, v] of new URLSearchParams(body)) {
    const prev = out[k]
    out[k] = prev === undefined ? v : Array.isArray(prev) ? [...prev, v] : [prev, v]
  }
  return out
}

// multipart/form-data jen s textovými poli, jak ho posílají klienti pošty u RFC 8058. Soubory se odmítnou.
export function parseMultipart(body: Buffer, contentType: string): Record<string, string | string[]> | null {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType)
  const boundary = m?.[1] ?? m?.[2]
  if (!boundary || boundary.length > 200) return null
  const text = body.toString('utf8')
  const parts = text.split(`--${boundary}`)
  if (parts.length < 3 || !parts[parts.length - 1]!.startsWith('--')) return null
  const out: Record<string, string | string[]> = {}
  for (const raw of parts.slice(1, -1)) {
    const part = raw.replace(/^\r\n/, '').replace(/\r\n$/, '')
    const sep = part.indexOf('\r\n\r\n')
    if (sep < 0) return null
    const headers = part.slice(0, sep)
    const disposition = /content-disposition:\s*form-data;\s*name="([^"]*)"(;\s*filename=)?/i.exec(headers)
    if (!disposition || disposition[2]) return null
    const name = disposition[1]!
    const value = part.slice(sep + 4)
    const prev = out[name]
    out[name] = prev === undefined ? value : Array.isArray(prev) ? [...prev, value] : [prev, value]
  }
  return out
}
