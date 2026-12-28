import { randomUUID } from 'node:crypto'
import { KEY_PREFIX, LocalBuckets, type BucketSpec, type Pool, type RedisQuotaStore } from './quota.js'
import { OUTBOUND_LIMITS, type OutboundSystem, type SystemLimits } from './outbound-limits.js'
import { problems } from './problem.js'
import type { PolicyReader } from './policies.js'

// Brána odchozích volání (ADR-163). Jediné místo, kde moduly volají síť, architektonický test zakáže globální fetch
// v modulech. Drží token bucket na systém a rozsah limitu, bucket bulk se zmenšenou kapacitou, semafor souběhu
// a sdílené čekání podle Retry-After zdroje pro všechny pody. Rozsah je id účtu, instance nebo uživatele CRM vlastníka
// schránky, nikdy e-mail (ADR-142).
//
// Pool realtime (akce, na kterou čeká uživatel) čerpá z bucketu systému a čeká nejvýš realtimeMaxWaitMs, jinak operace
// vrátí 503 upstream-throttled. Pool bulk (úlohy a synchronizace) čerpá z bucketu systému i z bucketu bulk, takže nechá
// realtime rezervu outbound_realtime_reserve_percent, a čeká v rámci rozpočtu úlohy. Když rozpočet nestačí nebo je Redis
// nedostupný, vyhodí OutboundDeferred a úloha skončí bez chyby, další průchod pokračuje.

// Bulk volání odloženo: čekání by překročilo rozpočet úlohy (budget), nebo je Redis nedostupný (backend). Není to
// chyba zdroje, úloha skončí bez započítání neúspěchu a další průchod pokračuje od uloženého stavu.
export class OutboundDeferred extends Error {
  constructor(readonly reason: 'budget' | 'backend') {
    super(`odchozí volání odloženo: ${reason}`)
  }
}

export type OutboundCall = { pool: Pool; signal: AbortSignal; deadline?: number }

export type OutboundRequest = OutboundCall & {
  system: OutboundSystem
  scope: string
  url: URL | string
  init?: RequestInit
  timeoutMs: number
}

export type OutboundMetrics = {
  outboundRequest(system: string, pool: string, statusClass: string): void
  outboundThrottled(system: string, source: 'local' | 'remote'): void
  outboundWait(system: string, pool: string, seconds: number): void
}

// Denní spotřeba odchozích volání v Postgresu po dávkách (zadání kvót 3.4).
export type OutboundUsageSink = { add(entries: { key: string; subject: string; count: number }[]): Promise<void> }

export type OutboundDeps = {
  store: RedisQuotaStore | null
  policies: Pick<PolicyReader, 'get'>
  metrics?: OutboundMetrics
  usage?: OutboundUsageSink
  // Nejvyšší počet podů API (maxReplicas HPA). Při výpadku Redisu dostane každý pod jen tento díl limitu realtime.
  maxReplicas: number
  realtimeMaxWaitMs?: number
  // Lease místa v semaforu, delší než časový limit volání. Pád podu místo uvolní po vypršení lease.
  semaphoreLeaseMs?: number
  usageFlushMs?: number
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  now?: () => number
  fetch?: typeof fetch
  log?: (message: string, err?: unknown) => void
  // Náhrada katalogu limitů jen pro testy, aby šel limit vyčerpat malým počtem volání.
  limits?: Partial<Record<OutboundSystem, SystemLimits>>
}

export const REALTIME_MAX_WAIT_MS = 2000

const sleepFor = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason)
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })

// Retry-After v sekundách nebo jako datum HTTP, v milisekundách.
export function retryAfterMs(value: string | null, now: number): number | null {
  if (value === null) return null
  const v = value.trim()
  if (/^\d+$/.test(v)) return Number(v) * 1000
  const at = Date.parse(v)
  return Number.isNaN(at) ? null : Math.max(0, at - now)
}

const statusClass = (status: number) => `${Math.floor(status / 100)}xx`

export class OutboundGateway {
  private readonly local: LocalBuckets
  private readonly localSemaphores = new Map<string, number>()
  private readonly pending = new Map<string, number>()
  private readonly timer: NodeJS.Timeout | null
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>
  private readonly now: () => number

  constructor(private readonly deps: OutboundDeps) {
    this.now = deps.now ?? Date.now
    this.sleep = deps.sleep ?? sleepFor
    this.local = new LocalBuckets(this.now)
    this.timer = deps.usage ? setInterval(() => void this.flush().catch((e) => deps.log?.('zápis denní spotřeby odchozích volání selhal', e)), deps.usageFlushMs ?? 30_000) : null
    this.timer?.unref()
  }

  private limitsOf(system: OutboundSystem): SystemLimits {
    return this.deps.limits?.[system] ?? OUTBOUND_LIMITS[system]
  }

  private keys(system: OutboundSystem, scope: string) {
    const base = `${KEY_PREFIX}out:{${system}:${scope}}`
    return { base, until: `${base}:until`, bulkUntil: `${base}:bulk:until`, semaphore: `${KEY_PREFIX}sem:{${system}:${scope}}` }
  }

  // Buckety rozhodnutí. Kapacita systému je limit výrobce bez rezervy pro jiné integrace zákazníka, bucket bulk z ní
  // nechá podíl realtime. Při výpadku Redisu dostane pod jen díl realtime podle maxReplicas.
  private async buckets(system: OutboundSystem, scope: string, pool: Pool, localShare: boolean): Promise<BucketSpec[]> {
    const rates = this.limitsOf(system).rates
    if (!rates.length) return []
    const [partner, reserve] = await Promise.all([this.deps.policies.get<number>('outbound_partner_reserve_percent'), this.deps.policies.get<number>('outbound_realtime_reserve_percent')])
    const { base } = this.keys(system, scope)
    const out: BucketSpec[] = []
    rates.forEach((r, i) => {
      let capacity = (r.limit * (100 - partner)) / 100
      if (localShare) capacity = capacity / Math.max(1, this.deps.maxReplicas)
      capacity = Math.max(1, Math.floor(capacity))
      out.push({ key: `${base}:w${i}`, capacity, perSecond: capacity / r.windowSeconds })
      if (pool === 'bulk') {
        const bulk = Math.max(1, Math.floor((capacity * (100 - reserve)) / 100))
        out.push({ key: `${base}:w${i}:bulk`, capacity: bulk, perSecond: bulk / r.windowSeconds })
      }
    })
    return out
  }

  // Čeká na token podle poolu. Realtime nejvýš realtimeMaxWaitMs, pak 503 upstream-throttled. Bulk v rozpočtu úlohy,
  // pak OutboundDeferred. Bulk při nedostupném Redisu nečeká, protože bez sdíleného stavu by bulk z více podů mohl
  // vyčerpat limit zdroje i pro realtime (zadání 3.5).
  private async acquire(req: OutboundRequest): Promise<number> {
    const { until, bulkUntil } = this.keys(req.system, req.scope)
    const untilKeys = req.pool === 'bulk' ? [until, bulkUntil] : [until]
    const started = this.now()
    const maxWait = this.deps.realtimeMaxWaitMs ?? REALTIME_MAX_WAIT_MS
    for (;;) {
      let result = this.deps.store ? await this.deps.store.take(await this.buckets(req.system, req.scope, req.pool, false), 1, untilKeys) : null
      if (!result) {
        if (this.deps.store && req.pool === 'bulk') throw new OutboundDeferred('backend')
        result = this.local.take(await this.buckets(req.system, req.scope, req.pool, this.deps.store !== null), 1, untilKeys)
      }
      if (result.allowed) return this.now() - started
      this.deps.metrics?.outboundThrottled(req.system, 'local')
      const waited = this.now() - started
      if (req.pool === 'realtime' && waited + result.waitMs > maxWait) throw problems.upstreamThrottled(Math.max(1, Math.ceil(result.waitMs / 1000)))
      if (req.pool === 'bulk' && req.deadline !== undefined && this.now() + result.waitMs > req.deadline) throw new OutboundDeferred('budget')
      await this.sleep(result.waitMs, req.signal)
    }
  }

  // Místo v semaforu souběhu. Bez Redisu lokální semafor s hodnotou 1 na pod (zadání 3.5).
  private async enter(req: OutboundRequest, waited: number): Promise<(() => Promise<void>) | null> {
    const limit = this.limitsOf(req.system).concurrency
    if (limit === null) return null
    const { semaphore } = this.keys(req.system, req.scope)
    const holder = randomUUID()
    const lease = this.deps.semaphoreLeaseMs ?? Math.max(60_000, req.timeoutMs + 10_000)
    const started = this.now() - waited
    const maxWait = this.deps.realtimeMaxWaitMs ?? REALTIME_MAX_WAIT_MS
    for (;;) {
      const r = this.deps.store ? await this.deps.store.semaphoreAcquire(semaphore, limit, holder, lease) : null
      if (r?.acquired) return () => this.deps.store!.semaphoreRelease(semaphore, holder)
      let waitMs: number
      if (r) waitMs = Math.min(r.waitMs, 250)
      else {
        if (this.deps.store && req.pool === 'bulk') throw new OutboundDeferred('backend')
        const held = this.localSemaphores.get(semaphore) ?? 0
        if (held < 1) {
          this.localSemaphores.set(semaphore, held + 1)
          return async () => {
            const n = (this.localSemaphores.get(semaphore) ?? 1) - 1
            if (n <= 0) this.localSemaphores.delete(semaphore)
            else this.localSemaphores.set(semaphore, n)
          }
        }
        waitMs = 50
      }
      const elapsed = this.now() - started
      if (req.pool === 'realtime' && elapsed + waitMs > maxWait) throw problems.upstreamThrottled(1)
      if (req.pool === 'bulk' && req.deadline !== undefined && this.now() + waitMs > req.deadline) throw new OutboundDeferred('budget')
      await this.sleep(waitMs, req.signal)
    }
  }

  // Přečte odpověď zdroje: Retry-After u 429 a 503 zapíše do sdíleného čekání pro všechny pody (jen prodloužením),
  // pokles zbývající kapacity okna pod rezervu pro jiné integrace posune čekání bulk na konec okna zdroje.
  async observe(system: OutboundSystem, scope: string, res: Response): Promise<void> {
    const limits = this.limitsOf(system)
    const { until, bulkUntil } = this.keys(system, scope)
    const now = this.now()
    if (res.status === 429 || res.status === 503) {
      const wait = retryAfterMs(res.headers.get('retry-after'), now) ?? limits.throttledWaitMs?.(res.headers) ?? null
      if (res.status === 429 || wait !== null) this.deps.metrics?.outboundThrottled(system, 'remote')
      if (wait !== null && wait > 0) await this.extend(until, wait)
    }
    const reported = limits.reported?.(res.headers, now)
    if (reported && reported.windowMs !== 'daily' && reported.max > 0) {
      const partner = await this.deps.policies.get<number>('outbound_partner_reserve_percent')
      if (reported.remaining <= Math.ceil((reported.max * partner) / 100) && reported.windowMs > 0) await this.extend(bulkUntil, reported.windowMs)
    }
  }

  private async extend(key: string, ms: number) {
    const shared = this.deps.store ? await this.deps.store.extendUntil(key, ms) : null
    if (shared === null) this.local.extendUntil(key, ms)
  }

  // Doručení webhooku (ADR-218) přes stejné limity, semafor, metriky a denní spotřebu jako ostatní odchozí volání.
  // Spojení dělá transport s ochranou proti SSRF z platformy (webhook-target.ts), ne globální fetch, protože musí připnout
  // ověřenou adresu a nesledovat přesměrování. Retry-After odpovědi 429 a 503 se sdílí pro všechny pody.
  async send<T extends { status: number; retryAfter?: string | null }>(req: OutboundCall & { system: OutboundSystem; scope: string; timeoutMs: number }, call: () => Promise<T>): Promise<T> {
    const started = this.now()
    const waited = await this.acquire({ ...req, url: '', init: {} })
    const release = await this.enter({ ...req, url: '', init: {} }, waited)
    this.deps.metrics?.outboundWait(req.system, req.pool, (this.now() - started) / 1000)
    try {
      const res = await call()
      this.deps.metrics?.outboundRequest(req.system, req.pool, statusClass(res.status))
      this.count(req.system, req.scope)
      await this.observe(req.system, req.scope, new Response(null, { status: res.status === 0 ? 599 : Math.min(599, Math.max(200, res.status)), headers: res.retryAfter ? { 'retry-after': res.retryAfter } : {} }))
      return res
    } catch (e) {
      this.deps.metrics?.outboundRequest(req.system, req.pool, 'error')
      throw e
    } finally {
      await release?.()
    }
  }

  // Odchozí volání: token, semafor, fetch s časovým limitem, observe, metriky a denní spotřeba. Chyby sítě a stavové
  // kódy vyhodnocuje volající adaptér, brána jen sdílí čekání a hlídá limity.
  async fetch(req: OutboundRequest): Promise<Response> {
    // Webhook jde jen přes send s transportem s ochranou proti SSRF, ne přes fetch.
    if (req.system === 'webhook') throw new Error('Doručení webhooku jde jen přes send')
    const started = this.now()
    const waited = await this.acquire(req)
    const release = await this.enter(req, waited)
    this.deps.metrics?.outboundWait(req.system, req.pool, (this.now() - started) / 1000)
    try {
      const res = await (this.deps.fetch ?? fetch)(req.url, { ...req.init, signal: AbortSignal.any([req.signal, AbortSignal.timeout(req.timeoutMs)]) })
      this.deps.metrics?.outboundRequest(req.system, req.pool, statusClass(res.status))
      this.count(req.system, req.scope)
      await this.observe(req.system, req.scope, res)
      return res
    } catch (e) {
      this.deps.metrics?.outboundRequest(req.system, req.pool, 'error')
      throw e
    } finally {
      await release?.()
    }
  }

  private count(system: OutboundSystem, scope: string) {
    const key = `${system}\u0000${scope}`
    this.pending.set(key, (this.pending.get(key) ?? 0) + 1)
  }

  // Zapíše nasčítanou denní spotřebu jednou dávkou. Při selhání se počty vrátí a zapíšou příště.
  async flush(): Promise<void> {
    if (!this.deps.usage || !this.pending.size) return
    const batch = [...this.pending]
    this.pending.clear()
    try {
      await this.deps.usage.add(batch.map(([k, count]) => {
        const [system, scope] = k.split('\u0000') as [string, string]
        return { key: `out:${system}`, subject: scope, count }
      }))
    } catch (e) {
      for (const [k, n] of batch) this.pending.set(k, (this.pending.get(k) ?? 0) + n)
      throw e
    }
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    await this.flush()
  }
}
