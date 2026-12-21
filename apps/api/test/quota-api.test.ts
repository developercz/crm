import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { LightMyRequestResponse } from 'fastify'
import { buildManagement } from '../src/platform/metrics.js'
import { quotaConfig } from '../src/platform/config.js'
import { createTestApp, type TestApp } from './helpers.js'
import { redisUrl } from './redis-helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const ADMIN = randomUUID()
const SALES = randomUUID()
const RO = randomUUID()

type Inst = { app: TestApp['app'] }
const send = (inst: Inst, auth: string, method: string, url: string, opts: { payload?: object; key?: string; ifMatch?: string } = {}) =>
  inst.app.inject({
    method: method as 'POST',
    url,
    headers: { authorization: auth, ...(opts.key ? { 'idempotency-key': opts.key } : {}), ...(opts.ifMatch ? { 'if-match': opts.ifMatch } : {}) },
    ...(opts.payload ? { payload: opts.payload } : {}),
  })
// Vyčerpá kvótu: posílá požadavky, dokud nepřijde 429. Vrací počet povolených a odpověď 429.
async function exhaust(fn: () => Promise<LightMyRequestResponse>, max = 200) {
  let allowed = 0
  for (let i = 0; i < max; i++) {
    const res = await fn()
    if (res.statusCode === 429) return { allowed, res }
    allowed++
  }
  throw new Error('kvóta se nevyčerpala')
}

// Příchozí kvóta v API proti Valkey (ADR-163, zadání kapitola 8). Malé limity v politikách, aby se daly vyčerpat.
describe.skipIf(!DATABASE_URL)('příchozí kvóta v API (ADR-163)', () => {
  let t: TestApp
  let second: Awaited<ReturnType<TestApp['instance']>>
  const auth: Record<string, string> = {}
  // Každý test má vlastního uživatele, aby testy nesdílely bucket. Testy s přesným počtem povolených požadavků čerpají
  // z poolu bulk, který doplní jeden token za 6 s. Výsledek tak nezávisí na rychlosti stroje, pool realtime doplní
  // token každou sekundu.
  const fresh = async (roles: ('admin' | 'sales' | 'readonly')[], claims: Record<string, unknown> = {}) => `Bearer ${await t.token(randomUUID(), roles, claims)}`

  beforeAll(async () => {
    redisUrl()
    t = await createTestApp(DATABASE_URL!, {
      redis: true,
      policies: { api_quota_realtime_burst: 10, api_quota_realtime_per_minute: 60, api_quota_bulk_burst: 5, api_quota_bulk_per_minute: 10 },
    })
    second = await t.instance({ redis: true })
    auth.admin = await t.signIn(ADMIN, ['admin'], { azp: 'crm-web' })
    auth.sales = await t.signIn(SALES, ['sales'], { azp: 'crm-web' })
    auth.ro = await t.signIn(RO, ['readonly'], { azp: 'crm-web' })
  })
  afterAll(async () => {
    await t?.close()
  })

  it('překročení vrátí 429 rate-limited s Retry-After a přeloženým textem, bez zápisu do databáze a auditu', async () => {
    const who = await fresh(['sales'], { azp: 'crm-integrace' })
    await send(t, who, 'GET', '/v1/users/me')
    const seen = async () => (await t.db.selectFrom('platform.users').select('last_seen_at').where('id', '=', JSON.parse(Buffer.from(who.split('.')[1]!, 'base64url').toString()).sub).executeTakeFirstOrThrow()).last_seen_at
    const { allowed, res } = await exhaust(() => send(t, who, 'GET', '/v1/accounts'))
    expect(allowed).toBe(4)
    expect(res.headers['content-type']).toContain('application/problem+json')
    expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1)
    const body = res.json()
    expect(body.type).toBe('https://crm.example.cz/problems/rate-limited')
    expect(body.title).toBe('Překročen limit požadavků')
    expect(body.detail).toMatch(/^Příliš mnoho požadavků\. Zkuste to znovu za \d+ sekund/)
    expect(JSON.stringify(body)).not.toMatch(/api_quota|realtime|bulk/)
    const auditBefore = (await t.db.selectFrom('platform.audit_events').select('id').execute()).length
    const seenBefore = await seen()
    const accounts = (await t.db.selectFrom('core.accounts').select('id').execute()).length
    const create = await send(t, who, 'POST', '/v1/accounts', { payload: { name: 'Nevznikne', owner_id: SALES }, key: randomUUID() })
    expect(create.statusCode).toBe(429)
    expect((await t.db.selectFrom('core.accounts').select('id').execute()).length).toBe(accounts)
    expect((await t.db.selectFrom('platform.audit_events').select('id').execute()).length).toBe(auditBefore)
    expect(await seen()).toEqual(seenBefore)
    expect(t.metrics.render()).toMatch(/crm_quota_decisions_total\{pool="bulk",result="limited"\} \d+/)
    expect(t.metrics.render()).toMatch(/crm_http_requests_total\{operation="listAccounts",status="429",problem="rate-limited"\} \d+/)
  })

  it('429 přijde uživateli bez oprávnění dřív než 403, odmítnutí 403 v rámci limitu se audituje', async () => {
    const id = randomUUID()
    const who = `Bearer ${await t.token(id, ['readonly'], { azp: 'crm-integrace' })}`
    const denied = async () => (await t.db.selectFrom('platform.audit_events').select('id').where('actor_id', '=', id).where('outcome', '=', 'denied').execute()).length
    expect((await send(t, who, 'GET', '/v1/audit')).statusCode).toBe(403)
    expect(await denied()).toBe(1)
    const { allowed, res } = await exhaust(() => send(t, who, 'GET', '/v1/audit'))
    expect(allowed).toBe(4)
    expect(res.statusCode).toBe(429)
    // Audit má jen odmítnutí v rámci limitu, 429 se neaudituje.
    expect(await denied()).toBe(5)
  })

  it('opakování se stejným Idempotency-Key po 429 projde jako nový požadavek', async () => {
    const id = randomUUID()
    const who = `Bearer ${await t.token(id, ['sales'], { azp: 'skript' })}`
    await send(t, who, 'GET', '/v1/users/me')
    await exhaust(() => send(t, who, 'GET', '/v1/accounts'))
    const key = randomUUID()
    const payload = { name: `Po čekání ${key}`, owner_id: id }
    expect((await send(t, who, 'POST', '/v1/accounts', { payload, key })).statusCode).toBe(429)
    // Pool bulk doplní 10 tokenů za minutu, jeden token za 6 s.
    await new Promise((r) => setTimeout(r, 6200))
    const ok = await send(t, who, 'POST', '/v1/accounts', { payload, key })
    expect(ok.statusCode).toBe(201)
    expect(ok.headers['idempotent-replayed']).toBeUndefined()
  }, 15000)

  it('klient webu čerpá z poolu realtime, jiný klient a token bez azp z poolu bulk, vyčerpání bulk neomezí web', async () => {
    const id = randomUUID()
    const script = `Bearer ${await t.token(id, ['sales'], { azp: 'crm-integrace' })}`
    const noAzp = `Bearer ${await t.token(id, ['sales'])}`
    const web = `Bearer ${await t.token(id, ['sales'], { azp: 'crm-web' })}`
    const { allowed } = await exhaust(() => send(t, script, 'GET', '/v1/accounts'))
    expect(allowed).toBe(5)
    expect((await send(t, noAzp, 'GET', '/v1/accounts')).statusCode).toBe(429)
    expect((await send(t, web, 'GET', '/v1/accounts')).statusCode).toBe(200)
  })

  it('cena operace podle x-quota-cost: hledání stojí 2 tokeny', async () => {
    const who = await fresh(['sales'], { azp: 'crm-integrace' })
    const { allowed } = await exhaust(() => send(t, who, 'GET', '/v1/search?q=alfa'))
    expect(allowed).toBe(2)
  })

  it('dvě instance aplikace nad stejným Redisem sdílí bucket uživatele', async () => {
    const who = await fresh(['sales'], { azp: 'crm-integrace' })
    let allowed = 0
    for (let i = 0; i < 20; i++) {
      const res = await send(i % 2 ? second : t, who, 'GET', '/v1/accounts')
      if (res.statusCode === 200) allowed++
      else expect(res.statusCode).toBe(429)
    }
    expect(allowed).toBe(5)
  })

  it('souběžné požadavky na dvě instance nepovolí víc než kapacitu', async () => {
    const who = await fresh(['sales'], { azp: 'crm-integrace' })
    const results = await Promise.all(Array.from({ length: 30 }, (_, i) => send(i % 2 ? second : t, who, 'GET', '/v1/users/me')))
    expect(results.filter((r) => r.statusCode === 200).length).toBe(5)
    expect(results.filter((r) => r.statusCode === 429).length).toBe(25)
  })
})

describe.skipIf(!DATABASE_URL)('změna limitu politikou ve všech instancích (ADR-62, ADR-136, ADR-163)', () => {
  let t: TestApp
  let second: Awaited<ReturnType<TestApp['instance']>>
  let admin: string

  beforeAll(async () => {
    redisUrl()
    t = await createTestApp(DATABASE_URL!, { redis: true, testQuotaLimits: false, cacheSeconds: 3600, settingsListener: {} })
    second = await t.instance({ redis: true, cacheSeconds: 3600, settingsListener: {} })
    admin = await t.signIn(randomUUID(), ['admin'], { azp: 'crm-web' })
  })
  afterAll(async () => {
    await t?.close()
  })

  it('snížení kapacity poolu bulk platí v obou instancích bez nasazení, je v auditu a kapacita pod cenou operace vrací 422', async () => {
    const current = await send(t, admin, 'GET', '/v1/settings/policies')
    expect(current.json().values.api_quota_bulk_burst).toBe(30)
    const low = await send(t, admin, 'PATCH', '/v1/settings/policies', { payload: { values: { api_quota_bulk_burst: 4 }, reason: 'test' }, ifMatch: current.headers.etag as string })
    expect(low.statusCode).toBe(422)
    const res = await send(t, admin, 'PATCH', '/v1/settings/policies', { payload: { values: { api_quota_bulk_burst: 5, api_quota_bulk_per_minute: 10 }, reason: 'test kvót' }, ifMatch: current.headers.etag as string })
    expect(res.statusCode).toBe(200)
    const audit = await t.db.selectFrom('platform.audit_events').select('changed_fields').where('action', '=', 'settings.policies_changed').orderBy('occurred_at', 'desc').executeTakeFirstOrThrow()
    expect(audit.changed_fields).toEqual(['api_quota_bulk_burst', 'api_quota_bulk_per_minute'])
    const who = `Bearer ${await t.token(randomUUID(), ['sales'])}`
    // Posluchač změn zneplatní cache politik v obou instancích do několika sekund (ADR-136).
    const deadline = Date.now() + 5000
    let allowed = 0
    for (;;) {
      allowed = 0
      const user = `Bearer ${await t.token(randomUUID(), ['sales'])}`
      for (let i = 0; i < 8; i++) if ((await send(i % 2 ? second : t, user, 'GET', '/v1/users/me')).statusCode === 200) allowed++
      if (allowed === 5 || Date.now() > deadline) break
      await new Promise((r) => setTimeout(r, 100))
    }
    expect(allowed).toBe(5)
    expect((await send(second, who, 'GET', '/v1/users/me')).statusCode).toBe(200)
  })
})

describe.skipIf(!DATABASE_URL)('výpadek Redisu v API (ADR-163, zadání 3.5)', () => {
  let t: TestApp

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!, { policies: { api_quota_bulk_burst: 5, api_quota_bulk_per_minute: 10 } })
  })
  afterAll(async () => {
    await t?.close()
  })

  it('nedostupný Redis: požadavky projdou bez 5xx, lokální bucket dál brzdí, /readyz je 200 a metrika hlásí výpadek', async () => {
    const { RedisQuotaStore, InboundQuota } = await import('../src/platform/quota.js')
    const store = new RedisQuotaStore({ url: 'redis://127.0.0.1:1', metrics: t.metrics })
    try {
      const quota = new InboundQuota({ store, policies: t.policies, realtimeClients: ['crm-web'], metrics: t.metrics })
      const who = { id: randomUUID(), clientId: null }
      const decisions = []
      for (let i = 0; i < 8; i++) decisions.push(await quota.check(who, 1))
      expect(decisions.filter((d) => d.allowed).length).toBe(5)
      expect(store.available).toBe(false)
      const management = await buildManagement(t.db, t.metrics)
      try {
        expect((await management.inject({ method: 'GET', url: '/readyz' })).statusCode).toBe(200)
        const metrics = (await management.inject({ method: 'GET', url: '/metrics' })).body
        expect(metrics).toContain('crm_quota_backend_up 0')
        expect(metrics).toMatch(/crm_quota_decisions_total\{pool="bulk",result="local"\} 5/)
        expect(metrics).toMatch(/crm_quota_backend_errors_total\{kind="connection"\} \d+/)
      } finally {
        await management.close()
      }
    } finally {
      await store.close()
    }
  })
})

describe('konfigurace Redisu kvót (ADR-163)', () => {
  it('bez REDIS_URL aplikace nenaběhne, vypnutí jen výslovně, rediss s CA a klienti poolu realtime', () => {
    expect(() => quotaConfig({})).toThrow(/REDIS_URL/)
    expect(() => quotaConfig({ QUOTA_BACKEND: 'off' })).toThrow(/QUOTA_BACKEND/)
    expect(() => quotaConfig({ REDIS_URL: 'http://redis:6379' })).toThrow(/redis:\/\//)
    expect(() => quotaConfig({ REDIS_URL: 'redis://redis:6379', REDIS_CA: 'pem' })).toThrow(/rediss/)
    expect(() => quotaConfig({ QUOTA_BACKEND: 'local', REDIS_URL: 'redis://x' })).toThrow(/QUOTA_BACKEND/)
    expect(quotaConfig({ QUOTA_BACKEND: 'local' })).toEqual({ redisUrl: null, redisCa: null, realtimeClients: ['crm-web'], maxReplicas: 1 })
    expect(() => quotaConfig({ QUOTA_BACKEND: 'local', API_MAX_REPLICAS: '0' })).toThrow(/API_MAX_REPLICAS/)
    expect(quotaConfig({ REDIS_URL: 'rediss://crm-api:x@redis.crm-redis.svc:6379', REDIS_CA: 'pem', QUOTA_REALTIME_CLIENTS: 'crm-web, crm-mobile', API_MAX_REPLICAS: '6' })).toEqual({
      redisUrl: 'rediss://crm-api:x@redis.crm-redis.svc:6379',
      redisCa: 'pem',
      realtimeClients: ['crm-web', 'crm-mobile'],
      maxReplicas: 6,
    })
  })
})
