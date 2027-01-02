import { randomUUID } from 'node:crypto'
import { LocalBuckets, type BucketSpec, type Pool, type QuotaStore } from './buckets.js'

// Brána odchozích volání (ADR-163). Drží token bucket na systém a rozsah limitu, bucket bulk se zmenšenou kapacitou,
// semafor souběhu a sdílené čekání podle Retry-After zdroje pro všechny pody. Rozsah je id účtu, instance nebo jiný
// identifikátor bez osobních údajů (ADR-142). Katalog limitů, prefix klíčů, politiky rezerv a chybu pro realtime dodává
// aplikace, kvóty jdou přes port QuotaStore, takže balíček nezávisí na Redisu ani na žádné aplikaci (ADR-222, ADR-246).
//
// Pool realtime (akce, na kterou čeká uživatel) čerpá z bucketu systému a čeká nejvýš realtimeMaxWaitMs, jinak vyhodí
// chybu z deps.throttled. Pool bulk (úlohy a synchronizace) čerpá z bucketu systému i z bucketu bulk, takže nechá realtime
// rezervu, a čeká v rámci rozpočtu úlohy. Když rozpočet nestačí nebo úložiště kvót nejde použít, vyhodí OutboundDeferred
// a úloha skončí bez chyby, další průchod pokračuje. Přesměrování brána nikdy nesleduje.

// Bulk volání odloženo: čekání by překročilo rozpočet úlohy (budget), nebo je úložiště kvót nedostupné (backend). Není to
// chyba zdroje, úloha skončí bez započítání neúspěchu a další průchod pokračuje od uloženého stavu. waitMs je čekání,
// které rozpočet přesáhlo (například sdílené Retry-After zdroje), aby volající odložil práci právě o ně. Bez úložiště je null.
export class OutboundDeferred extends Error {
  constructor(
    readonly reason: 'budget' | 'backend',
    readonly waitMs: number | null = null,
  ) {
    super(`odchozí volání odloženo: ${reason}`)
  }
}

// Okno limitu: počet volání za počet sekund.
export type RateWindow = { limit: number; windowSeconds: number }

// Zbývající kapacita hlášená zdrojem v odpovědi. windowMs je doba do obnovení okna, daily znamená klouzavý denní
// limit bez pevného konce okna, o kterém rozhoduje adaptér.
export type ReportedCapacity = { remaining: number; max: number; windowMs: number | 'daily' }

export type SystemLimits = {
  // Limity výrobce na rozsah (účet, schránka). Prázdný seznam znamená limit podle tarifu, jen z odpovědí zdroje. Funkce
  // dává limit podle rozsahu v okamžiku rozhodnutí, například rychlost účtu poskytovatele načtenou z jeho API a sníženou
  // politikou tenanta (Marketing, ADR-273).
  rates: RateWindow[] | ((scope: string) => RateWindow[] | Promise<RateWindow[]>)
  // Nejvyšší počet souběžných volání na rozsah, null bez limitu.
  concurrency: number | null
  // Dokumentace výrobce, ze které katalog vychází.
  source: string
  // Zbývající kapacita z hlaviček odpovědi.
  reported?(headers: Headers, now: number): ReportedCapacity | null
  // Čekání v ms po 429 nebo 503 bez hlavičky Retry-After, null když ho zdroj neurčuje (pak odstup řídí adaptér).
  throttledWaitMs?(headers: Headers): number | null
}

export type OutboundCall = { pool: Pool; signal: AbortSignal; deadline?: number }

export type OutboundRequest<S extends string> = OutboundCall & {
  system: S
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

// Denní spotřeba odchozích volání po dávkách (aplikace ji ukládá do Postgresu).
export type OutboundUsageSink = { add(entries: { key: string; subject: string; count: number }[]): Promise<void> }

// Podíly limitu jako politiky aplikace s x-policy-evaluation current, čtené při každém rozhodnutí. partnerReservePercent
// nechá část limitu výrobce jiným integracím zákazníka, realtimeReservePercent je podíl, který bulk nevyčerpá. Systém
// a rozsah dovolí číst politiku podle rozsahu, například podle tenanta (ADR-273), funkce bez parametrů zůstávají platné.
export type OutboundReserves = { partnerReservePercent(system: string, scope: string): Promise<number>; realtimeReservePercent(system: string, scope: string): Promise<number> }

export type GatewayOptions<S extends string> = {
  store: QuotaStore | null
  limits: Record<S, SystemLimits>
  reserves: OutboundReserves
  // Prefix klíčů v úložišti kvót, na který má aplikace uživatele ACL.
  keyPrefix: string
  // Chyba realtime volání, které by čekalo déle než realtimeMaxWaitMs. Aplikace z ní dělá 503 s Retry-After.
  throttled(retryAfterSeconds: number): Error
  // Systémy, které jdou jen přes send s vlastním transportem (například doručení webhooků s ochranou proti SSRF).
  sendOnly?: readonly S[]
  metrics?: OutboundMetrics
  usage?: OutboundUsageSink
  // Nejvyšší počet podů. Při výpadku úložiště dostane každý pod jen tento díl limitu realtime.
  maxReplicas: number
  realtimeMaxWaitMs?: number
  // Lease místa v semaforu, delší než časový limit volání. Pád podu místo uvolní po vypršení lease.
  semaphoreLeaseMs?: number
  usageFlushMs?: number
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  now?: () => number
  fetch?: typeof fetch
  log?: (message: string, err?: unknown) => void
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

export class OutboundGateway<S extends string> {
  private readonly local: LocalBuckets
  private readonly localSemaphores = new Map<string, number>()
  private readonly pending = new Map<string, number>()
  private readonly timer: NodeJS.Timeout | null
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>
  private readonly now: () => number

  constructor(private readonly opts: GatewayOptions<S>) {
    this.now = opts.now ?? Date.now
    this.sleep = opts.sleep ?? sleepFor
    this.local = new LocalBuckets(this.now)
    this.timer = opts.usage ? setInterval(() => void this.flush().catch((e) => opts.log?.('zápis denní spotřeby odchozích volání selhal', e)), opts.usageFlushMs ?? 30_000) : null
    this.timer?.unref()
  }

  private keys(system: S, scope: string) {
    const base = `${this.opts.keyPrefix}out:{${system}:${scope}}`
    return { base, until: `${base}:until`, bulkUntil: `${base}:bulk:until`, semaphore: `${this.opts.keyPrefix}sem:{${system}:${scope}}` }
  }

  // Buckety rozhodnutí. Kapacita systému je limit výrobce bez rezervy pro jiné integrace zákazníka, bucket bulk z ní
  // nechá podíl realtime. Při výpadku úložiště dostane pod jen díl realtime podle maxReplicas.
  private async buckets(system: S, scope: string, pool: Pool, localShare: boolean): Promise<BucketSpec[]> {
    const spec = this.opts.limits[system].rates
    const rates = typeof spec === 'function' ? await spec(scope) : spec
    if (!rates.length) return []
    const [partner, reserve] = await Promise.all([this.opts.reserves.partnerReservePercent(system, scope), this.opts.reserves.realtimeReservePercent(system, scope)])
    const { base } = this.keys(system, scope)
    const out: BucketSpec[] = []
    rates.forEach((r, i) => {
      let capacity = (r.limit * (100 - partner)) / 100
      if (localShare) capacity = capacity / Math.max(1, this.opts.maxReplicas)
      capacity = Math.max(1, Math.floor(capacity))
      out.push({ key: `${base}:w${i}`, capacity, perSecond: capacity / r.windowSeconds })
      if (pool === 'bulk') {
        const bulk = Math.max(1, Math.floor((capacity * (100 - reserve)) / 100))
        out.push({ key: `${base}:w${i}:bulk`, capacity: bulk, perSecond: bulk / r.windowSeconds })
      }
    })
    return out
  }

  // Čeká na token podle poolu. Realtime nejvýš realtimeMaxWaitMs, pak chyba throttled. Bulk v rozpočtu úlohy, pak
  // OutboundDeferred. Bulk při nedostupném úložišti nečeká, protože bez sdíleného stavu by bulk z více podů mohl
  // vyčerpat limit zdroje i pro realtime.
  private async acquire(req: OutboundCall & { system: S; scope: string }): Promise<number> {
    const { until, bulkUntil } = this.keys(req.system, req.scope)
    const untilKeys = req.pool === 'bulk' ? [until, bulkUntil] : [until]
    const started = this.now()
    const maxWait = this.opts.realtimeMaxWaitMs ?? REALTIME_MAX_WAIT_MS
    for (;;) {
      let result = this.opts.store ? await this.opts.store.take(await this.buckets(req.system, req.scope, req.pool, false), 1, untilKeys) : null
      if (!result) {
        if (this.opts.store && req.pool === 'bulk') throw new OutboundDeferred('backend')
        result = this.local.take(await this.buckets(req.system, req.scope, req.pool, this.opts.store !== null), 1, untilKeys)
      }
      if (result.allowed) return this.now() - started
      this.opts.metrics?.outboundThrottled(req.system, 'local')
      const waited = this.now() - started
      if (req.pool === 'realtime' && waited + result.waitMs > maxWait) throw this.opts.throttled(Math.max(1, Math.ceil(result.waitMs / 1000)))
      if (req.pool === 'bulk' && req.deadline !== undefined && this.now() + result.waitMs > req.deadline) throw new OutboundDeferred('budget', result.waitMs)
      await this.sleep(result.waitMs, req.signal)
    }
  }

  // Místo v semaforu souběhu. Bez úložiště lokální semafor s hodnotou 1 na pod.
  private async enter(req: OutboundCall & { system: S; scope: string; timeoutMs: number }, waited: number): Promise<(() => Promise<void>) | null> {
    const limit = this.opts.limits[req.system].concurrency
    if (limit === null) return null
    const { semaphore } = this.keys(req.system, req.scope)
    const holder = randomUUID()
    const lease = this.opts.semaphoreLeaseMs ?? Math.max(60_000, req.timeoutMs + 10_000)
    const started = this.now() - waited
    const maxWait = this.opts.realtimeMaxWaitMs ?? REALTIME_MAX_WAIT_MS
    for (;;) {
      const r = this.opts.store ? await this.opts.store.semaphoreAcquire(semaphore, limit, holder, lease) : null
      if (r?.acquired) return () => this.opts.store!.semaphoreRelease(semaphore, holder)
      let waitMs: number
      if (r) waitMs = Math.min(r.waitMs, 250)
      else {
        if (this.opts.store && req.pool === 'bulk') throw new OutboundDeferred('backend')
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
      if (req.pool === 'realtime' && elapsed + waitMs > maxWait) throw this.opts.throttled(1)
      if (req.pool === 'bulk' && req.deadline !== undefined && this.now() + waitMs > req.deadline) throw new OutboundDeferred('budget', waitMs)
      await this.sleep(waitMs, req.signal)
    }
  }

  // Přečte odpověď zdroje: Retry-After u 429 a 503 zapíše do sdíleného čekání pro všechny pody (jen prodloužením),
  // pokles zbývající kapacity okna pod rezervu pro jiné integrace posune čekání bulk na konec okna zdroje.
  async observe(system: S, scope: string, res: Response): Promise<void> {
    const limits = this.opts.limits[system]
    const { until, bulkUntil } = this.keys(system, scope)
    const now = this.now()
    if (res.status === 429 || res.status === 503) {
      const wait = retryAfterMs(res.headers.get('retry-after'), now) ?? limits.throttledWaitMs?.(res.headers) ?? null
      if (res.status === 429 || wait !== null) this.opts.metrics?.outboundThrottled(system, 'remote')
      if (wait !== null && wait > 0) await this.extend(until, wait)
    }
    const reported = limits.reported?.(res.headers, now)
    if (reported && reported.windowMs !== 'daily' && reported.max > 0) {
      const partner = await this.opts.reserves.partnerReservePercent(system, scope)
      if (reported.remaining <= Math.ceil((reported.max * partner) / 100) && reported.windowMs > 0) await this.extend(bulkUntil, reported.windowMs)
    }
  }

  private async extend(key: string, ms: number) {
    const shared = this.opts.store ? await this.opts.store.extendUntil(key, ms) : null
    if (shared === null) this.local.extendUntil(key, ms)
  }

  // Volání s vlastním transportem (například doručení webhooku s ochranou proti SSRF, target.ts) přes stejné limity, semafor,
  // metriky a denní spotřebu. Retry-After odpovědi 429 a 503 se sdílí pro všechny pody.
  async send<T extends { status: number; retryAfter?: string | null }>(req: OutboundCall & { system: S; scope: string; timeoutMs: number }, call: () => Promise<T>): Promise<T> {
    const started = this.now()
    const waited = await this.acquire(req)
    const release = await this.enter(req, waited)
    this.opts.metrics?.outboundWait(req.system, req.pool, (this.now() - started) / 1000)
    try {
      const res = await call()
      this.opts.metrics?.outboundRequest(req.system, req.pool, statusClass(res.status))
      this.count(req.system, req.scope)
      await this.observe(req.system, req.scope, new Response(null, { status: res.status === 0 ? 599 : Math.min(599, Math.max(200, res.status)), headers: res.retryAfter ? { 'retry-after': res.retryAfter } : {} }))
      return res
    } catch (e) {
      this.opts.metrics?.outboundRequest(req.system, req.pool, 'error')
      throw e
    } finally {
      await release?.()
    }
  }

  // Odchozí volání: token, semafor, fetch s časovým limitem a bez sledování přesměrování (přesměrování je chyba sítě),
  // observe, metriky a denní spotřeba. Chyby sítě a stavové kódy vyhodnocuje volající adaptér.
  async fetch(req: OutboundRequest<S>): Promise<Response> {
    if (this.opts.sendOnly?.includes(req.system)) throw new Error(`Systém ${req.system} jde jen přes send`)
    const started = this.now()
    const waited = await this.acquire(req)
    const release = await this.enter(req, waited)
    this.opts.metrics?.outboundWait(req.system, req.pool, (this.now() - started) / 1000)
    try {
      const res = await (this.opts.fetch ?? fetch)(req.url, { ...req.init, redirect: 'error', signal: AbortSignal.any([req.signal, AbortSignal.timeout(req.timeoutMs)]) })
      this.opts.metrics?.outboundRequest(req.system, req.pool, statusClass(res.status))
      this.count(req.system, req.scope)
      await this.observe(req.system, req.scope, res)
      return res
    } catch (e) {
      this.opts.metrics?.outboundRequest(req.system, req.pool, 'error')
      throw e
    } finally {
      await release?.()
    }
  }

  private count(system: S, scope: string) {
    const key = `${system}\u0000${scope}`
    this.pending.set(key, (this.pending.get(key) ?? 0) + 1)
  }

  // Zapíše nasčítanou denní spotřebu jednou dávkou. Při selhání se počty vrátí a zapíšou příště.
  async flush(): Promise<void> {
    if (!this.opts.usage || !this.pending.size) return
    const batch = [...this.pending]
    this.pending.clear()
    try {
      await this.opts.usage.add(
        batch.map(([k, count]) => {
          const [system, scope] = k.split('\u0000') as [string, string]
          return { key: `out:${system}`, subject: scope, count }
        }),
      )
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
