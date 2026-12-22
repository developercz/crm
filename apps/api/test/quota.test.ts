import { randomUUID } from 'node:crypto'
import { afterAll, describe, expect, it } from 'vitest'
import { InboundQuota, LocalBuckets, inboundKey, type QuotaBackendErrorKind } from '../src/platform/quota.js'
import { contractPolicies } from '../src/platform/policies.js'
import { closeStores, ready, redisProxy, testStore } from './redis-helpers.js'
import { contract } from './helpers.js'

const key = (name: string) => `crm:q:test:{${name}:${randomUUID()}}`
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function quotaMetrics() {
  const m = { up: [] as boolean[], errors: [] as QuotaBackendErrorKind[], decisions: [] as string[] }
  return {
    m,
    quotaBackendUp: (up: boolean) => void m.up.push(up),
    quotaBackendError: (kind: QuotaBackendErrorKind) => void m.errors.push(kind),
    quotaDecision: (pool: string, result: string) => void m.decisions.push(`${pool}:${result}`),
    quotaCheckDuration: () => {},
  }
}

// Skript token bucketu proti skutečnému Valkey (zadání kvót kapitola 8). Čas bere skript ze serveru, test ho nepodvrhuje.
describe('token bucket v Redisu (ADR-163)', () => {
  afterAll(closeStores)

  it('200 souběžných požadavků z několika klientů při kapacitě 50 povolí právě 50', async () => {
    const stores = [testStore(), testStore(), testStore(), testStore()]
    const k = key('souběh')
    for (const s of stores) await ready(s, key('ready'))
    const bucket = { key: k, capacity: 50, perSecond: 0.001 }
    const results = await Promise.all(Array.from({ length: 200 }, (_, i) => stores[i % stores.length]!.take([bucket], 1)))
    expect(results.every((r) => r !== null)).toBe(true)
    expect(results.filter((r) => r!.allowed).length).toBe(50)
    expect(results.filter((r) => !r!.allowed).every((r) => r!.waitMs > 0)).toBe(true)
  })

  it('doplňuje podle času serveru a čekání odpovídá chybějícím tokenům', async () => {
    const s = testStore()
    await ready(s, key('ready'))
    const bucket = { key: key('doplnění'), capacity: 10, perSecond: 20 }
    for (let i = 0; i < 10; i++) expect((await s.take([bucket], 1))!.allowed).toBe(true)
    const started = performance.now()
    const denied = (await s.take([bucket], 1))!
    expect(denied.allowed).toBe(false)
    expect(denied.waitMs).toBeGreaterThan(0)
    expect(denied.waitMs).toBeLessThanOrEqual(50)
    await sleep(300)
    let allowed = 0
    while ((await s.take([bucket], 1))!.allowed) allowed++
    // Doplnění 20 tokenů za sekundu: za 300 ms aspoň 5 tokenů a nejvýš tolik, kolik odpovídá změřené době testu,
    // takže výsledek nezávisí na rychlosti stroje.
    const elapsed = performance.now() - started
    expect(allowed).toBeGreaterThanOrEqual(5)
    expect(allowed).toBeLessThanOrEqual(Math.ceil((elapsed * 20) / 1000) + 1)
  })

  it('snížení kapacity politikou ořízne uložené tokeny, zvýšení platí od dalšího požadavku bez zpětného doplnění', async () => {
    const s = testStore()
    await ready(s, key('ready'))
    const k = key('změna')
    expect((await s.take([{ key: k, capacity: 10, perSecond: 0.001 }], 1))!.remaining).toBe(9)
    expect((await s.take([{ key: k, capacity: 3, perSecond: 0.001 }], 1))!.remaining).toBe(2)
    expect((await s.take([{ key: k, capacity: 20, perSecond: 0.001 }], 1))!.remaining).toBe(1)
  })

  it('váha operace odečte víc tokenů a cena nad kapacitou je chyba programu', async () => {
    const s = testStore()
    await ready(s, key('ready'))
    const bucket = { key: key('váha'), capacity: 12, perSecond: 0.001 }
    expect((await s.take([bucket], 5))!.remaining).toBe(7)
    expect((await s.take([bucket], 5))!.remaining).toBe(2)
    expect((await s.take([bucket], 5))!.allowed).toBe(false)
    await expect(s.take([bucket], 13)).rejects.toThrow(/kapacita/)
  })

  it('odebrání ze dvou bucketů je atomické: když jeden nestačí, neubere se ani z druhého', async () => {
    const s = testStore()
    await ready(s, key('ready'))
    const all = { key: key('systém'), capacity: 10, perSecond: 0.001 }
    const part = { key: key('bulk'), capacity: 2, perSecond: 0.001 }
    expect((await s.take([all, part], 1))!.allowed).toBe(true)
    expect((await s.take([all, part], 1))!.allowed).toBe(true)
    expect((await s.take([all, part], 1))!.allowed).toBe(false)
    // Bucket systému přišel jen o dva tokeny, odmítnutý požadavek z něj nic neubral.
    expect((await s.take([all], 1))!.remaining).toBe(7)
  })

  it('semafor: pátý souběžný držitel čeká, uvolnění i pád držitele po lease uvolní místo', async () => {
    const s = testStore()
    await ready(s, key('ready'))
    const k = key('semafor')
    // Dlouhý lease, aby místo během testu nevypršelo ani na pomalém stroji.
    for (const h of ['a', 'b', 'c', 'd']) expect((await s.semaphoreAcquire(k, 4, h, 60_000))!.acquired).toBe(true)
    const fifth = (await s.semaphoreAcquire(k, 4, 'e', 60_000))!
    expect(fifth.acquired).toBe(false)
    expect(fifth.waitMs).toBeGreaterThan(0)
    expect(fifth.waitMs).toBeLessThanOrEqual(60_000)
    await s.semaphoreRelease(k, 'a')
    expect((await s.semaphoreAcquire(k, 4, 'e', 60_000))!.acquired).toBe(true)
    expect((await s.semaphoreAcquire(k, 4, 'f', 60_000))!.acquired).toBe(false)
    // Držitel s krátkým lease „spadl“ bez uvolnění. Dokud lease platí, místo je obsazené, po vypršení je volné.
    const crashed = key('pád')
    const leased = performance.now()
    expect((await s.semaphoreAcquire(crashed, 1, 'x', 300))!.acquired).toBe(true)
    const blocked = (await s.semaphoreAcquire(crashed, 1, 'y', 300))!
    if (performance.now() - leased < 300) expect(blocked.acquired).toBe(false)
    await sleep(350)
    expect((await s.semaphoreAcquire(crashed, 1, 'y', 300))!.acquired).toBe(true)
  })

  it('sdílené Retry-After: čekání zapsané jednou instancí zastaví odebrání v druhé, kratší čekání ho nezkrátí', async () => {
    const a = testStore()
    const b = testStore()
    await ready(a, key('ready'))
    await ready(b, key('ready'))
    const until = key('until')
    const bucket = { key: key('bucket'), capacity: 100, perSecond: 100 }
    // Čekání 60 s, takže porovnání nezávisí na době mezi příkazy.
    expect(await a.extendUntil(until, 60_000)).toBe(60_000)
    const blocked = (await b.take([bucket], 1, [until]))!
    expect(blocked.allowed).toBe(false)
    expect(blocked.waitMs).toBeGreaterThan(50_000)
    expect(await b.extendUntil(until, 100)).toBeGreaterThan(50_000)
    expect((await a.take([bucket], 1, [until]))!.waitMs).toBeGreaterThan(50_000)
    // Odmítnutí kvůli čekání token neutratilo.
    expect((await a.take([bucket], 1))!.remaining).toBe(99)
  })
})

describe('výpadek Redisu (ADR-163, zadání 3.5)', () => {
  afterAll(closeStores)

  it('nedostupný Redis vrátí rozhodnutí do 50 ms, po pěti chybách se otevře jistič a kvóta jede lokálně', async () => {
    const metrics = quotaMetrics()
    const s = testStore({ url: 'redis://127.0.0.1:1', metrics })
    const bucket = { key: key('výpadek'), capacity: 5, perSecond: 0.001 }
    for (let i = 0; i < 5; i++) {
      const started = Date.now()
      expect(await s.take([bucket], 1)).toBeNull()
      expect(Date.now() - started).toBeLessThan(50)
    }
    expect(s.available).toBe(false)
    expect(metrics.m.up).toEqual([true, false])
    expect(metrics.m.errors.length).toBe(5)
    // Otevřený jistič Redis přeskočí bez dalšího pokusu.
    expect(await s.take([bucket], 1)).toBeNull()
    expect(metrics.m.errors.length).toBe(5)

    const quota = new InboundQuota({ store: s, policies: contractPolicies(contract), realtimeClients: ['crm-web'], metrics })
    const user = { id: randomUUID(), clientId: 'crm-web' }
    expect(await quota.check(user, 1)).toEqual({ allowed: true })
    expect(metrics.m.decisions).toEqual(['realtime:local'])
  })

  it('po obnovení Redisu zkušební požadavek jistič zavře a rozhodnutí jdou zase přes Redis', async () => {
    const proxy = await redisProxy()
    try {
      const metrics = quotaMetrics()
      const s = testStore({ url: proxy.url, metrics, openMs: 200 })
      await ready(s, key('ready'))
      await proxy.down()
      const bucket = { key: key('obnova'), capacity: 5, perSecond: 0.001 }
      for (let i = 0; i < 5; i++) await s.take([bucket], 1)
      expect(s.available).toBe(false)
      await proxy.up()
      let result = null
      for (let i = 0; i < 100 && !result; i++) {
        await sleep(50)
        result = await s.take([bucket], 1)
      }
      expect(result?.allowed).toBe(true)
      expect(s.available).toBe(true)
      expect(metrics.m.up).toEqual([true, false, true])
    } finally {
      await proxy.close()
    }
  })
})

describe('příchozí kvóta na uživatele a pool (ADR-163)', () => {
  afterAll(closeStores)

  it('klient webu čerpá z poolu realtime, jiný klient a token bez azp z poolu bulk, každý pool má vlastní bucket', async () => {
    const s = testStore()
    await ready(s, key('ready'))
    const policies = { ...contractPolicies(contract), get: async <T,>(k: string) => ({ api_quota_bulk_burst: 5, api_quota_bulk_per_minute: 10, api_quota_realtime_burst: 10, api_quota_realtime_per_minute: 60 })[k] as T }
    const metrics = quotaMetrics()
    const quota = new InboundQuota({ store: s, policies, realtimeClients: ['crm-web'], metrics })
    const id = randomUUID()
    expect(quota.poolOf('crm-web')).toBe('realtime')
    expect(quota.poolOf('crm-seed')).toBe('bulk')
    expect(quota.poolOf(null)).toBe('bulk')
    for (let i = 0; i < 5; i++) expect(await quota.check({ id, clientId: null }, 1)).toEqual({ allowed: true })
    const limited = await quota.check({ id, clientId: 'skript' }, 1)
    expect(limited.allowed).toBe(false)
    // Doplnění 10 za minutu, tedy jeden token za 6 s.
    expect(limited.allowed === false && limited.retryAfterSeconds).toBe(6)
    // Vyčerpaný bulk nebrzdí práci téhož uživatele ve webu.
    expect(await quota.check({ id, clientId: 'crm-web' }, 1)).toEqual({ allowed: true })
    expect(metrics.m.decisions.slice(-2)).toEqual(['bulk:limited', 'realtime:allowed'])
    expect(inboundKey('bulk', id)).toBe(`crm:q:in:{bulk:${id}}`)
  })
})

describe('lokální bucket (ADR-163)', () => {
  it('má stejné chování jako skript: kapacita, doplnění, ořezání a sdílené čekání', () => {
    let now = 1_000_000
    const local = new LocalBuckets(() => now)
    const bucket = { key: 'k', capacity: 3, perSecond: 1 }
    expect([1, 2, 3].map(() => local.take([bucket], 1).allowed)).toEqual([true, true, true])
    expect(local.take([bucket], 1)).toEqual({ allowed: false, remaining: 0, waitMs: 1000 })
    now += 2000
    expect(local.take([bucket], 1)).toEqual({ allowed: true, remaining: 1, waitMs: 0 })
    expect(local.take([{ ...bucket, capacity: 1 }], 1).remaining).toBe(0)
    expect(local.extendUntil('u', 500)).toBe(500)
    expect(local.extendUntil('u', 100)).toBe(500)
    expect(local.take([{ key: 'jiný', capacity: 5, perSecond: 1 }], 1, ['u']).waitMs).toBe(500)
  })
})
