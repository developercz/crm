import { describe, expect, it } from 'vitest'
import { checkTargetUrl, domainAllowed, isPublicAddress, LocalBuckets, OutboundDeferred, OutboundGateway, resolvePublic, retryAfterMs, type BucketSpec, type QuotaStore, type SystemLimits } from '../src/index.js'

// Úložiště kvót v paměti za portem QuotaStore, jako by bylo sdílené všemi pody. down simuluje výpadek (null z každé metody).
class MemoryStore implements QuotaStore {
  down = false
  private readonly buckets: LocalBuckets
  private readonly sems = new Map<string, Map<string, number>>()
  constructor(private readonly now: () => number) {
    this.buckets = new LocalBuckets(now)
  }
  async take(b: BucketSpec[], cost: number, until: string[] = []) {
    return this.down ? null : this.buckets.take(b, cost, until)
  }
  async extendUntil(key: string, ms: number) {
    return this.down ? null : this.buckets.extendUntil(key, ms)
  }
  async semaphoreAcquire(key: string, limit: number, holder: string, leaseMs: number) {
    if (this.down) return null
    const s = this.sems.get(key) ?? new Map<string, number>()
    for (const [h, until] of s) if (until <= this.now()) s.delete(h)
    this.sems.set(key, s)
    if (s.size < limit) {
      s.set(holder, this.now() + leaseMs)
      return { acquired: true, waitMs: 0 }
    }
    return { acquired: false, waitMs: Math.max(1, Math.min(...s.values()) - this.now()) }
  }
  async semaphoreRelease(key: string, holder: string) {
    this.sems.get(key)?.delete(holder)
  }
}

type Sys = 'api' | 'hook'
const LIMITS: Record<Sys, SystemLimits> = {
  api: { rates: [{ limit: 10, windowSeconds: 10 }], concurrency: 1, source: 'test' },
  hook: { rates: [], concurrency: 2, source: 'test' },
}

class Throttled extends Error {
  constructor(readonly retryAfter: number) {
    super('throttled')
  }
}

function setup(over: { store?: QuotaStore | null; fetch?: typeof fetch } = {}) {
  let clock = 1_000_000
  const now = () => clock
  const store = over.store === undefined ? new MemoryStore(now) : over.store
  const calls: RequestInit[] = []
  const gateway = new OutboundGateway<Sys>({
    store,
    limits: LIMITS,
    reserves: { partnerReservePercent: async () => 0, realtimeReservePercent: async () => 50 },
    keyPrefix: 't:',
    throttled: (s) => new Throttled(s),
    sendOnly: ['hook'],
    maxReplicas: 2,
    now,
    sleep: async (ms) => {
      clock += ms
    },
    fetch:
      over.fetch ??
      (async (_url, init) => {
        calls.push(init ?? {})
        return new Response(null, { status: 200 })
      }),
  })
  return { gateway, store, calls, advance: (ms: number) => (clock += ms) }
}

const signal = new AbortController().signal

describe('brána odchozích volání', () => {
  it('bulk nechá realtime rezervu a po vyčerpání rozpočtu úlohu odloží', async () => {
    const { gateway } = setup()
    const deadline = 1_000_000 + 100
    for (let i = 0; i < 5; i++) await gateway.fetch({ system: 'api', scope: 's', pool: 'bulk', signal, deadline, url: 'https://api.example.com', timeoutMs: 1000 })
    await expect(gateway.fetch({ system: 'api', scope: 's', pool: 'bulk', signal, deadline, url: 'https://api.example.com', timeoutMs: 1000 })).rejects.toBeInstanceOf(OutboundDeferred)
    // Realtime čerpá zbytek limitu systému.
    await gateway.fetch({ system: 'api', scope: 's', pool: 'realtime', signal, url: 'https://api.example.com', timeoutMs: 1000 })
  })

  it('realtime čeká nejvýš realtimeMaxWaitMs, pak vyhodí chybu aplikace s Retry-After', async () => {
    const { gateway } = setup()
    for (let i = 0; i < 10; i++) await gateway.fetch({ system: 'api', scope: 'r', pool: 'realtime', signal, url: 'https://api.example.com', timeoutMs: 1000 })
    const p = gateway.fetch({ system: 'api', scope: 'r', pool: 'realtime', signal, url: 'https://api.example.com', timeoutMs: 1000 })
    // Jeden token za sekundu, čekání 1 s se vejde do 2 s.
    await expect(p).resolves.toBeInstanceOf(Response)
  })

  it('Retry-After zdroje platí pro všechny pody přes úložiště a realtime mimo čekání vrátí chybu', async () => {
    const store = new MemoryStore(() => 1_000_000)
    const a = setup({ store, fetch: async () => new Response(null, { status: 429, headers: { 'retry-after': '30' } }) })
    await a.gateway.fetch({ system: 'api', scope: 'x', pool: 'realtime', signal, url: 'https://api.example.com', timeoutMs: 1000 })
    const b = setup({ store })
    await expect(b.gateway.fetch({ system: 'api', scope: 'x', pool: 'realtime', signal, url: 'https://api.example.com', timeoutMs: 1000 })).rejects.toMatchObject({ retryAfter: 30 })
  })

  it('bez úložiště bulk čeká (odloží) a realtime pokračuje lokálně', async () => {
    const store = new MemoryStore(() => 0)
    store.down = true
    const { gateway } = setup({ store })
    await expect(gateway.fetch({ system: 'api', scope: 'd', pool: 'bulk', signal, url: 'https://api.example.com', timeoutMs: 1000 })).rejects.toMatchObject({ reason: 'backend' })
    await expect(gateway.fetch({ system: 'api', scope: 'd', pool: 'realtime', signal, url: 'https://api.example.com', timeoutMs: 1000 })).resolves.toBeInstanceOf(Response)
  })

  it('přesměrování nikdy nesleduje a systém jen pro send odmítne fetch', async () => {
    const { gateway, calls } = setup()
    await gateway.fetch({ system: 'api', scope: 'f', pool: 'realtime', signal, url: 'https://api.example.com', init: { redirect: 'follow' }, timeoutMs: 1000 })
    expect(calls[0]!.redirect).toBe('error')
    await expect(gateway.fetch({ system: 'hook', scope: 'f', pool: 'bulk', signal, url: 'https://x.example.com', timeoutMs: 1000 })).rejects.toThrow(/jen přes send/)
  })

  it('send drží semafor souběhu a sdílí Retry-After odpovědi', async () => {
    const { gateway } = setup()
    const r = await gateway.send({ system: 'hook', scope: 'h', pool: 'bulk', signal, timeoutMs: 1000 }, async () => ({ status: 503, retryAfter: '5' }))
    expect(r.status).toBe(503)
    await expect(gateway.send({ system: 'hook', scope: 'h', pool: 'bulk', signal, timeoutMs: 1000, deadline: 1_000_000 + 1000 }, async () => ({ status: 200 }))).rejects.toMatchObject({ reason: 'budget' })
  })

  it('Retry-After čte sekundy i datum', () => {
    expect(retryAfterMs('3', 0)).toBe(3000)
    expect(retryAfterMs(new Date(5000).toUTCString(), 0)).toBe(5000)
    expect(retryAfterMs('nic', 0)).toBeNull()
  })
})

describe('ochrana proti SSRF', () => {
  it('neveřejné adresy včetně IPv4 uvnitř IPv6 a metadat cloudu', () => {
    for (const a of ['10.1.2.3', '127.0.0.1', '169.254.169.254', '::1', 'fd00:ec2::254', '::ffff:127.0.0.1', '::ffff:7f00:1', '100.64.0.1']) expect(isPublicAddress(a)).toBe(false)
    for (const a of ['93.184.215.14', '2606:2800:21f:cb07:6820:80da:af6b:8b2c']) expect(isPublicAddress(a)).toBe(true)
  })

  it('adresa jen https na 443 na doménu z allowlistu bez IP literálu a přihlašovacích údajů', () => {
    expect(checkTargetUrl('https://hooks.example.com/x', ['*.example.com'])).toHaveProperty('url')
    expect(checkTargetUrl('http://hooks.example.com', ['*.example.com'])).toEqual({ error: 'scheme_not_https' })
    expect(checkTargetUrl('https://hooks.example.com:8443', ['*.example.com'])).toEqual({ error: 'port_not_allowed' })
    expect(checkTargetUrl('https://u:p@hooks.example.com', ['*.example.com'])).toEqual({ error: 'credentials_in_url' })
    expect(checkTargetUrl('https://10.0.0.1', ['*'])).toEqual({ error: 'ip_literal' })
    expect(checkTargetUrl('https://svc.cluster.local', ['*.local'])).toEqual({ error: 'domain_not_allowed' })
    expect(domainAllowed('example.com', ['*.example.com'])).toBe(false)
  })

  it('jméno s jedinou neveřejnou adresou se odmítne celé', async () => {
    const resolve = async (h: string) => (h === 'mix.example.com' ? [{ address: '93.184.215.14', family: 4 }, { address: '10.0.0.1', family: 4 }] : [])
    expect(await resolvePublic('mix.example.com', resolve)).toEqual({ error: 'blocked_address' })
    expect(await resolvePublic('none.example.com', resolve)).toEqual({ error: 'dns' })
  })
})
