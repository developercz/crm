import { createHash } from 'node:crypto'
import { createClient, ErrorReply, type RedisClientType } from 'redis'
import type { PolicyReader } from './policies.js'

// Kvóty (ADR-163). Token bucket v Redisu (Valkey) se skriptem Lua, který rozhoduje atomicky s časem serveru Redis,
// takže dva pody nemohou utratit stejný token a rozdíl hodin podů rozhodnutí neovlivní. Při výpadku Redisu příchozí
// kvóta pokračuje lokálním bucketem v podu, protože kvóta chrání dostupnost, ne data, a Redis nesmí snižovat SLO 99,5 %.
// Klíče nesou jen id uživatele CRM, id účtu nebo název systému, nikdy e-mail ani jiný osobní údaj (ADR-142). Klíče jednoho
// rozhodnutí mají společný hash tag {...}, aby šly později přesunout do clusteru Redis beze změny skriptu.

export type Pool = 'realtime' | 'bulk'
export const POOLS: readonly Pool[] = ['realtime', 'bulk']

// Bucket jednoho rozhodnutí: kapacita (nárazová rezerva) a doplňování za sekundu.
export type BucketSpec = { key: string; capacity: number; perSecond: number }
// Výsledek odebrání: povoleno, zbývající tokeny prvního bucketu a čekání do dostupnosti ceny v milisekundách.
export type TakeResult = { allowed: boolean; remaining: number; waitMs: number }

// Prefix všech klíčů kvót. Uživatel ACL crm-api má přístup jen k němu (docs/provoz/kvoty.md).
export const KEY_PREFIX = 'crm:q:'
export const inboundKey = (pool: Pool, userId: string) => `${KEY_PREFIX}in:{${pool}:${userId}}`

// Odebrání ceny ze všech bucketů najednou, nebo z žádného. KEYS: n bucketů a potom klíče sdíleného čekání (until).
// ARGV: n, cena a pro každý bucket kapacita a doplňování za sekundu. Čas je z příkazu TIME serveru, Redis od verze 7
// a Valkey replikují jen efekty skriptu, takže zápis po TIME je bezpečný. Tokeny nad novou kapacitou se oříznou,
// takže snížení limitu politikou platí od dalšího požadavku (ADR-62). Expirace je doba do plného doplnění a 60 s.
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

// Sdílené čekání: prodlouží konec čekání na čas serveru plus ARGV[1] ms, nikdy ho nezkrátí. Vrací zbývající čekání v ms.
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

// Semafor souběhu: seřazená množina držitelů s časem vypršení lease. Prošlé držitele odebere, a když je místo, přidá nového.
// ARGV: limit, id držitele, lease v ms. Vrací {1, 0}, nebo {0, čekání do vypršení nejstaršího držitele v ms}.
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

export type QuotaBackendErrorKind = 'timeout' | 'connection' | 'script'

// Metriky kvót bez osobních údajů a bez štítku uživatele (ADR-61). Implementuje je Metrics.
export type QuotaMetrics = {
  quotaBackendUp(up: boolean): void
  quotaBackendError(kind: QuotaBackendErrorKind): void
}

export type RedisQuotaOptions = {
  url: string
  // CA v PEM pro ověření certifikátu serveru u adresy rediss:// (REDIS_CA). Jméno serveru se ověřuje vždy.
  ca?: string
  // Časový limit jednoho příkazu. Výpadek tak latenci API nezvýší o víc než tento limit (zadání 3.5).
  commandTimeoutMs?: number
  // Po tolika chybách za sebou jistič Redis na openMs přeskočí a potom ho zkusí jedním požadavkem.
  failureThreshold?: number
  openMs?: number
  metrics?: QuotaMetrics
  log?: (message: string, err?: unknown) => void
}

// Klient Redisu kvót s časovým limitem příkazu a jističem. Vrací null, když Redis nejde použít, a volající pak rozhodne
// sám: příchozí kvóta lokálním bucketem, odchozí bulk čekáním (ADR-163). Klient Redisu smí používat jen platforma kvót
// a brána odchozích volání, hlídá to architektonický test.
export class RedisQuotaStore {
  private readonly client: RedisClientType
  private readonly timeoutMs: number
  private readonly threshold: number
  private readonly openMs: number
  private failures = 0
  private openUntil = 0
  private trial = false
  private up = true
  private closed = false

  constructor(private readonly opts: RedisQuotaOptions) {
    this.timeoutMs = opts.commandTimeoutMs ?? 50
    this.threshold = opts.failureThreshold ?? 5
    this.openMs = opts.openMs ?? 5000
    const url = new URL(opts.url)
    const tls = url.protocol === 'rediss:'
    this.client = createClient({
      url: opts.url,
      name: 'crm-api',
      // Příkaz při odpojení selže hned, nečeká ve frontě. Jistič pak Redis přeskočí bez zdržení požadavků.
      disableOfflineQueue: true,
      socket: {
        connectTimeout: 1000,
        reconnectStrategy: (retries) => Math.min(100 * 2 ** retries, 5000),
        ...(tls ? { tls: true as const, servername: url.hostname, ...(opts.ca ? { ca: opts.ca } : {}) } : {}),
      },
    }) as RedisClientType
    // Chyby připojení hlásí jistič a metrika. Neobsloužená událost error by ukončila proces.
    this.client.on('error', () => {})
    opts.metrics?.quotaBackendUp(true)
    // Start nečeká na Redis: nedostupný Redis nesmí zastavit API, kvóta mezitím běží lokálně.
    this.client.connect().catch((e) => opts.log?.('připojení k Redisu kvót selhalo, kvóty běží lokálně', e))
  }

  // Lze Redis použít? Při otevřeném jističi ne, po uplynutí doby jističe projde jeden zkušební požadavek.
  private admit(): boolean {
    if (this.closed) return false
    if (this.failures < this.threshold) return true
    if (Date.now() < this.openUntil || this.trial) return false
    this.trial = true
    return true
  }

  private succeeded() {
    this.failures = 0
    this.trial = false
    if (!this.up) {
      this.up = true
      this.opts.metrics?.quotaBackendUp(true)
    }
  }

  private failed(kind: QuotaBackendErrorKind, err: unknown) {
    this.opts.metrics?.quotaBackendError(kind)
    this.trial = false
    this.failures += 1
    if (this.failures >= this.threshold) {
      this.openUntil = Date.now() + this.openMs
      if (this.up) {
        this.up = false
        this.opts.metrics?.quotaBackendUp(false)
        this.opts.log?.('Redis kvót je nedostupný, kvóty běží lokálně', err)
      }
    }
  }

  // Je jistič zavřený? Otevřený jistič znamená výpadek Redisu (metrika crm_quota_backend_up).
  get available(): boolean {
    return !this.closed && this.failures < this.threshold
  }

  private async send(args: string[]): Promise<unknown> {
    return this.client.sendCommand(args, { timeout: this.timeoutMs, rejectInFlight: true })
  }

  // Skript přes EVALSHA a při NOSCRIPT (restart serveru bez persistence) přes EVAL. Skript nese každá verze aplikace
  // s sebou, funkce uložené na serveru by se při rolling deploy sdílely mezi verzemi (ADR-163).
  private async run(s: Script, keys: string[], args: (string | number)[]): Promise<unknown | null> {
    if (!this.admit()) return null
    const tail = [String(keys.length), ...keys, ...args.map(String)]
    try {
      let reply: unknown
      try {
        reply = await this.send(['EVALSHA', s.sha, ...tail])
      } catch (e) {
        if (!(e instanceof ErrorReply) || !e.message.startsWith('NOSCRIPT')) throw e
        reply = await this.send(['EVAL', s.source, ...tail])
      }
      this.succeeded()
      return reply
    } catch (e) {
      const name = (e as Error)?.name ?? ''
      this.failed(e instanceof ErrorReply ? 'script' : /Timeout/.test(name) ? 'timeout' : 'connection', e)
      return null
    }
  }

  // Odebere cenu ze všech bucketů, nebo z žádného. untilKeys jsou klíče sdíleného čekání, které rozhodnutí respektuje.
  async take(buckets: BucketSpec[], cost: number, untilKeys: string[] = []): Promise<TakeResult | null> {
    const reply = (await this.run(
      SCRIPTS.take,
      [...buckets.map((b) => b.key), ...untilKeys],
      [buckets.length, cost, ...buckets.flatMap((b) => [b.capacity, b.perSecond])],
    )) as [number, number, number] | null
    if (!reply) return null
    if (reply[2] === -1) throw new Error(`Cena ${cost} je vyšší než kapacita bucketu`)
    return { allowed: reply[0] === 1, remaining: reply[1], waitMs: reply[2] }
  }

  // Prodlouží sdílené čekání o ms podle času serveru, nikdy ho nezkrátí. Vrací zbývající čekání, nebo null bez Redisu.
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
    await this.client.close().catch(() => this.client.destroy())
  }
}

// Lokální token bucket v paměti podu se stejným algoritmem jako skript v Redisu. Použije se při výpadku Redisu
// a ve vývoji bez Redisu. Efektivní limit uživatele je pak nejvýš počet podů krát politika (zadání 3.5).
export class LocalBuckets {
  private readonly buckets = new Map<string, { tokens: number; ts: number; full: number }>()
  private readonly until = new Map<string, number>()

  constructor(private readonly now: () => number = Date.now) {}

  take(buckets: BucketSpec[], cost: number, untilKeys: string[] = []): TakeResult {
    const now = this.now()
    let wait = 0
    for (const k of untilKeys) wait = Math.max(wait, (this.until.get(k) ?? 0) - now)
    const state = buckets.map((b) => {
      if (cost > b.capacity) throw new Error(`Cena ${cost} je vyšší než kapacita bucketu`)
      const s = this.buckets.get(b.key)
      let tokens = s ? s.tokens + (Math.max(0, now - s.ts) * b.perSecond) / 1000 : b.capacity
      tokens = Math.min(tokens, b.capacity)
      if (tokens < cost) wait = Math.max(wait, Math.ceil(((cost - tokens) * 1000) / b.perSecond))
      return { b, tokens }
    })
    const allowed = wait <= 0
    for (const s of state) {
      const tokens = allowed ? s.tokens - cost : s.tokens
      this.buckets.set(s.b.key, { tokens, ts: now, full: now + Math.ceil(((s.b.capacity - tokens) * 1000) / s.b.perSecond) })
    }
    if (this.buckets.size > 10_000) this.sweep(now)
    return { allowed, remaining: state.length ? Math.floor(state[0]!.tokens - (allowed ? cost : 0)) : 0, waitMs: allowed ? 0 : wait }
  }

  extendUntil(key: string, ms: number): number {
    const now = this.now()
    const target = now + Math.max(1, Math.ceil(ms))
    const cur = this.until.get(key) ?? 0
    if (target > cur) this.until.set(key, target)
    return Math.max(target, cur) - now
  }

  // Plný bucket se rovná chybějícímu, proto se plně doplněné buckety a prošlá čekání zahodí.
  private sweep(now: number) {
    for (const [k, v] of this.buckets) if (v.full <= now) this.buckets.delete(k)
    for (const [k, v] of this.until) if (v <= now) this.until.delete(k)
  }
}

// Výsledek příchozí kvóty: povoleno, nebo počet celých sekund do Retry-After, nejméně 1.
export type InboundDecision = { allowed: true } | { allowed: false; retryAfterSeconds: number }
export type InboundResult = 'allowed' | 'limited' | 'local'

export type InboundQuotaMetrics = {
  quotaDecision(pool: Pool, result: InboundResult): void
  quotaCheckDuration(seconds: number): void
}

// Politiky poolů (ADR-163). Čtou se při každém rozhodnutí přes cache politik, změna platí do 60 s (ADR-62, ADR-136).
export async function poolBucket(policies: PolicyReader, pool: Pool, userId: string): Promise<BucketSpec> {
  const [perMinute, burst] = await Promise.all([policies.get<number>(`api_quota_${pool}_per_minute`), policies.get<number>(`api_quota_${pool}_burst`)])
  return { key: inboundKey(pool, userId), capacity: burst, perSecond: perMinute / 60 }
}

// Příchozí kvóta na uživatele podle sub tokenu ve dvou poolech (ADR-163). Pool určuje klient, který token vydal (azp):
// klienti z QUOTA_REALTIME_CLIENTS čerpají z poolu realtime, každý jiný klient a token bez azp z poolu bulk,
// tedy z přísnějšího poolu (fail-closed na pool). store null znamená prostředí bez Redisu (vývoj a testy).
export class InboundQuota {
  private readonly local = new LocalBuckets()
  private readonly realtime: Set<string>

  constructor(
    private readonly deps: { store: RedisQuotaStore | null; policies: PolicyReader; realtimeClients: string[]; metrics?: InboundQuotaMetrics },
  ) {
    this.realtime = new Set(deps.realtimeClients)
  }

  poolOf(clientId: string | null): Pool {
    return clientId !== null && this.realtime.has(clientId) ? 'realtime' : 'bulk'
  }

  async check(user: { id: string; clientId: string | null }, cost: number): Promise<InboundDecision> {
    const started = process.hrtime.bigint()
    const pool = this.poolOf(user.clientId)
    const bucket = await poolBucket(this.deps.policies, pool, user.id)
    let result = this.deps.store ? await this.deps.store.take([bucket], cost) : null
    let outcome: InboundResult
    if (result) outcome = result.allowed ? 'allowed' : 'limited'
    else {
      result = this.local.take([bucket], cost)
      outcome = result.allowed ? 'local' : 'limited'
    }
    this.deps.metrics?.quotaDecision(pool, outcome)
    this.deps.metrics?.quotaCheckDuration(Number(process.hrtime.bigint() - started) / 1e9)
    return result.allowed ? { allowed: true } : { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(result.waitMs / 1000)) }
  }

  // Bucket integračního klienta v poolu bulk podle id klienta z registru s limity klienta nebo politik (ADR-216).
  // Vrací i zbývající tokeny pro hlavičku RateLimit.
  async checkClient(clientId: string, limits: { capacity: number; perSecond: number }, cost: number): Promise<{ allowed: boolean; remaining: number; retryAfterSeconds: number }> {
    const started = process.hrtime.bigint()
    const bucket: BucketSpec = { key: inboundKey('bulk', `client:${clientId}`), ...limits }
    let result = this.deps.store ? await this.deps.store.take([bucket], cost) : null
    let outcome: InboundResult
    if (result) outcome = result.allowed ? 'allowed' : 'limited'
    else {
      result = this.local.take([bucket], cost)
      outcome = result.allowed ? 'local' : 'limited'
    }
    this.deps.metrics?.quotaDecision('bulk', outcome)
    this.deps.metrics?.quotaCheckDuration(Number(process.hrtime.bigint() - started) / 1e9)
    return { allowed: result.allowed, remaining: result.remaining, retryAfterSeconds: Math.max(1, Math.ceil(result.waitMs / 1000)) }
  }
}
