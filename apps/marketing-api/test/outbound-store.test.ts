import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DeliveryError } from '@crm/outbound-gateway'
import { createGateway, outboundHttp, ValkeyQuotaStore } from '../src/platform/outbound.js'
import { outboundLimits, SendRates } from '../src/modules/delivery/rates.js'

// Implementace portu QuotaStore nad Valkey Marketingu a allowlist klienta brány (ADR-255, ADR-273).
describe('úložiště kvót brány nad Valkey', () => {
  let store: ValkeyQuotaStore
  const p = `mk:q:test:${randomUUID()}:`
  beforeAll(async () => {
    const url = process.env.TEST_REDIS_URL
    if (!url) throw new Error('Test úložiště kvót potřebuje TEST_REDIS_URL na Valkey')
    store = new ValkeyQuotaStore({ url })
    expect(await store.ready()).toBe(true)
  })
  afterAll(() => store.close())

  it('odebere cenu ze všech bucketů nebo z žádného a respektuje sdílené čekání', async () => {
    const a = { key: `${p}a`, capacity: 2, perSecond: 1 }
    const b = { key: `${p}b`, capacity: 1, perSecond: 1 }
    expect(await store.take([a, b], 1)).toMatchObject({ allowed: true, remaining: 1 })
    const denied = await store.take([a, b], 1)
    expect(denied).toMatchObject({ allowed: false })
    expect(denied!.waitMs).toBeGreaterThan(0)
    // Zamítnutí z bucketu b nesmí utratit token v bucketu a.
    expect(await store.take([a], 1)).toMatchObject({ allowed: true, remaining: 0 })
    expect(await store.extendUntil(`${p}until`, 5000)).toBe(5000)
    expect(await store.extendUntil(`${p}until`, 10)).toBeGreaterThan(4000)
    const c = { key: `${p}c`, capacity: 5, perSecond: 5 }
    expect(await store.take([c], 1, [`${p}until`])).toMatchObject({ allowed: false })
    await expect(store.take([c], 9)).rejects.toThrow(/kapacita/)
  })

  it('semafor souběhu s lease a uvolněním', async () => {
    expect(await store.semaphoreAcquire(`${p}sem`, 1, 'h1', 60_000)).toEqual({ acquired: true, waitMs: 0 })
    expect((await store.semaphoreAcquire(`${p}sem`, 1, 'h2', 60_000))!.acquired).toBe(false)
    await store.semaphoreRelease(`${p}sem`, 'h1')
    expect((await store.semaphoreAcquire(`${p}sem`, 1, 'h2', 60_000))!.acquired).toBe(true)
  })

  it('nedostupné Valkey vrací null a brána pak hromadné volání odloží', async () => {
    const down = new ValkeyQuotaStore({ url: 'redis://127.0.0.1:1', failureThreshold: 1 })
    expect(await down.ready(300)).toBe(false)
    expect(await down.take([{ key: `${p}x`, capacity: 1, perSecond: 1 }], 1)).toBeNull()
    const rates = new SendRates()
    const gateway = createGateway({ store: down, limits: outboundLimits(rates), reserves: { partnerReservePercent: async () => 0, realtimeReservePercent: async () => 20 }, maxReplicas: 2 })
    await expect(gateway.send({ system: 'ses', scope: 't', pool: 'bulk', signal: new AbortController().signal, timeoutMs: 1000 }, async () => ({ status: 200 }))).rejects.toMatchObject({ reason: 'backend' })
    await expect(gateway.send({ system: 'ses', scope: 't', pool: 'realtime', signal: new AbortController().signal, timeoutMs: 1000 }, async () => ({ status: 200 }))).resolves.toEqual({ status: 200 })
    await down.close()
  })

  it('klient brány zavolá jen adresu z allowlistu systému, ne IP ani jiný host', async () => {
    const rates = new SendRates()
    const gateway = createGateway({ store, limits: outboundLimits(rates), reserves: { partnerReservePercent: async () => 0, realtimeReservePercent: async () => 20 }, maxReplicas: 1, keyPrefix: p })
    const http = outboundHttp({ gateway, allowlist: { ses: ['email.eu-central-1.amazonaws.com'], ses_admin: [], sns: ['sns.eu-central-1.amazonaws.com'] }, resolve: async () => [{ address: '10.0.0.1', family: 4 }] })
    const call = (url: string, system: 'ses' | 'sns' = 'ses') => http({ system, scope: 't', pool: 'realtime', method: 'GET', url, headers: {}, timeoutMs: 1000 })
    for (const [url, code] of [
      ['https://evil.example.com/v2', 'domain_not_allowed'],
      ['https://sns.eu-central-1.amazonaws.com/x', 'domain_not_allowed'],
      ['https://52.94.0.10/v2', 'ip_literal'],
      ['http://email.eu-central-1.amazonaws.com/v2', 'scheme_not_https'],
      ['https://email.eu-central-1.amazonaws.com:8443/v2', 'port_not_allowed'],
      ['https://email.eu-central-1.amazonaws.com/v2', 'blocked_address'],
    ] as const) {
      const e = await call(url).catch((x: unknown) => x)
      expect(e).toBeInstanceOf(DeliveryError)
      expect((e as DeliveryError).code).toBe(code)
    }
  })
})
