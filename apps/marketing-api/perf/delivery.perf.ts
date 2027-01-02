import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { DEFAULT_THEME, type TemplateContent } from '@crm/email-templates'
import { outboundLimits, SendRates } from '../src/modules/delivery/rates.js'
import { createGateway, ValkeyQuotaStore } from '../src/platform/outbound.js'
import { createTestEnv, TENANT, type TestEnv } from '../test/helpers.js'
import { PerfTransport } from './perf-transport.js'
import { percentiles, report, sampler } from './report.js'

// Zátěžový test odeslání 100 000 zpráv kampaní (ADR-325, plan-marketing.md M13). Skutečný Postgres a Valkey, skutečná
// brána odesílání, brána odchozích volání a kontroly souhlasu, zámku, výmazu, potlačení a stropu zpráv těsně před
// odesláním. Falešný je jen poskytovatel (perf-transport.ts). Nahřívání je vypnuté politikou warmup_daily_limits [].
// Proměnné: PERF_MESSAGES (výchozí 100000), PERF_RATE rychlost účtu poskytovatele za sekundu (výchozí 1000),
// PERF_LATENCY_MS doba volání poskytovatele (výchozí 20), PERF_WORKERS souběžné dispečery jako pody workeru (výchozí 2),
// DELIVERY_CONCURRENCY, DELIVERY_BATCH a DELIVERY_BUDGET_MS jako v provozu.
const N = Number(process.env.PERF_MESSAGES ?? 100_000)
const RATE = Number(process.env.PERF_RATE ?? 1000)
const LATENCY = Number(process.env.PERF_LATENCY_MS ?? 20)
const WORKERS = Number(process.env.PERF_WORKERS ?? 2)
const DISPATCH = { concurrency: Number(process.env.DELIVERY_CONCURRENCY ?? 4), batch: Number(process.env.DELIVERY_BATCH ?? 50), budgetMs: Number(process.env.DELIVERY_BUDGET_MS ?? 10_000) }
// Podíly kontrol: bez souhlasu už při snímku, odvolání souhlasu a potlačení mezi snímkem a odesláním.
const NO_CONSENT = 0.02
const WITHDRAWN_AFTER = 0.01
const SUPPRESSED_AFTER = 0.01

const content = (): TemplateContent => ({
  locales: ['cs-CZ'],
  default_locale: 'cs-CZ',
  subject: { 'cs-CZ': [{ type: 'text', text: 'Novinky' }] },
  preheader: { 'cs-CZ': 'Leden' },
  theme: { ...DEFAULT_THEME },
  blocks: [
    { id: 'h1', type: 'heading', level: 1, align: 'left', text: { 'cs-CZ': [{ type: 'text', text: 'Dobrý den' }] } },
    { id: 't1', type: 'text', align: 'left', content: { 'cs-CZ': [{ type: 'paragraph', children: [{ type: 'text', text: 'Lednové novinky s odkazem na ' }, { type: 'link', href: 'https://www.example.com/novinky', children: [{ type: 'text', text: 'web' }] }] }] } },
    { id: 'f1', type: 'footer' },
  ],
})

describe(`zátěž brány odesílání: ${N} zpráv`, () => {
  let env: TestEnv
  let api: FastifyInstance
  let store: ValkeyQuotaStore
  const transport = new PerfTransport({ perSecond: RATE, latencyMs: LATENCY })
  const rates = new SendRates()
  const auth = async (roles = ['admin']) => ({ authorization: `Bearer ${await env.token({ roles })}` })

  beforeAll(async () => {
    if (!process.env.TEST_REDIS_URL) throw new Error('Zátěžový test potřebuje TEST_REDIS_URL na Valkey')
    env = await createTestEnv({ transport, rates, dispatch: DISPATCH, poolMax: 10 })
    store = new ValkeyQuotaStore({ url: process.env.TEST_REDIS_URL })
    expect(await store.ready()).toBe(true)
    transport.gateway = createGateway({
      store,
      limits: outboundLimits(rates),
      reserves: { partnerReservePercent: async () => 0, realtimeReservePercent: async (_s, scope) => rates.reserveOf(scope) },
      metrics: env.metrics.outbound(),
      maxReplicas: WORKERS,
      keyPrefix: `mk:q:perf:${Date.now()}:`,
    })
    api = await env.app('api')
    expect((await api.inject({ method: 'PUT', url: '/v1/settings/sender-identity', headers: { ...(await auth()), 'if-match': '"0"' }, payload: { legal_name: 'Example s.r.o.', address: 'Ukázková 1, Praha', registration: null } })).statusCode).toBe(200)
    const cur = (await api.inject({ method: 'GET', url: '/v1/settings/policies', headers: await auth() })).json()
    const p = await api.inject({ method: 'PATCH', url: '/v1/settings/policies', headers: { ...(await auth()), 'if-match': `"${cur.version}"` }, payload: { values: { warmup_daily_limits: [] }, reason: 'zátěžový test bez nahřívání' } })
    expect(p.statusCode, p.body).toBe(200)
  })
  afterAll(async () => {
    await store?.close()
    await env?.dispose()
  })

  it('odešle všechny zprávy se souhlasem, přeskočí bez souhlasu a potlačené a změří propustnost a zpoždění', async () => {
    const t0 = Date.now()
    const purposeId = (await env.admin.query(`INSERT INTO consent.purposes (tenant_id, key, type, legal_basis) VALUES ($1, 'newsletter', 'marketing', 'consent') RETURNING id`, [TENANT])).rows[0].id as string
    await env.admin.query(`INSERT INTO consent.purpose_versions (tenant_id, purpose_id, version, texts) VALUES ($1, $2, 1, '{"cs-CZ":{"label":"Newsletter","description":"Novinky"}}')`, [TENANT, purposeId])
    // Odběratelé po dávkách. Otisk adresy počítá aplikace klíčem tenanta, databáze ho jen ukládá.
    const total = N + Math.round(N * NO_CONSENT)
    for (let from = 0; from < total; from += 5000) {
      const idx = Array.from({ length: Math.min(5000, total - from) }, (_, i) => from + i)
      const emails = idx.map((i) => `odberatel-${i}@perf.example.cz`)
      const hashes = emails.map((e) => env.keys.emailHash(TENANT, e))
      const states = idx.map((i) => (i < N ? 'granted' : 'withdrawn'))
      await env.admin.query(
        `WITH s AS (INSERT INTO audience.subscribers (tenant_id, email, email_hash, locale, source, confirmed_at)
                      SELECT $1, e, h, 'cs-CZ', 'form', now() FROM unnest($2::text[], $3::bytea[]) AS x(e, h) RETURNING id, email)
         INSERT INTO consent.states (tenant_id, subscriber_id, purpose_id, state, purpose_version, changed_at)
         SELECT $1, s.id, $4, st, 1, now() FROM s JOIN unnest($2::text[], $5::text[]) AS y(e, st) ON y.e = s.email`,
        [TENANT, emails, hashes, purposeId, states],
      )
    }
    const seeded = Date.now()
    const t = await api.inject({ method: 'POST', url: '/v1/templates', headers: await auth(['marketer']), payload: { name: 'Zátěž', content: content() } })
    expect(t.statusCode, t.body).toBe(201)
    const s = await api.inject({ method: 'POST', url: '/v1/segments', headers: await auth(['marketer']), payload: { name: 'Všichni', condition: { field: 'locale', op: 'eq', value: 'cs-CZ' } } })
    expect(s.statusCode, s.body).toBe(201)
    const c = await api.inject({ method: 'POST', url: '/v1/campaigns', headers: await auth(['marketer']), payload: { name: 'Zátěž', template_id: t.json().id, segment_id: s.json().id, purpose_key: 'newsletter' } })
    expect(c.statusCode, c.body).toBe(201)
    const sch = await api.inject({ method: 'POST', url: `/v1/campaigns/${c.json().id}/schedule`, headers: { ...(await auth(['marketer'])), 'if-match': `"${c.json().version}"` }, payload: {} })
    expect(sch.statusCode, sch.body).toBe(200)

    // Snímek příjemců a zařazení do brány odesílání úlohou campaigns.dispatch.
    const job = env.registry.modules.find((m) => m.id === 'campaigns')!.jobs![0]!
    const snapStart = Date.now()
    for (let i = 0; i < 200; i++) {
      await job.run(TENANT)
      const st = (await env.admin.query(`SELECT status FROM campaigns.campaigns WHERE id = $1`, [c.json().id])).rows[0].status
      if (st !== 'scheduled') break
    }
    const snapEnd = Date.now()
    const queued = Number((await env.admin.query(`SELECT count(*) AS n FROM delivery.outgoing WHERE status = 'queued'`)).rows[0].n)
    expect(queued).toBe(N)

    // Mezi snímkem a odesláním: část odběratelů odvolá souhlas, část adres se potlačí.
    await env.admin.query(`UPDATE consent.states SET state = 'withdrawn' WHERE subscriber_id IN (SELECT subscriber_id FROM delivery.outgoing WHERE status = 'queued' ORDER BY id LIMIT $1)`, [Math.round(N * WITHDRAWN_AFTER)])
    await env.admin.query(
      `INSERT INTO delivery.suppressions (tenant_id, email_hash, reason) SELECT $1, s.email_hash, 'hard_bounce' FROM delivery.outgoing o JOIN audience.subscribers s ON s.id = o.subscriber_id
        WHERE o.status = 'queued' ORDER BY o.id DESC LIMIT $2`,
      [TENANT, Math.round(N * SUPPRESSED_AFTER)],
    )

    // Dispečery jako pody workeru. Vzorkování fronty a doby sběru metrik každé 2 s.
    const sample = sampler(env, 2000)
    const sendStart = Date.now()
    let idle = 0
    await Promise.all(
      Array.from({ length: WORKERS }, async () => {
        while (idle < WORKERS * 3) {
          const n = await env.registry.dispatchOnce(DISPATCH.budgetMs)
          if (n === 0) {
            idle++
            await new Promise((r) => setTimeout(r, 200))
          } else idle = 0
        }
      }),
    )
    const sendEnd = Date.now()
    const samples = await sample.stop()

    const byStatus = (await env.admin.query(`SELECT status, coalesce(skip_reason, '') AS reason, count(*)::int AS n FROM delivery.outgoing GROUP BY 1, 2 ORDER BY 1, 2`)).rows
    const sent = byStatus.filter((r) => r.status === 'sent').reduce((a, r) => a + r.n, 0)
    const skipped = Object.fromEntries(byStatus.filter((r) => r.status === 'skipped').map((r) => [r.reason, r.n]))
    const delays = await percentiles(env, `SELECT extract(epoch FROM sent_at - created_at) AS v FROM delivery.outgoing WHERE status = 'sent'`)
    const sendSeconds = (sendEnd - sendStart) / 1000
    report('Odeslání kampaně', {
      zpravy: N,
      odberatele: total,
      rychlost_uctu_za_s: RATE,
      latence_poskytovatele_ms: LATENCY,
      dispecery: WORKERS,
      nastaveni_dispecera: DISPATCH,
      zalozeni_dat_s: (seeded - t0) / 1000,
      snimek_a_zarazeni_s: (snapEnd - snapStart) / 1000,
      zarazeni_za_s: Math.round(N / ((snapEnd - snapStart) / 1000)),
      odeslani_s: sendSeconds,
      propustnost_za_s: Math.round(sent / sendSeconds),
      odeslano: sent,
      preskoceno: skipped,
      poskytovatel_prijal: transport.sent,
      duplicity_u_poskytovatele: transport.duplicates,
      zpozdeni_od_zarazeni_s: delays,
      fronta_a_sber: samples,
    })
    expect(transport.duplicates).toBe(0)
    expect(sent).toBe(transport.sent)
    expect(skipped.no_consent).toBe(Math.round(N * WITHDRAWN_AFTER))
    expect(skipped.suppressed).toBe(Math.round(N * SUPPRESSED_AFTER))
    expect(sent).toBe(N - Math.round(N * WITHDRAWN_AFTER) - Math.round(N * SUPPRESSED_AFTER))
  })
})
