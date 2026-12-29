import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

// Podpis a ověření webhooků podle Standard Webhooks (https://www.standardwebhooks.com, specifikace ověřena 29. 12. 2026
// proti repozitáři standard-webhooks/standard-webhooks, commit 0b7180a). HMAC-SHA256 nad id.čas.tělo, tajemství whsec_
// a base64 klíče, hlavička webhook-signature s podpisy v1,<base64> oddělenými mezerou.

export const SECRET_PREFIX = 'whsec_'

// Výchozí tolerance časového razítka podle specifikace (5 minut). Příjemce ji smí jen zkrátit.
export const DEFAULT_TOLERANCE_SECONDS = 300

export type WebhookHeaders = { 'webhook-id': string; 'webhook-timestamp': string; 'webhook-signature': string }

export type VerifyFailure = 'missing_headers' | 'bad_timestamp' | 'timestamp_out_of_tolerance' | 'bad_signature' | 'bad_secret'
export type VerifyResult = { ok: true; id: string; timestamp: number } | { ok: false; reason: VerifyFailure }

// Klíč z tajemství whsec_<base64>. Neplatné tajemství je chyba konfigurace, ne neověřený požadavek.
export function secretKey(secret: string): Buffer {
  if (!secret.startsWith(SECRET_PREFIX)) throw new Error('Tajemství webhooku musí začínat whsec_')
  const raw = secret.slice(SECRET_PREFIX.length)
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) throw new Error('Tajemství webhooku nemá platný base64')
  const key = Buffer.from(raw, 'base64')
  if (key.length < 24 || key.length > 64) throw new Error('Klíč tajemství webhooku musí mít 24 až 64 bajtů')
  return key
}

// Nové tajemství: whsec_ a base64 32 náhodných bajtů.
export function newSecret(): string {
  return SECRET_PREFIX + randomBytes(32).toString('base64')
}

function hmac(key: Buffer, id: string, timestamp: number, body: Buffer | string): Buffer {
  return createHmac('sha256', key).update(`${id}.${timestamp}.`).update(body).digest()
}

// Hodnota hlavičky webhook-signature. Více tajemství (rotace) dá více podpisů oddělených mezerou.
export function sign(secrets: string[], id: string, timestamp: number, body: Buffer | string): string {
  if (!secrets.length) throw new Error('Podpis potřebuje aspoň jedno tajemství')
  return secrets.map((s) => `v1,${hmac(secretKey(s), id, timestamp, body).toString('base64')}`).join(' ')
}

// Hlavičky doručení pro odesílatele.
export function signedHeaders(secrets: string[], id: string, timestamp: number, body: Buffer | string): WebhookHeaders {
  return { 'webhook-id': id, 'webhook-timestamp': String(timestamp), 'webhook-signature': sign(secrets, id, timestamp, body) }
}

// Ověření nad surovým tělem. Projde, když sedí kterýkoli podpis s kterýmkoli tajemstvím, porovnání v konstantním čase.
// Časové razítko mimo toleranci se odmítne v obou směrech, aby zachycené doručení nešlo přehrát.
export function verify(opts: {
  secrets: string[]
  headers: Record<string, string | undefined>
  body: Buffer | string
  now?: Date
  toleranceSeconds?: number
}): VerifyResult {
  const id = opts.headers['webhook-id']
  const ts = opts.headers['webhook-timestamp']
  const sig = opts.headers['webhook-signature']
  if (!id || !ts || !sig) return { ok: false, reason: 'missing_headers' }
  if (!/^\d{1,12}$/.test(ts)) return { ok: false, reason: 'bad_timestamp' }
  const timestamp = Number(ts)
  const tolerance = Math.min(opts.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS, DEFAULT_TOLERANCE_SECONDS)
  const now = Math.floor((opts.now ?? new Date()).getTime() / 1000)
  if (Math.abs(now - timestamp) > tolerance) return { ok: false, reason: 'timestamp_out_of_tolerance' }
  let keys: Buffer[]
  try {
    keys = opts.secrets.map(secretKey)
  } catch {
    return { ok: false, reason: 'bad_secret' }
  }
  if (!keys.length) return { ok: false, reason: 'bad_secret' }
  const given = sig
    .split(' ')
    .filter((s) => s.startsWith('v1,'))
    .map((s) => Buffer.from(s.slice(3), 'base64'))
  for (const key of keys) {
    const expected = hmac(key, id, timestamp, opts.body)
    if (given.some((g) => g.length === expected.length && timingSafeEqual(g, expected))) return { ok: true, id, timestamp }
  }
  return { ok: false, reason: 'bad_signature' }
}
