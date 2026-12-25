// Klient API a přihlášení přes Keycloak pro seed lokálního prostředí. Jen vestavěné moduly Node, aby skript běžel
// v kontejneru bez instalace závislostí. Typy dat jsou generované z kontraktu (pnpm --filter @crm/local gen:api).
import { createHash, randomUUID } from 'node:crypto'
import type { components } from './schema.d.ts'

export type S = components['schemas']
export type Page<T> = { items: T[]; next_cursor?: string | null }

export function env(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Chybí proměnná prostředí ${name}`)
  return value
}

export class ApiError extends Error {
  readonly status: number
  readonly body: unknown
  constructor(status: number, body: unknown, what: string) {
    super(`${what}: HTTP ${status} ${JSON.stringify(body)}`)
    this.status = status
    this.body = body
  }
}

// Testovací uživatel z lokálního realmu. Id je pevné v šabloně realmu, CRM ho zná až po prvním přihlášení (ADR-90).
export type LocalUser = { key: string; id: string; username: string; name: string }

type Token = { value: string; until: number }

// Přihlášení přímým udělením přes klienta crm-seed, který existuje jen v lokálním realmu. Přístupový token platí 5 minut
// (ADR-152), proto se před vypršením získá nový.
export class Keycloak {
  private readonly tokens = new Map<string, Token>()
  private readonly base: string
  private readonly realm: string
  private readonly clientId: string
  private readonly clientSecret: string
  private readonly password: string
  constructor(base: string, realm: string, clientId: string, clientSecret: string, password: string) {
    this.base = base.replace(/\/$/, '')
    this.realm = realm
    this.clientId = clientId
    this.clientSecret = clientSecret
    this.password = password
  }

  async token(username: string): Promise<string> {
    const cached = this.tokens.get(username)
    if (cached && Date.now() < cached.until) return cached.value
    const res = await fetch(`${this.base}/realms/${encodeURIComponent(this.realm)}/protocol/openid-connect/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'password', client_id: this.clientId, client_secret: this.clientSecret, username, password: this.password, scope: 'openid' }).toString(),
    })
    const body = (await res.json().catch(() => null)) as { access_token?: string; expires_in?: number; error?: string } | null
    if (!res.ok || !body?.access_token) throw new Error(`Přihlášení ${username} v Keycloaku selhalo: HTTP ${res.status} ${body?.error ?? ''}`)
    const token = { value: body.access_token, until: Date.now() + Math.max(0, ((body.expires_in ?? 60) - 60) * 1000) }
    this.tokens.set(username, token)
    return token.value
  }
}

export type Call = { method?: 'GET' | 'POST' | 'PATCH' | 'PUT'; body?: unknown; ifMatch?: number | string; idempotencyKey?: string }

// Volání API jménem uživatele. POST nese Idempotency-Key, změna existujícího záznamu If-Match s verzí (kontrakt, Hlavičky).
export class Api {
  private readonly base: string
  private readonly kc: Keycloak
  constructor(base: string, kc: Keycloak) {
    this.base = base.replace(/\/$/, '')
    this.kc = kc
  }

  async raw(user: LocalUser, path: string, call: Call = {}): Promise<{ status: number; body: unknown }> {
    const method = call.method ?? 'GET'
    const headers: Record<string, string> = { authorization: `Bearer ${await this.kc.token(user.username)}`, accept: 'application/json' }
    if (call.body !== undefined) headers['content-type'] = 'application/json'
    if (method === 'POST' && !path.endsWith('/download')) headers['idempotency-key'] = call.idempotencyKey ?? randomUUID()
    if (call.ifMatch !== undefined) headers['if-match'] = `"${call.ifMatch}"`
    let res = await fetch(`${this.base}${path}`, { method, headers, ...(call.body !== undefined ? { body: JSON.stringify(call.body) } : {}) })
    // Klient crm-seed čerpá z poolu bulk příchozí kvóty (ADR-163). Odpověď 429 nic nezměnila a klíč idempotence se
    // nerezervoval, proto se stejný požadavek se stejným klíčem po Retry-After zopakuje.
    while (res.status === 429) {
      await res.body?.cancel()
      const seconds = Math.max(1, Number(res.headers.get('retry-after')) || 1)
      await new Promise((r) => setTimeout(r, seconds * 1000))
      res = await fetch(`${this.base}${path}`, { method, headers, ...(call.body !== undefined ? { body: JSON.stringify(call.body) } : {}) })
    }
    const text = await res.text()
    let body: unknown = null
    try {
      body = text ? JSON.parse(text) : null
    } catch {
      body = text
    }
    return { status: res.status, body }
  }

  async call<T>(user: LocalUser, path: string, call: Call = {}): Promise<T> {
    const r = await this.raw(user, path, call)
    if (r.status >= 400) throw new ApiError(r.status, r.body, `${call.method ?? 'GET'} ${path} jako ${user.username}`)
    return r.body as T
  }

  get<T>(user: LocalUser, path: string): Promise<T> {
    return this.call<T>(user, path)
  }

  post<T>(user: LocalUser, path: string, body?: unknown, ifMatch?: number): Promise<T> {
    return this.call<T>(user, path, { method: 'POST', ...(body !== undefined ? { body } : {}), ...(ifMatch !== undefined ? { ifMatch } : {}) })
  }

  // Všechny stránky seznamu s kurzorem.
  async all<T>(user: LocalUser, path: string): Promise<T[]> {
    const items: T[] = []
    let cursor: string | null | undefined
    do {
      const sep = path.includes('?') ? '&' : '?'
      const page = await this.get<Page<T>>(user, `${path}${sep}limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)
      items.push(...page.items)
      cursor = page.next_cursor
    } while (cursor)
    return items
  }
}

export const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')

export const money = (amount: number, currency: string): S['Money'] => ({ amount: amount.toFixed(2), currency })
export const czk = (amount: number): S['Money'] => money(amount, 'CZK')

// Datum a čas relativně k dnešku, aby data působila živě při každém novém prostředí.
export function daysFromNow(days: number, hour = 10): string {
  const d = new Date()
  d.setUTCDate(d.getUTCDate() + days)
  d.setUTCHours(hour, 0, 0, 0)
  return d.toISOString()
}

export const dateFromNow = (days: number) => daysFromNow(days).slice(0, 10)

export function log(message: string) {
  console.log(`[seed] ${message}`)
}
