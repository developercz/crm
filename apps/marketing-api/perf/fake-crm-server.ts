import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

// Falešné CRM přes HTTP pro zátěžový test předání (ADR-325). Chová se jako veřejné API CRM vůči integračnímu klientovi
// (ADR-216): token bucket klienta s kapacitou burst a doplňováním perMinute za minutu, každý požadavek na /v1 stojí
// jeden token, bez tokenu 429 s Retry-After v sekundách a hlavičkami RateLimit-Policy a RateLimit. Zakládání leadu je
// idempotentní podle Idempotency-Key. Odpovídá po latencyMs.
export type FakeCrmStats = { requests: number; throttled: number; leads: number; duplicateKeys: number; maxConcurrent: number }

export class FakeCrmServer {
  readonly stats: FakeCrmStats = { requests: 0, throttled: 0, leads: 0, duplicateKeys: 0, maxConcurrent: 0 }
  private server: Server | null = null
  private tokens: number
  private ts = Date.now()
  private concurrent = 0
  private readonly leads = new Map<string, string>()
  url = ''

  constructor(
    private readonly opts: { perMinute: number; burst: number; latencyMs: number; clientId: string },
  ) {
    this.tokens = opts.burst
  }

  private take(): number {
    const now = Date.now()
    this.tokens = Math.min(this.opts.burst, this.tokens + ((now - this.ts) * this.opts.perMinute) / 60_000)
    this.ts = now
    if (this.tokens >= 1) {
      this.tokens -= 1
      return 0
    }
    return Math.ceil(((1 - this.tokens) * 60_000) / this.opts.perMinute)
  }

  private customFields() {
    return [
      { key: 'marketing_score', type: 'number', label: 'Skóre', label_translations: {}, personal: false, status: 'active', owner_client_id: this.opts.clientId, writable: true },
      { key: 'marketing_status', type: 'picklist', label: 'Stav předání', label_translations: {}, personal: false, status: 'active', owner_client_id: this.opts.clientId, writable: true },
    ]
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers })
      res.end(JSON.stringify(body))
    }
    const url = new URL(req.url ?? '/', 'http://crm.test')
    if (url.pathname === '/token') return json(200, { access_token: randomUUID(), expires_in: 300 })
    this.stats.requests++
    const wait = this.take()
    // Hlavičky jako CRM (apps/api/src/platform/integration-clients.ts, draft httpapi-ratelimit-headers-12): q kapacita,
    // w doba plného doplnění, a dostupná kvóta.
    const perSecond = this.opts.perMinute / 60
    const available = Math.max(0, Math.floor(this.tokens))
    const policy = { 'RateLimit-Policy': `"integration";q=${this.opts.burst};w=${Math.max(1, Math.ceil(this.opts.burst / perSecond))}`, RateLimit: `"integration";a=${available};w=${Math.max(0, Math.ceil((this.opts.burst - available) / perSecond))}` }
    if (wait > 0) {
      this.stats.throttled++
      return json(429, { type: 'rate-limited', status: 429 }, { ...policy, 'Retry-After': String(Math.max(1, Math.ceil(wait / 1000))) })
    }
    await new Promise((r) => setTimeout(r, this.opts.latencyMs))
    const m = /^\/v1\/(record-fields|custom-fields\/schemas)\/(contact|lead)$/.exec(url.pathname)
    if (req.method === 'GET' && m?.[1] === 'record-fields')
      return json(200, { fields: this.customFields().map((f) => ({ key: `custom.${f.key}`, source: 'custom', type: f.type === 'number' ? 'number' : 'enum', archived: false, personal: false })) }, policy)
    if (req.method === 'GET' && m?.[1] === 'custom-fields/schemas') return json(200, { fields: this.customFields() }, policy)
    if (req.method === 'POST' && url.pathname === '/v1/leads') {
      const key = String(req.headers['idempotency-key'] ?? '')
      let id = this.leads.get(key)
      if (id) this.stats.duplicateKeys++
      else {
        id = randomUUID()
        this.leads.set(key, id)
        this.stats.leads++
      }
      return json(201, { lead: { id } }, policy)
    }
    if (req.method === 'GET' && url.pathname === '/v1/users') return json(200, { items: [] }, policy)
    return json(404, { type: 'not-found', status: 404 }, policy)
  }

  async start(): Promise<string> {
    this.server = createServer((req, res) => {
      this.concurrent++
      this.stats.maxConcurrent = Math.max(this.stats.maxConcurrent, this.concurrent)
      res.on('close', () => this.concurrent--)
      this.handle(req, res).catch(() => {
        res.writeHead(500)
        res.end()
      })
    })
    await new Promise<void>((r) => this.server!.listen(0, '127.0.0.1', r))
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
    return this.url
  }

  async stop() {
    this.server?.closeAllConnections()
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()))
  }
}
