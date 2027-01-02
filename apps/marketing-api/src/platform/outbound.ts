import { createHash, randomUUID } from 'node:crypto'
import { createClient, ErrorReply, type RedisClientType } from 'redis'
import {
  checkTargetUrl,
  DeliveryError,
  OutboundGateway,
  pinnedHttpsTransport,
  type BucketSpec,
  type Dialer,
  type OutboundMetrics,
  type OutboundReserves,
  type Pool,
  type QuotaStore,
  type Resolver,
  type SystemLimits,
  type TakeResult,
  type TransportRequest,
  type TransportResponse,
} from '@crm/outbound-gateway'

// Brána odchozích volání Marketingu nad sdíleným balíčkem (ADR-255, ADR-273). Implementace portu QuotaStore nad Valkey
// Marketingu se skripty Lua, které rozhodují atomicky s časem serveru, a klient HTTP, který pouští ven jen adresy
// z allowlistu systému přes transport s ochranou proti SSRF a bez sledování přesměrování. Jiná cesta ven z Marketingu
// k poskytovateli e-mailu není. Klíče nesou jen systém a id tenanta, nikdy adresu (ADR-142).

// Prefix klíčů Valkey Marketingu. Uživatel ACL Marketingu má přístup jen k němu (docs/marketing/provoz/doruceni.md).
export const OUTBOUND_KEY_PREFIX = 'mk:q:'

const TAKE = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local n = tonumber(ARGV[1])
local cost = tonumber(ARGV[2])
local wait = 0
for i = n + 1, #KEYS do
  local u = tonumber(redis.call('GET', KEYS[i]) or '0')
  if u - now > wait then wait = u - now end
end
local state = {}
for i = 1, n do
  local cap = tonumber(ARGV[1 + 2 * i])
  local rate = tonumber(ARGV[2 + 2 * i])
  if cost > cap then return {0, 0, -1} end
  local h = redis.call('HMGET', KEYS[i], 'tokens', 'ts')
  local tokens = tonumber(h[1])
  local ts = tonumber(h[2])
  if tokens == nil or ts == nil then
    tokens = cap
    ts = now
  end
  if now > ts then tokens = tokens + (now - ts) * rate / 1000 end
  if tokens > cap then tokens = cap end
  state[i] = {tokens, cap, rate}
  if tokens < cost then
    local w = math.ceil((cost - tokens) * 1000 / rate)
    if w > wait then wait = w end
  end
end
local allowed = 0
if wait <= 0 then
  allowed = 1
  wait = 0
  for i = 1, n do state[i][1] = state[i][1] - cost end
end
for i = 1, n do
  local s = state[i]
  redis.call('HSET', KEYS[i], 'tokens', tostring(s[1]), 'ts', tostring(now))
  redis.call('PEXPIRE', KEYS[i], math.ceil((s[2] - s[1]) * 1000 / s[3]) + 60000)
end
local remaining = 0
if n > 0 then remaining = math.floor(state[1][1]) end
return {allowed, remaining, wait}
`

const EXTEND_UNTIL = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local target = now + tonumber(ARGV[1])
local cur = tonumber(redis.call('GET', KEYS[1]) or '0')
if target > cur then
  redis.call('SET', KEYS[1], tostring(target), 'PX', tonumber(ARGV[1]))
  return tonumber(ARGV[1])
end
return cur - now
`

const SEM_ACQUIRE = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local lease = tonumber(ARGV[3])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
if redis.call('ZCARD', KEYS[1]) < tonumber(ARGV[1]) then
  redis.call('ZADD', KEYS[1], now + lease, ARGV[2])
  redis.call('PEXPIRE', KEYS[1], lease)
  return {1, 0}
end
local first = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
return {0, math.max(1, tonumber(first[2]) - now)}
`

const SEM_RELEASE = `return redis.call('ZREM', KEYS[1], ARGV[1])`

type Script = { source: string; sha: string }
const script = (source: string): Script => ({ source, sha: createHash('sha1').update(source).digest('hex') })
const SCRIPTS = { take: script(TAKE), extendUntil: script(EXTEND_UNTIL), semAcquire: script(SEM_ACQUIRE), semRelease: script(SEM_RELEASE) }

export type ValkeyStoreOptions = {
  url: string
  ca?: string | null
  // Časový limit jednoho příkazu, výpadek Valkey tak odeslání nezdrží o víc.
  commandTimeoutMs?: number
  // Po tolika chybách za sebou se Valkey na openMs přeskočí a potom se zkusí jedním požadavkem.
  failureThreshold?: number
  openMs?: number
  onUnavailable?: (err: unknown) => void
}

// Úložiště kvót brány nad Valkey Marketingu. Vrací null, když Valkey nejde použít, a brána pak rozhodne podle poolu:
// transakční zprávy lokálním bucketem, hromadné odložením (ADR-163 bod 4, plán oddíl 14).
export class ValkeyQuotaStore implements QuotaStore {
  private readonly client: RedisClientType
  private readonly timeoutMs: number
  private readonly threshold: number
  private readonly openMs: number
  private failures = 0
  private openUntil = 0
  private trial = false
  private closed = false

  constructor(private readonly opts: ValkeyStoreOptions) {
    this.timeoutMs = opts.commandTimeoutMs ?? 100
    this.threshold = opts.failureThreshold ?? 5
    this.openMs = opts.openMs ?? 5000
    const url = new URL(opts.url)
    const tls = url.protocol === 'rediss:' || !!opts.ca
    this.client = createClient({
      url: opts.url,
      name: 'marketing-outbound',
      disableOfflineQueue: true,
      socket: {
        connectTimeout: 1000,
        reconnectStrategy: (retries) => Math.min(100 * 2 ** retries, 5000),
        ...(tls ? { tls: true as const, servername: url.hostname, ...(opts.ca ? { ca: opts.ca } : {}) } : {}),
      },
    }) as RedisClientType
    this.client.on('error', () => undefined)
    // Start nečeká na Valkey, nedostupné úložiště nesmí zastavit proces. Do připojení rozhoduje brána bez úložiště.
    this.connecting = this.client.connect().then(
      () => undefined,
      (e: unknown) => opts.onUnavailable?.(e),
    )
  }

  private readonly connecting: Promise<void>

  // Počká na první připojení nejvýš timeoutMs, například v testu. Klient se při výpadku připojuje znovu sám.
  async ready(timeoutMs = 2000): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined
    await Promise.race([this.connecting, new Promise<void>((r) => (timer = setTimeout(r, timeoutMs)))])
    clearTimeout(timer)
    return this.client.isReady
  }

  get available(): boolean {
    return !this.closed && this.failures < this.threshold
  }

  private admit(): boolean {
    if (this.closed) return false
    if (this.failures < this.threshold) return true
    if (Date.now() < this.openUntil || this.trial) return false
    this.trial = true
    return true
  }

  private async run(s: Script, keys: string[], args: (string | number)[]): Promise<unknown | null> {
    if (!this.admit()) return null
    const tail = [String(keys.length), ...keys, ...args.map(String)]
    try {
      let reply: unknown
      try {
        reply = await this.client.sendCommand(['EVALSHA', s.sha, ...tail], { timeout: this.timeoutMs, rejectInFlight: true })
      } catch (e) {
        if (!(e instanceof ErrorReply) || !e.message.startsWith('NOSCRIPT')) throw e
        reply = await this.client.sendCommand(['EVAL', s.source, ...tail], { timeout: this.timeoutMs, rejectInFlight: true })
      }
      this.failures = 0
      this.trial = false
      return reply
    } catch (e) {
      this.trial = false
      this.failures += 1
      if (this.failures >= this.threshold) this.openUntil = Date.now() + this.openMs
      this.opts.onUnavailable?.(e)
      return null
    }
  }

  async take(buckets: BucketSpec[], cost: number, untilKeys: string[] = []): Promise<TakeResult | null> {
    const reply = (await this.run(SCRIPTS.take, [...buckets.map((b) => b.key), ...untilKeys], [buckets.length, cost, ...buckets.flatMap((b) => [b.capacity, b.perSecond])])) as [number, number, number] | null
    if (!reply) return null
    if (reply[2] === -1) throw new Error(`Cena ${cost} je vyšší než kapacita bucketu`)
    return { allowed: reply[0] === 1, remaining: reply[1], waitMs: reply[2] }
  }

  async extendUntil(key: string, ms: number): Promise<number | null> {
    const reply = await this.run(SCRIPTS.extendUntil, [key], [Math.max(1, Math.ceil(ms))])
    return reply === null ? null : Number(reply)
  }

  async semaphoreAcquire(key: string, limit: number, holder: string, leaseMs: number): Promise<{ acquired: boolean; waitMs: number } | null> {
    const reply = (await this.run(SCRIPTS.semAcquire, [key], [limit, holder, leaseMs])) as [number, number] | null
    return reply ? { acquired: reply[0] === 1, waitMs: reply[1] } : null
  }

  async semaphoreRelease(key: string, holder: string): Promise<void> {
    await this.run(SCRIPTS.semRelease, [key], [holder])
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    if (this.client.isReady) await this.client.close().catch(() => this.client.destroy())
    else if (this.client.isOpen) this.client.destroy()
  }
}

// Systémy odchozích volání Marketingu. ses je odeslání přes Amazon SES v2, ses_admin čtení limitů účtu a stavu domén
// (vlastní limit, aby nečerpalo rychlost odesílání), sns je stažení
// certifikátu podpisu a potvrzení odběru (ADR-273, ADR-275). crm je veřejné API CRM (ADR-324).
export type OutboundSystem = 'ses' | 'ses_admin' | 'sns' | 'crm'

export type HttpRequest = {
  system: OutboundSystem
  scope: string
  pool: Pool
  method: 'GET' | 'POST'
  url: string
  headers: Record<string, string>
  body?: string
  timeoutMs: number
  // Konec rozpočtu čekání bulk volání v ms epochy. Po něm brána volání odloží (OutboundDeferred).
  deadline?: number
  signal?: AbortSignal
}

export type HttpResponse = { status: number; headers: Record<string, string>; body: Buffer }

// Klient HTTP adaptérů poskytovatele. Odmítnutou adresu vrací jako DeliveryError s kódem kontroly cíle.
export type OutboundHttp = (req: HttpRequest) => Promise<HttpResponse>

export type OutboundHttpOptions = {
  gateway: OutboundGateway<OutboundSystem>
  // Povolené domény po systémech. Adresa mimo ně se nezavolá, systém bez seznamu nesmí přes tohoto klienta nic.
  allowlist: Partial<Record<OutboundSystem, string[]>>
  resolve?: Resolver
  dial?: Dialer
  maxResponseBytes?: number
}

export function outboundHttp(opts: OutboundHttpOptions): OutboundHttp {
  const transport = pinnedHttpsTransport({ ...(opts.resolve ? { resolve: opts.resolve } : {}), ...(opts.dial ? { dial: opts.dial } : {}), maxResponseBytes: opts.maxResponseBytes ?? 256 * 1024 })
  return async (req) => {
    const checked = checkTargetUrl(req.url, opts.allowlist[req.system] ?? [])
    if ('error' in checked) throw new DeliveryError(checked.error)
    const signal = req.signal ?? new AbortController().signal
    const call: TransportRequest = { url: checked.url, method: req.method, headers: req.headers, timeoutMs: req.timeoutMs, signal, readBody: true, ...(req.body !== undefined ? { body: req.body } : {}) }
    const res: TransportResponse = await opts.gateway.send({ system: req.system, scope: req.scope, pool: req.pool, signal, timeoutMs: req.timeoutMs, ...(req.deadline !== undefined ? { deadline: req.deadline } : {}) }, () => transport(call))
    return { status: res.status, headers: res.headers ?? {}, body: res.body ?? Buffer.alloc(0) }
  }
}

// Rozpočet čekání volání CRM ve workeru. Čekání na sdílený limit delší než rozpočet práci odloží bez volání (ADR-324).
export const CRM_WAIT_BUDGET_MS = 2000

// fetch pro klienta veřejného API CRM přes bránu odchozích volání (systém crm, rozsah tenant, pool bulk). Retry-After
// a hlavičky RateLimit z odpovědí CRM se sdílí přes Valkey pro všechny pody, takže po 429 další položky fronty CRM
// nevolají a počkají (ADR-163, ADR-216, ADR-324). Přesměrování brána nesleduje.
export function gatewayFetch(gateway: OutboundGateway<OutboundSystem>, scope: string, opts: { budgetMs?: number } = {}): typeof fetch {
  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    const { signal, ...rest } = init
    return gateway.fetch({ system: 'crm', scope, pool: 'bulk', signal: signal ?? new AbortController().signal, deadline: Date.now() + (opts.budgetMs ?? CRM_WAIT_BUDGET_MS), url: input instanceof Request ? input.url : input, init: rest, timeoutMs: 30_000 })
  }) as typeof fetch
}

// Chyba realtime volání, které by čekalo déle, než dovoluje brána. Dispečer z ní dělá odklad zprávy, ne chybu.
export class OutboundThrottled extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super('outbound_throttled')
  }
}

export type GatewayDeps = {
  store: QuotaStore | null
  limits: Record<OutboundSystem, SystemLimits>
  reserves: OutboundReserves
  metrics?: OutboundMetrics
  maxReplicas: number
  log?: (message: string, err?: unknown) => void
  // Jiný prefix klíčů jen pro izolaci testů, provoz používá OUTBOUND_KEY_PREFIX.
  keyPrefix?: string
}

export function createGateway(deps: GatewayDeps): OutboundGateway<OutboundSystem> {
  return new OutboundGateway<OutboundSystem>({
    store: deps.store,
    limits: deps.limits,
    reserves: deps.reserves,
    keyPrefix: deps.keyPrefix ?? OUTBOUND_KEY_PREFIX,
    throttled: (s) => new OutboundThrottled(s),
    maxReplicas: deps.maxReplicas,
    ...(deps.metrics ? { metrics: deps.metrics } : {}),
    ...(deps.log ? { log: deps.log } : {}),
  })
}

export const newHolder = () => randomUUID()
