import { randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { OutboundDeferred, OutboundGateway, retryAfterMs, type OutboundDeps } from '../src/platform/outbound.js'
import { OUTBOUND_LIMITS, OUTBOUND_SYSTEMS } from '../src/platform/outbound-limits.js'
import { ProblemError } from '../src/platform/problem.js'
import { Metrics } from '../src/platform/metrics.js'
import { closeStores, ready, testStore } from './redis-helpers.js'
import { contract, createTestApp, type TestApp } from './helpers.js'
import { startFakeHubSpot, type FakeHubSpot } from './fake-hubspot.js'

// Brána odchozích volání proti Valkey (ADR-163, zadání kvót 3.8 a kapitola 8). Externí systém je lokální server HTTP.
type Reply = { status: number; headers?: Record<string, string>; delayMs?: number }
async function fakeSystem() {
  const replies: Reply[] = []
  let inFlight = 0
  let maxInFlight = 0
  let requests = 0
  const server: Server = createServer((_req, res) => {
    requests++
    inFlight++
    maxInFlight = Math.max(maxInFlight, inFlight)
    const r = replies.shift() ?? { status: 200 }
    setTimeout(() => {
      inFlight--
      res.writeHead(r.status, { 'Content-Type': 'application/json', ...r.headers })
      res.end('{}')
    }, r.delayMs ?? 0)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`
  return {
    url,
    replies,
    get maxInFlight() {
      return maxInFlight
    },
    get requests() {
      return requests
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

const policies = (values: Record<string, unknown> = {}) => ({ get: async <T,>(key: string) => (key in values ? values[key] : contract.policyDefault(key)) as T })
const signal = () => new AbortController().signal

describe('brána odchozích volání (ADR-163)', () => {
  let sys: Awaited<ReturnType<typeof fakeSystem>>
  const gateways: OutboundGateway[] = []
  // Redis kvót připojený dřív, než test začne. Nepřipojený Redis znamená výpadek a bulk by se odložil.
  const connected = async () => {
    const s = testStore()
    await ready(s, `crm:q:test:{ready:${randomUUID()}}`)
    return s
  }
  const gateway = (deps: Partial<OutboundDeps> & Pick<OutboundDeps, 'store'>) => {
    const g = new OutboundGateway({ policies: policies(), maxReplicas: 2, ...deps })
    gateways.push(g)
    return g
  }

  beforeAll(async () => {
    sys = await fakeSystem()
  })
  // Odpovědi externího systému patří jen testu, který je připravil. Nespotřebovaná odpověď by posunula pořadí v dalším testu.
  beforeEach(() => {
    sys.replies.length = 0
  })
  afterAll(async () => {
    for (const g of gateways) await g.close()
    await closeStores()
    await sys.close()
  })

  it('katalog limitů má každý systém se zdrojem, Graph 10 000 za 10 minut a 4 souběžná, DocuSign 3 000 za hodinu a 500 za 30 s', () => {
    for (const s of OUTBOUND_SYSTEMS) expect(OUTBOUND_LIMITS[s].source.length).toBeGreaterThan(0)
    expect(OUTBOUND_LIMITS.graph).toMatchObject({ rates: [{ limit: 10_000, windowSeconds: 600 }], concurrency: 4 })
    expect(OUTBOUND_LIMITS.docusign.rates).toEqual([{ limit: 3000, windowSeconds: 3600 }, { limit: 500, windowSeconds: 30 }])
    expect(retryAfterMs('3', 0)).toBe(3000)
    expect(retryAfterMs(new Date(10_000).toUTCString(), 0)).toBe(10_000)
    expect(retryAfterMs('zítra', 0)).toBeNull()
  })

  it('sdílené Retry-After: 429 v jedné instanci zastaví druhou, realtime nad 2 s vrátí 503 upstream-throttled, bulk mimo rozpočet se odloží', async () => {
    const a = gateway({ store: await connected() })
    const b = gateway({ store: await connected() })
    const scope = randomUUID()
    const call = { system: 'erp' as const, scope, url: sys.url, timeoutMs: 2000 }
    sys.replies.push({ status: 429, headers: { 'Retry-After': '5' } })
    expect((await a.fetch({ ...call, pool: 'bulk', signal: signal() })).status).toBe(429)
    const started = Date.now()
    const err = await b.fetch({ ...call, pool: 'realtime', signal: signal() }).catch((e) => e)
    expect(Date.now() - started).toBeLessThan(500)
    expect(err).toBeInstanceOf(ProblemError)
    expect([err.status, err.slug]).toEqual([503, 'upstream-throttled'])
    expect(Number(err.headers['Retry-After'])).toBeGreaterThanOrEqual(4)
    const deferred = await b.fetch({ ...call, pool: 'bulk', signal: signal(), deadline: Date.now() + 1000 }).catch((e) => e)
    expect(deferred).toBeInstanceOf(OutboundDeferred)
    expect(deferred.reason).toBe('budget')
  })

  it('bulk vyčerpá jen svůj podíl, realtime projde bez čekání delšího než 2 s', async () => {
    const limits = { erp: { rates: [{ limit: 10, windowSeconds: 3600 }], concurrency: null, source: 'test' } }
    const g = gateway({ store: await connected(), limits, policies: policies({ outbound_partner_reserve_percent: 0, outbound_realtime_reserve_percent: 20 }) })
    const call = { system: 'erp' as const, scope: randomUUID(), url: sys.url, timeoutMs: 2000 }
    let bulk = 0
    for (let i = 0; i < 12; i++) {
      const r = await g.fetch({ ...call, pool: 'bulk', signal: signal(), deadline: Date.now() + 100 }).catch((e) => e)
      if (r instanceof OutboundDeferred) {
        expect(r.reason).toBe('budget')
        break
      }
      bulk++
    }
    expect(bulk).toBe(8)
    const started = Date.now()
    expect((await g.fetch({ ...call, pool: 'realtime', signal: signal() })).status).toBe(200)
    expect((await g.fetch({ ...call, pool: 'realtime', signal: signal() })).status).toBe(200)
    expect(Date.now() - started).toBeLessThan(2000)
    const over = await g.fetch({ ...call, pool: 'realtime', signal: signal() }).catch((e) => e)
    expect(over).toBeInstanceOf(ProblemError)
  })

  it('rezerva pro jiné integrace z hlášené kapacity posune čekání bulk na konec okna, realtime nečeká', async () => {
    const g = gateway({ store: await connected(), policies: policies({ outbound_partner_reserve_percent: 10 }) })
    const call = { system: 'hubspot' as const, scope: randomUUID(), url: sys.url, timeoutMs: 2000 }
    sys.replies.push({ status: 200, headers: { 'X-HubSpot-RateLimit-Max': '190', 'X-HubSpot-RateLimit-Remaining': '15', 'X-HubSpot-RateLimit-Interval-Milliseconds': '10000' } })
    await g.fetch({ ...call, pool: 'bulk', signal: signal() })
    expect(await g.fetch({ ...call, pool: 'bulk', signal: signal(), deadline: Date.now() + 1000 }).catch((e) => e)).toBeInstanceOf(OutboundDeferred)
    expect((await g.fetch({ ...call, pool: 'realtime', signal: signal() })).status).toBe(200)
  })

  it('semafor souběhu drží nejvýš 4 volání Graph na schránku i ze dvou instancí', async () => {
    const a = gateway({ store: await connected() })
    const b = gateway({ store: await connected() })
    const scope = randomUUID()
    for (let i = 0; i < 6; i++) sys.replies.push({ status: 200, delayMs: 300 })
    const before = sys.maxInFlight
    const calls = Array.from({ length: 6 }, (_, i) => (i % 2 ? a : b).fetch({ system: 'graph', scope, url: sys.url, timeoutMs: 2000, pool: 'realtime', signal: signal() }))
    const results = await Promise.all(calls)
    expect(results.every((r) => r.status === 200)).toBe(true)
    expect(Math.max(before, sys.maxInFlight)).toBe(4)
  })

  it('výpadek Redisu: bulk čeká (odloží se), realtime jede lokálně s dílem limitu podle maxReplicas', async () => {
    const limits = { erp: { rates: [{ limit: 10, windowSeconds: 3600 }], concurrency: null, source: 'test' } }
    const store = testStore({ url: 'redis://127.0.0.1:1' })
    const g = gateway({ store, limits, maxReplicas: 2, policies: policies({ outbound_partner_reserve_percent: 0 }) })
    const call = { system: 'erp' as const, scope: randomUUID(), url: sys.url, timeoutMs: 2000 }
    const deferred = await g.fetch({ ...call, pool: 'bulk', signal: signal() }).catch((e) => e)
    expect(deferred).toBeInstanceOf(OutboundDeferred)
    expect(deferred.reason).toBe('backend')
    let realtime = 0
    for (let i = 0; i < 8; i++) if ((await g.fetch({ ...call, pool: 'realtime', signal: signal() }).catch((e) => e)) instanceof Response) realtime++
    expect(realtime).toBe(5)
  })

  it('metriky a denní spotřeba po dávkách', async () => {
    const metrics = new Metrics()
    const added: { key: string; subject: string; count: number }[] = []
    // Hodiny brány běží jen čekáním. Druhé volání tak čeká na sdílené Retry-After vždy, i když mezi voláními
    // na pomalém stroji uplyne víc než sekunda skutečného času.
    let clock = Date.now()
    const slept: number[] = []
    const sleep = async (ms: number) => {
      slept.push(ms)
      clock += ms
    }
    const g = gateway({ store: null, metrics, usage: { add: async (e) => void added.push(...e) }, now: () => clock, sleep })
    const scope = randomUUID()
    sys.replies.push({ status: 429, headers: { 'Retry-After': '1' } })
    expect((await g.fetch({ system: 'docusign', scope, url: sys.url, timeoutMs: 2000, pool: 'bulk', signal: signal() })).status).toBe(429)
    expect((await g.fetch({ system: 'docusign', scope, url: sys.url, timeoutMs: 2000, pool: 'bulk', signal: signal() })).status).toBe(200)
    expect(slept).toEqual([1000])
    await g.flush()
    expect(added).toEqual([{ key: 'out:docusign', subject: scope, count: 2 }])
    const text = metrics.render()
    expect(text).toContain('crm_outbound_requests_total{system="docusign",pool="bulk",status_class="4xx"} 1')
    expect(text).toContain('crm_outbound_requests_total{system="docusign",pool="bulk",status_class="2xx"} 1')
    expect(text).toContain('crm_outbound_throttled_total{system="docusign",source="remote"} 1')
    expect(text).toContain('crm_outbound_throttled_total{system="docusign",source="local"} 1')
    expect(text).toMatch(/crm_outbound_wait_seconds_count\{system="docusign",pool="bulk"\} 2/)
  })
})

const DATABASE_URL = process.env.TEST_DATABASE_URL

describe.skipIf(!DATABASE_URL)('503 upstream-throttled v operaci API (ADR-163)', () => {
  let t: TestApp
  let hs: FakeHubSpot
  let admin: string

  beforeAll(async () => {
    hs = await startFakeHubSpot({ dealPipelines: [], leadStatuses: [], owners: [] })
    t = await createTestApp(DATABASE_URL!, { importConfig: { enabled: ['hubspot'], sources: { hubspot: { token: hs.token, baseUrl: hs.url } }, timeBudgetSeconds: 5, requestTimeoutMs: 2000 } })
    admin = `Bearer ${await t.token(randomUUID(), ['admin'], { azp: 'crm-web' })}`
  })
  afterAll(async () => {
    await t?.close()
    await hs?.close()
  })

  it('katalog zdroje v poolu realtime: krátkodobý limit HubSpotu delší než 2 s vrátí 503 s Retry-After, ne chybu zdroje', async () => {
    hs.scripted.push({ pathIncludes: '/account-info', status: 429, body: { status: 'error', errorType: 'RATE_LIMIT', policyName: 'TEN_SECONDLY_ROLLING' }, headers: { 'X-HubSpot-RateLimit-Interval-Milliseconds': '10000' } })
    const res = await t.app.inject({ method: 'GET', url: '/v1/import/sources/hubspot/catalog', headers: { authorization: admin } })
    expect(res.statusCode).toBe(503)
    expect(res.json().type).toBe('https://crm.example.cz/problems/upstream-throttled')
    expect(res.json().title).toBe('Externí systém je přetížený')
    expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(9)
  })
})
