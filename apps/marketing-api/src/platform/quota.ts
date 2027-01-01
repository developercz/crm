import { createClient } from 'redis'

// Kvóty veřejných operací jako token bucket ve Valkey (ADR-163, ADR-231 bod 3, plán oddíl 14). Rozhodnutí dělá skript Lua
// atomicky s časem serveru. Při výpadku Valkey pokračuje lokální bucket v podu, formuláře a odhlášení tak fungují dál.

export type QuotaDecision = { allowed: boolean; retryAfterSeconds: number }

export interface QuotaBackend {
  take(key: string, capacity: number, perMinute: number): Promise<QuotaDecision>
  close(): Promise<void>
}

const SCRIPT = `
local capacity = tonumber(ARGV[1])
local per_ms = tonumber(ARGV[2])
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local v = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(v[1]) or capacity
local ts = tonumber(v[2]) or now
tokens = math.min(capacity, tokens + math.max(0, now - ts) * per_ms)
local allowed = 0
local retry = 0
if tokens >= 1 then
  tokens = tokens - 1
  allowed = 1
else
  retry = math.ceil((1 - tokens) / per_ms)
end
redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'ts', tostring(now))
redis.call('PEXPIRE', KEYS[1], math.ceil(capacity / per_ms) + 1000)
return {allowed, retry}
`

export class LocalQuota implements QuotaBackend {
  private readonly buckets = new Map<string, { tokens: number; ts: number }>()
  constructor(private readonly now: () => number = Date.now) {}

  async take(key: string, capacity: number, perMinute: number): Promise<QuotaDecision> {
    const perMs = perMinute / 60_000
    const now = this.now()
    const b = this.buckets.get(key) ?? { tokens: capacity, ts: now }
    b.tokens = Math.min(capacity, b.tokens + Math.max(0, now - b.ts) * perMs)
    b.ts = now
    this.buckets.set(key, b)
    if (this.buckets.size > 50_000) for (const k of [...this.buckets.keys()].slice(0, 10_000)) this.buckets.delete(k)
    if (b.tokens >= 1) {
      b.tokens -= 1
      return { allowed: true, retryAfterSeconds: 0 }
    }
    return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((1 - b.tokens) / perMs / 1000)) }
  }

  async close() {}
}

export class ValkeyQuota implements QuotaBackend {
  private readonly client
  private readonly local = new LocalQuota()
  private readonly onFallback: (err: unknown) => void
  private sha: string | null = null

  constructor(opts: { url: string; ca?: string | null; onFallback: (err: unknown) => void }) {
    this.onFallback = opts.onFallback
    this.client = createClient({ url: opts.url, socket: { connectTimeout: 2000, reconnectStrategy: (n) => Math.min(n * 200, 5000), ...(opts.ca ? { tls: true, ca: opts.ca } : {}) }, disableOfflineQueue: true })
    this.client.on('error', () => undefined)
    void this.client.connect().catch((e: unknown) => this.onFallback(e))
  }

  async take(key: string, capacity: number, perMinute: number): Promise<QuotaDecision> {
    try {
      if (!this.client.isReady) throw new Error('valkey_not_ready')
      this.sha ??= await this.client.scriptLoad(SCRIPT)
      const r = (await this.client.evalSha(this.sha, { keys: [`mk:q:${key}`], arguments: [String(capacity), String(perMinute / 60_000)] })) as [number, number]
      return { allowed: r[0] === 1, retryAfterSeconds: r[0] === 1 ? 0 : Math.max(1, Math.ceil(r[1] / 1000)) }
    } catch (e) {
      this.sha = null
      this.onFallback(e)
      return this.local.take(key, capacity, perMinute)
    }
  }

  // Dostupnost pro metriku marketing_valkey_available (ADR-321).
  available(): boolean {
    return this.client.isReady
  }

  // Připojený klient se zavře řádně, klient ve stavu opakovaného připojování se ukončí hned.
  async close() {
    if (this.client.isReady) await this.client.close().catch(() => undefined)
    else if (this.client.isOpen) this.client.destroy()
  }
}
