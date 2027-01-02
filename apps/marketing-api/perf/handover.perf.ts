import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { httpCrmClient } from '../src/modules/crm_connector/client.js'
import { outboundLimits, SendRates } from '../src/modules/delivery/rates.js'
import { createGateway, gatewayFetch, ValkeyQuotaStore } from '../src/platform/outbound.js'
import { QueueWorker } from '../src/platform/queue.js'
import { policyReader } from '../src/platform/policies.js'
import { contract, createTestEnv, TENANT, type TestEnv } from '../test/helpers.js'
import { FakeCrmServer } from './fake-crm-server.js'
import { percentiles, report } from './report.js'

// Zátěžový test předání do CRM (ADR-325, plan-marketing.md M11 a M13). Skutečný klient CRM přes HTTP, skutečný outbox
// a worker proti falešnému CRM s kvótou integračního klienta, 429 a Retry-After (fake-crm-server.ts). Proměnné:
// PERF_HANDOVERS (výchozí 3000), PERF_CRM_PER_MINUTE doplňování bucketu (výchozí 600 jako integration_quota_per_minute),
// PERF_CRM_BURST kapacita (výchozí 120 jako integration_quota_burst), PERF_CRM_LATENCY_MS (výchozí 20), PERF_WORKERS
// souběžné workery jako pody (výchozí 2), PERF_HANDOVER_TIMEOUT_S strop běhu (výchozí 1200). PERF_CRM_GATEWAY=0 volá CRM
// přímo bez brány odchozích volání jako před ADR-324, jen pro srovnání.
const VIA_GATEWAY = process.env.PERF_CRM_GATEWAY !== '0'
const H = Number(process.env.PERF_HANDOVERS ?? 3000)
const PER_MINUTE = Number(process.env.PERF_CRM_PER_MINUTE ?? 600)
const BURST = Number(process.env.PERF_CRM_BURST ?? 120)
const LATENCY = Number(process.env.PERF_CRM_LATENCY_MS ?? 20)
const WORKERS = Number(process.env.PERF_WORKERS ?? 2)
const TIMEOUT = Number(process.env.PERF_HANDOVER_TIMEOUT_S ?? 1200) * 1000
const CLIENT = 'c5000000-0000-4000-8000-000000000001'

describe(`zátěž předání do CRM: ${H} leadů`, () => {
  let env: TestEnv
  let api: FastifyInstance
  const crm = new FakeCrmServer({ perMinute: PER_MINUTE, burst: BURST, latencyMs: LATENCY, clientId: CLIENT })
  const requests: Record<string, number> = {}
  let store: ValkeyQuotaStore

  beforeAll(async () => {
    if (!process.env.TEST_REDIS_URL) throw new Error('Zátěžový test potřebuje TEST_REDIS_URL na Valkey')
    const url = await crm.start()
    store = new ValkeyQuotaStore({ url: process.env.TEST_REDIS_URL })
    expect(await store.ready()).toBe(true)
    const rates = new SendRates()
    // Brána jako v provozu (main.ts): úložiště kvót ve Valkey sdílené pody workeru.
    let metricsSink: TestEnv['metrics'] | null = null
    const gateway = createGateway({
      store,
      limits: outboundLimits(rates),
      reserves: { partnerReservePercent: async () => 0, realtimeReservePercent: async () => 0 },
      metrics: { outboundRequest: (...a) => metricsSink?.outbound().outboundRequest(...a), outboundThrottled: (...a) => metricsSink?.outbound().outboundThrottled(...a), outboundWait: (...a) => metricsSink?.outbound().outboundWait(...a) },
      maxReplicas: WORKERS,
      keyPrefix: `mk:q:perf:${Date.now()}:`,
    })
    const client = httpCrmClient({ tenantId: TENANT, baseUrl: url, tokenUrl: `${url}/token`, clientId: CLIENT, clientSecret: 'perf', webhookSecrets: [], timeoutMs: 10_000 }, VIA_GATEWAY ? gatewayFetch(gateway, TENANT) : fetch, (method, status) => {
      requests[`${method} ${status}`] = (requests[`${method} ${status}`] ?? 0) + 1
    })
    env = await createTestEnv({ crmClient: client })
    metricsSink = env.metrics
    api = await env.app('api')
    const auth = { authorization: `Bearer ${await env.token({ roles: ['admin'] })}` }
    for (const entity of ['contact', 'lead']) expect((await api.inject({ method: 'POST', url: `/v1/crm-fields/${entity}/refresh`, headers: auth })).statusCode).toBe(202)
    await env.drain()
    const catalog = (await env.admin.query(`SELECT crm_type, fetched_at IS NOT NULL AS ok FROM crm_connector.field_catalog ORDER BY 1`)).rows
    expect(catalog).toEqual([{ crm_type: 'contact', ok: true }, { crm_type: 'lead', ok: true }])
  })
  afterAll(async () => {
    await env?.dispose()
    await store?.close()
    await crm.stop()
  })

  it('předá všechny odběratele nad prahem bez duplicitních leadů a změří dobu, počet volání a 429', async () => {
    // Odběratelé nad prahem se skóre a čekajícím předáním, jak je zařadí přičtení bodů (ADR-313).
    for (let from = 0; from < H; from += 2000) {
      const idx = Array.from({ length: Math.min(2000, H - from) }, (_, i) => from + i)
      const emails = idx.map((i) => `predani-${i}@perf.example.cz`)
      await env.admin.query(
        `WITH s AS (INSERT INTO audience.subscribers (tenant_id, email, email_hash, first_name, last_name, locale, source, confirmed_at)
                      SELECT $1, e, h, 'Eva', 'Nová', 'cs-CZ', 'form', now() FROM unnest($2::text[], $3::bytea[]) AS x(e, h) RETURNING id),
              sc AS (INSERT INTO scoring.scores (tenant_id, subscriber_id, value, score, value_at, handover_state, handover_seq, handover_requested_at, updated_at)
                      SELECT $1, id, 60, 60, now(), 'pending', 1, now(), now() FROM s RETURNING subscriber_id)
         INSERT INTO platform.outbox (tenant_id, type, payload, available_at) SELECT $1, 'scoring.handover', jsonb_build_object('subscriber_id', subscriber_id, 'seq', 1), now() FROM sc`,
        [TENANT, emails, emails.map((e) => env.keys.emailHash(TENANT, e))],
      )
    }
    const baseline = { ...crm.stats }
    for (const k of Object.keys(requests)) delete requests[k]
    const policies = policyReader(contract)
    const handlers = new Map(env.registry.modules.flatMap((m) => Object.entries(m.outboxHandlers ?? {})))
    const start = Date.now()
    let finished = false
    const progress: string[] = []
    await Promise.all([
      ...Array.from({ length: WORKERS }, async () => {
        const w = new QueueWorker(env.db, policies, handlers, new Map(), env.metrics)
        while (!finished && Date.now() - start < TIMEOUT) {
          if ((await w.runOnce()) === 0) await new Promise((r) => setTimeout(r, 1000))
        }
      }),
      (async () => {
        while (!finished && Date.now() - start < TIMEOUT) {
          await new Promise((r) => setTimeout(r, 5000))
          const r = (await env.admin.query(`SELECT count(*) FILTER (WHERE handover_state = 'done')::int AS done, count(*) FILTER (WHERE handover_state = 'failed')::int AS failed FROM scoring.scores`)).rows[0]
          progress.push(`${Math.round((Date.now() - start) / 1000)}s:${r.done}`)
          if (r.done + r.failed >= H) finished = true
        }
      })(),
    ])
    const seconds = (Date.now() - start) / 1000
    const states = (await env.admin.query(`SELECT handover_state AS state, coalesce(handover_code, '') AS code, count(*)::int AS n FROM scoring.scores GROUP BY 1, 2 ORDER BY 1, 2`)).rows
    const outbox = (await env.admin.query(`SELECT status, count(*)::int AS n, max(attempts)::int AS max_attempts, round(avg(attempts), 2)::float AS avg_attempts FROM platform.outbox WHERE type = 'scoring.handover' GROUP BY 1 ORDER BY 1`)).rows
    const duration = await percentiles(env, `SELECT extract(epoch FROM handover_completed_at - handover_requested_at) AS v FROM scoring.scores WHERE handover_state = 'done'`)
    const done = states.filter((s) => s.state === 'done').reduce((a, s) => a + s.n, 0)
    const stats = { requests: crm.stats.requests - baseline.requests, throttled: crm.stats.throttled - baseline.throttled, leads: crm.stats.leads - baseline.leads, duplicateKeys: crm.stats.duplicateKeys - baseline.duplicateKeys }
    report('Předání do CRM', {
      predani: H,
      kvota_crm: { za_minutu: PER_MINUTE, burst: BURST, idealni_doba_s: Math.round(Math.max(0, H - BURST) / (PER_MINUTE / 60)) },
      latence_crm_ms: LATENCY,
      workery: WORKERS,
      doba_s: seconds,
      dokonceno: done,
      stavy: states,
      outbox,
      volani_crm: stats.requests,
      odpovedi_429: stats.throttled,
      volani_na_lead: Math.round((stats.requests / Math.max(1, stats.leads)) * 100) / 100,
      pres_branu: VIA_GATEWAY,
      odlozeno_bez_volani: Number((await env.metrics.render()).match(/^marketing_queue_processed_total\{outcome="deferred",queue="outbox",type="scoring.handover"\} (\d+)/m)?.[1] ?? 0),
      zdrzeni_branou: Number((await env.metrics.render()).match(/^marketing_outbound_throttled_total\{source="local",system="crm"\} (\d+)/m)?.[1] ?? 0),
      leady: stats.leads,
      opakovany_klic_idempotence: stats.duplicateKeys,
      doba_predani_s: duration,
      prubeh: progress.filter((_, i) => i % Math.max(1, Math.floor(progress.length / 10)) === 0),
      klient_podle_stavu: requests,
    })
    expect(stats.leads).toBe(done)
    expect(done).toBe(H)
  })
})
