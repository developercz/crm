import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { httpCrmClient } from '../src/modules/crm_connector/client.js'
import { crmRateLimit, outboundLimits, SendRates } from '../src/modules/delivery/rates.js'
import { createGateway, gatewayFetch } from '../src/platform/outbound.js'
import { policyReader } from '../src/platform/policies.js'
import { RetryableError } from '../src/platform/problem.js'
import { enqueue, QueueWorker } from '../src/platform/queue.js'
import { contract, createTestEnv, TENANT, type TestEnv } from './helpers.js'

// Volání CRM přes bránu odchozích volání se sdíleným Retry-After a RateLimit a 429 jako odklad bez započítání
// pokusu (ADR-324).
const CONN = { tenantId: TENANT, baseUrl: 'https://crm.test', tokenUrl: 'https://auth.test/token', clientId: 'marketing', clientSecret: 's', webhookSecrets: [], timeoutMs: 5000 }
const lead = { firstName: 'Eva', lastName: 'Nová', email: 'eva@example.cz', locale: 'cs-CZ', custom: {} }

// Falešné CRM jako fetch: token vždy, zakládání leadu podle odpovědí ve frontě, počítá volání.
function fakeFetch(responses: (() => Response)[]) {
  const calls: string[] = []
  const f = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url.endsWith('/token')) return new Response(JSON.stringify({ access_token: 't', expires_in: 300 }), { status: 200 })
    calls.push(url)
    const next = responses.shift()
    if (!next) return new Response(JSON.stringify({ lead: { id: 'l1' } }), { status: 201 })
    return next()
  }) as typeof fetch
  return { f, calls }
}

describe('hlavičky kvóty CRM', () => {
  it('čte RateLimit-Policy a RateLimit podle CRM a při vyčerpané kvótě vrátí čekání na jeden token', () => {
    const h = (a: number) => new Headers({ 'RateLimit-Policy': '"integration";q=120;w=12', RateLimit: `"integration";a=${a};w=3` })
    expect(crmRateLimit(h(5))).toEqual({ remaining: 5, max: 120, windowMs: 0 })
    expect(crmRateLimit(h(0))).toEqual({ remaining: 0, max: 120, windowMs: 100 })
    expect(crmRateLimit(new Headers())).toBeNull()
    expect(crmRateLimit(new Headers({ RateLimit: '"integration";a=0;w=3' }))).toBeNull()
  })
})

describe('klient CRM přes bránu odchozích volání', () => {
  it('429 je odklad podle Retry-After, další volání po 429 CRM nedostane a odloží se o sdílené čekání', async () => {
    let clock = 1_000_000
    const gateway = createGateway({ store: null, limits: outboundLimits(new SendRates()), reserves: { partnerReservePercent: async () => 0, realtimeReservePercent: async () => 0 }, maxReplicas: 1 })
    const { f, calls } = fakeFetch([() => new Response('{}', { status: 429, headers: { 'Retry-After': '7' } })])
    const observed: string[] = []
    const client = httpCrmClient(CONN, gatewayFetch(gateway, TENANT), (method, status) => observed.push(`${method} ${status}`))
    // Brána volá globální fetch, v testu ho nahradí falešné CRM.
    const original = globalThis.fetch
    globalThis.fetch = f
    try {
      const first = await client.createLead(lead, 'k1').catch((e: unknown) => e)
      expect(first).toBeInstanceOf(RetryableError)
      expect(first).toMatchObject({ code: 'crm_429', retryAfterSeconds: 7, deferred: true })
      const second = await client.createLead(lead, 'k2').catch((e: unknown) => e)
      expect(second).toMatchObject({ code: 'crm_deferred_budget', deferred: true })
      expect((second as RetryableError).retryAfterSeconds).toBeGreaterThanOrEqual(6)
      expect(calls.length).toBe(1)
      expect(observed).toEqual(['POST 429'])
    } finally {
      globalThis.fetch = original
      clock += 1
    }
  })

  it('bez brány je 503 dál započítaný pokus a 429 odklad', async () => {
    const { f } = fakeFetch([() => new Response('{}', { status: 503, headers: { 'Retry-After': '2' } }), () => new Response('{}', { status: 429 })])
    const client = httpCrmClient(CONN, f)
    expect(await client.createLead(lead, 'k1').catch((e: unknown) => e)).toMatchObject({ code: 'crm_503', retryAfterSeconds: 2, deferred: false })
    expect(await client.createLead(lead, 'k2').catch((e: unknown) => e)).toMatchObject({ code: 'crm_429', retryAfterSeconds: null, deferred: true })
  })
})

describe('odklad ve frontě', () => {
  let env: TestEnv
  beforeAll(async () => {
    env = await createTestEnv()
  })
  afterAll(() => env.dispose())

  it('odložená položka zůstane čekající bez započítaného pokusu a vrátí se po čekání, neúspěch se počítá', async () => {
    const id = await env.tx((tx) => enqueue(tx, 'test.crm', {}))
    let mode: 'defer' | 'fail' = 'defer'
    const worker = new QueueWorker(
      env.db,
      policyReader(contract),
      new Map([
        [
          'test.crm',
          async () => {
            throw mode === 'defer' ? new RetryableError('crm_429', 30, true) : new RetryableError('crm_503', 30)
          },
        ],
      ]),
      new Map(),
      env.metrics,
    )
    for (let i = 0; i < 3; i++) {
      await worker.runOnce()
      await env.admin.query(`UPDATE platform.outbox SET available_at = now() WHERE id = $1`, [id])
    }
    const deferred = (await env.admin.query(`SELECT status, attempts, last_error_code FROM platform.outbox WHERE id = $1`, [id])).rows[0]
    expect(deferred).toEqual({ status: 'pending', attempts: 0, last_error_code: 'crm_429' })
    mode = 'fail'
    await worker.runOnce()
    const failed = (await env.admin.query(`SELECT status, attempts, available_at > now() + interval '10 seconds' AS later FROM platform.outbox WHERE id = $1`, [id])).rows[0]
    expect(failed).toEqual({ status: 'pending', attempts: 1, later: true })
    const metrics = await env.metrics.render()
    expect(metrics).toContain('marketing_queue_processed_total{outcome="deferred",queue="outbox",type="test.crm"} 3')
    expect(metrics).toContain('marketing_queue_processed_total{outcome="retry",queue="outbox",type="test.crm"} 1')
  })
})
