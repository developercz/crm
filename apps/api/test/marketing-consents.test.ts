import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { contract, createTestApp, type TestApp } from './helpers.js'

// Konektor marketing (ADR-237): stav souhlasů z Marketingu jen pro čtení, rozsah dat před voláním, token klienta crm,
// nedostupnost a neplatná odpověď jako 503 connector-unavailable, kill switch jako 503 module-disabled.
const DATABASE_URL = process.env.TEST_DATABASE_URL
const ADMIN = randomUUID()
const OWNER = randomUUID()
const OTHER = randomUUID()

describe.skipIf(!DATABASE_URL)('stav souhlasu z Marketingu (ADR-237)', () => {
  let t: TestApp
  const auth: Record<string, string> = {}
  const calls: { url: string; authorization: string | null; body: string | null }[] = []
  let next: (url: string) => Response = () => new Response(null, { status: 404 })
  let tokens = 0

  const fake: typeof fetch = async (input, init) => {
    const url = String(input)
    const headers = new Headers(init?.headers)
    calls.push({ url, authorization: headers.get('authorization'), body: typeof init?.body === 'string' ? init.body : null })
    if (url.startsWith('https://auth.test/')) {
      tokens += 1
      return Response.json({ access_token: `tok-${tokens}`, expires_in: 300 })
    }
    return next(url)
  }
  const get = (who: string, url: string) => t.app.inject({ method: 'GET', url, headers: { authorization: auth[who]! } })
  const contact = async (owner = OWNER, by = 'owner') => {
    const res = await t.app.inject({ method: 'POST', url: '/v1/contacts', headers: { authorization: auth[by]!, 'idempotency-key': randomUUID() }, payload: { last_name: 'Souhlasná', owner_id: owner } })
    expect(res.statusCode, res.body).toBe(201)
    return res.json().id as string
  }
  const upstream = { suppressed: false, consents: [{ purpose: 'newsletter', purpose_type: 'marketing', label: 'Novinky', label_translations: { en: 'News' }, status: 'granted', changed_at: '2026-12-20T10:00:00Z' }, { purpose: 'tracking', purpose_type: 'tracking', label: 'Měření', status: 'none', changed_at: null }] }

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!, { marketing: { fetch: fake } })
    auth.admin = await t.signIn(ADMIN, ['admin'])
    auth.owner = await t.signIn(OWNER, ['sales'])
    auth.other = await t.signIn(OTHER, ['sales'])
  })
  afterAll(async () => {
    await t?.close()
  })
  beforeEach(() => {
    calls.length = 0
  })

  it('vrátí souhlasy odběratele propojeného s kontaktem, token klienta crm a cestu podle crm_ref', async () => {
    const id = await contact()
    next = () => Response.json({ crm_ref: { type: 'contact', id }, ...upstream, extra: 'aditivní pole Marketingu' })
    const res = await get('owner', `/v1/contacts/${id}/marketing-consents`)
    expect(res.statusCode, res.body).toBe(200)
    expect(contract.validateSchema('MarketingConsentStatus', res.json())).toEqual([])
    expect(res.json()).toMatchObject({ found: true, suppressed: false, consents: [{ purpose: 'newsletter', status: 'granted', label_translations: { en: 'News' } }, { purpose: 'tracking', status: 'none', label_translations: {} }] })
    expect(res.headers['cache-control']).toBe('no-store')
    const api = calls.find((c) => c.url.startsWith('https://marketing.test/'))!
    expect(api.url).toBe(`https://marketing.test/api/v1/subscribers/by-crm-ref/contact/${id}/consents`)
    expect(api.authorization).toMatch(/^Bearer tok-\d+$/)
    expect(calls.find((c) => c.url.startsWith('https://auth.test/'))?.body).toContain('grant_type=client_credentials')
    // Druhé čtení použije stejný token.
    const before = tokens
    expect((await get('owner', `/v1/contacts/${id}/marketing-consents`)).statusCode).toBe(200)
    expect(tokens).toBe(before)
  })

  it('neznámý odběratel je found false, kontakt mimo rozsah je 404 bez volání Marketingu', async () => {
    const id = await contact()
    next = () => new Response(null, { status: 404 })
    expect((await get('owner', `/v1/contacts/${id}/marketing-consents`)).json()).toMatchObject({ found: false, consents: [] })
    calls.length = 0
    const foreign = await contact(OTHER, 'other')
    expect((await get('owner', `/v1/contacts/${foreign}/marketing-consents`)).statusCode).toBe(404)
    expect(calls).toEqual([])
  })

  it('lead: souhlasy podle crm_ref leadu', async () => {
    const lead = await t.app.inject({ method: 'POST', url: '/v1/leads', headers: { authorization: auth.owner!, 'idempotency-key': randomUUID() }, payload: { last_name: 'Nová', source: 'web', owner_id: OWNER } })
    const id = lead.json().lead.id
    next = (url) => (url.includes(`/lead/${id}/`) ? Response.json({ ...upstream, suppressed: true }) : new Response(null, { status: 500 }))
    const res = await get('owner', `/v1/leads/${id}/marketing-consents`)
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().suppressed).toBe(true)
  })

  it('nedostupný Marketing a odpověď mimo schéma jsou 503 connector-unavailable, ne chybný stav', async () => {
    const id = await contact()
    next = () => new Response('chyba', { status: 502 })
    const down = await get('owner', `/v1/contacts/${id}/marketing-consents`)
    expect(down.statusCode).toBe(503)
    expect(down.json().type).toMatch(/connector-unavailable$/)
    next = () => Response.json({ suppressed: 'ne', consents: [{ purpose: 'Newsletter!', status: 'maybe' }] })
    const invalid = await get('owner', `/v1/contacts/${id}/marketing-consents`)
    expect(invalid.statusCode).toBe(503)
    expect(invalid.json().type).toMatch(/connector-unavailable$/)
  })

  it('vypnutý konektor vrací 503 module-disabled a detail kontaktu funguje dál', async () => {
    const id = await contact()
    const off = await t.app.inject({ method: 'PUT', url: '/v1/settings/features/module.marketing', headers: { authorization: auth.admin! }, payload: { enabled: false, reason: 'výpadek Marketingu' } })
    expect(off.statusCode, off.body).toBe(200)
    const res = await get('owner', `/v1/contacts/${id}/marketing-consents`)
    expect(res.statusCode).toBe(503)
    expect(res.json().type).toMatch(/module-disabled$/)
    expect((await get('owner', `/v1/contacts/${id}`)).statusCode).toBe(200)
  })
})

describe('konfigurace konektoru marketing (ADR-237)', async () => {
  const { marketingConfig } = await import('../src/platform/config.js')
  const full = { MARKETING_ENABLED: 'true', MARKETING_API_URL: 'https://marketing.example.cz/api/', MARKETING_TOKEN_URL: 'https://auth.example.cz/realms/marketing/protocol/openid-connect/token', MARKETING_CLIENT_ID: 'crm', MARKETING_CLIENT_SECRET: 'x' }

  it('bez zapnutí je konektor vypnutý, zapnutý vyžaduje úplnou konfiguraci a adresy https', () => {
    expect(marketingConfig({})).toEqual({ enabled: false })
    expect(marketingConfig({ MARKETING_ENABLED: 'false' })).toEqual({ enabled: false })
    expect(() => marketingConfig({ MARKETING_ENABLED: 'ano' })).toThrow(/true nebo false/)
    expect(() => marketingConfig({ MARKETING_ENABLED: 'true' })).toThrow(/MARKETING_API_URL, MARKETING_TOKEN_URL, MARKETING_CLIENT_ID, MARKETING_CLIENT_SECRET/)
    expect(() => marketingConfig({ ...full, MARKETING_API_URL: 'http://marketing.example.cz/api/' })).toThrow(/https/)
    expect(() => marketingConfig({ ...full, MARKETING_API_URL: 'https://marketing.example.cz/api' })).toThrow(/lomítkem/)
    expect(() => marketingConfig({ ...full, MARKETING_TIMEOUT_MS: '50' })).toThrow(/MARKETING_TIMEOUT_MS/)
    expect(marketingConfig(full)).toMatchObject({ enabled: true, apiUrl: 'https://marketing.example.cz/api/', clientId: 'crm', timeoutMs: 3000 })
  })
})
