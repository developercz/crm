import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { DEFAULT_THEME, type TemplateContent } from '@crm/email-templates'
import { blockListOf, classify } from '../src/modules/tracking/classify.js'
import { createTestEnv, OTHER_TENANT, PUBLIC_BASE, TENANT, type TestEnv } from './helpers.js'

// Měření otevření a kliků (ADR-227 bod 5, ADR-292 až ADR-297): pixel a přesměrování jen u příjemce se souhlasem s měřením,
// doplněné composerem, podepsané tokeny bez osobních údajů, přesměrování jen na uložený cíl, rozpoznání Apple MPP
// a skenerů, odvolání a výmaz, uchování se souhrnem, pole zapojení pro segmenty, přehled kampaně a izolace tenantů.

const TARGET = 'https://www.example.com/nabidka?utm_source=newsletter'
const BUTTON = 'https://www.example.com/koupit'
const BROWSER = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36'

const content = (): TemplateContent => ({
  locales: ['cs-CZ'],
  default_locale: 'cs-CZ',
  subject: { 'cs-CZ': [{ type: 'text', text: 'Prosincová nabídka' }] },
  preheader: { 'cs-CZ': 'Prosinec' },
  theme: { ...DEFAULT_THEME },
  blocks: [
    { id: 't1', type: 'text', align: 'left', content: { 'cs-CZ': [{ type: 'paragraph', children: [{ type: 'text', text: 'Podívejte se na ' }, { type: 'link', href: TARGET, children: [{ type: 'text', text: 'nabídku' }] }, { type: 'text', text: ' nebo napište na ' }, { type: 'link', href: 'mailto:obchod@example.com', children: [{ type: 'text', text: 'obchod@example.com' }] }] }] } },
    { id: 'b1', type: 'button', label: { 'cs-CZ': 'Koupit' }, href: { 'cs-CZ': BUTTON }, align: 'left', color: '#0b5d4b', text_color: '#ffffff' },
    { id: 'f1', type: 'footer' },
  ],
})

const NAMES = ['anna', 'bohus', 'cyril', 'dana', 'emil', 'filip', 'gita'] as const
type Name = (typeof NAMES)[number]

describe('měření otevření a kliků', () => {
  let env: TestEnv
  let api: FastifyInstance
  let pub: FastifyInstance
  const ids: Record<string, string> = {}
  let campaignId = ''
  const auth = async (roles = ['admin']) => ({ authorization: `Bearer ${await env.token({ roles })}` })
  const policy = (key: string, value: unknown) => env.tx((tx) => tx.insertInto('settings.policies').values({ tenant_id: TENANT, key, value: JSON.stringify(value), changed_by: null, changed_at: new Date() }).onConflict((oc) => oc.columns(['tenant_id', 'key']).doUpdateSet({ value: JSON.stringify(value) })).execute())
  const sentTo = (name: Name) => env.transport.sent.find((m) => m.to === `${name}@example.com` && m.stream === 'bulk')!
  const clickTokens = (html: string) => [...html.matchAll(new RegExp(`${PUBLIC_BASE}/v1/public/t/c/([A-Za-z0-9_.-]+)`, 'g'))].map((m) => m[1]!)
  const pixelToken = (html: string) => new RegExp(`${PUBLIC_BASE}/v1/public/t/o/([A-Za-z0-9_.-]+)`).exec(html)?.[1] ?? null
  const messageOf = (name: Name) => env.tx((tx) => tx.selectFrom('tracking.messages').selectAll().where('subscriber_id', '=', ids[name]!).executeTakeFirst())
  const eventsOf = (name: Name) => env.tx((tx) => tx.selectFrom('tracking.events').select(['type', 'link_idx', 'classification', 'signals']).where('subscriber_id', '=', ids[name]!).orderBy('occurred_at').execute())
  // Zpráva složená před hodinou, aby klik neoznačilo okno skeneru po odeslání.
  const age = (name: Name, seconds: number) => env.tx((tx) => tx.updateTable('tracking.messages').set({ composed_at: new Date(Date.now() - seconds * 1000) }).where('subscriber_id', '=', ids[name]!).execute())
  const click = (token: string, o: { method?: 'GET' | 'HEAD'; ua?: string | null; ip?: string; headers?: Record<string, string>; query?: string } = {}) =>
    pub.inject({ method: o.method ?? 'GET', url: `/v1/public/t/c/${token}${o.query ?? ''}`, remoteAddress: o.ip ?? '198.51.100.7', headers: { ...(o.ua === null ? {} : { 'user-agent': o.ua ?? BROWSER }), ...(o.headers ?? {}) } })
  const open = (token: string, o: { ua?: string; ip?: string } = {}) => pub.inject({ method: 'GET', url: `/v1/public/t/o/${token}`, remoteAddress: o.ip ?? '198.51.100.7', headers: { 'user-agent': o.ua ?? BROWSER } })
  const engagement = async () => (await api.inject({ method: 'GET', url: `/v1/campaigns/${campaignId}`, headers: await auth(['analyst']) })).json().stats.engagement

  beforeAll(async () => {
    env = await createTestEnv()
    api = await env.app('api')
    pub = await env.app('public')
    expect((await api.inject({ method: 'PUT', url: '/v1/settings/sender-identity', headers: { ...(await auth()), 'if-match': '"0"' }, payload: { legal_name: 'Example s.r.o.', address: 'Ukázková 1, Praha', registration: null } })).statusCode).toBe(200)
    await env.tx(async (tx) => {
      for (const [key, type] of [['newsletter', 'marketing'], ['mereni', 'tracking']] as const) {
        const p = await tx.insertInto('consent.purposes').values({ tenant_id: TENANT, key, type, legal_basis: 'consent' }).returning('id').executeTakeFirstOrThrow()
        await tx.insertInto('consent.purpose_versions').values({ tenant_id: TENANT, purpose_id: p.id, version: 1, texts: JSON.stringify({ 'cs-CZ': { label: key, description: key } }), created_by: null }).execute()
        ids[`purpose:${key}`] = p.id
      }
      for (const name of NAMES) {
        const email = `${name}@example.com`
        const s = await tx.insertInto('audience.subscribers').values({ tenant_id: TENANT, email, email_hash: env.keys.emailHash(TENANT, email), first_name: null, last_name: null, locale: 'cs-CZ', source: 'form', crm_contact_id: null, crm_lead_id: null, confirmed_at: new Date(), erased_at: null }).returning('id').executeTakeFirstOrThrow()
        ids[name] = s.id
        await tx.insertInto('consent.states').values({ tenant_id: TENANT, subscriber_id: s.id, purpose_id: ids['purpose:newsletter']!, state: 'granted', purpose_version: 1, changed_at: new Date() }).execute()
        // Bohuš souhlas s měřením nemá.
        if (name !== 'bohus') await tx.insertInto('consent.states').values({ tenant_id: TENANT, subscriber_id: s.id, purpose_id: ids['purpose:mereni']!, state: 'granted', purpose_version: 1, changed_at: new Date() }).execute()
      }
    })
    const t = await api.inject({ method: 'POST', url: '/v1/templates', headers: await auth(), payload: { name: 'Nabídka', content: content() } })
    expect(t.statusCode, t.body).toBe(201)
    const s = await api.inject({ method: 'POST', url: '/v1/segments', headers: await auth(), payload: { name: 'Čeština', condition: { field: 'locale', op: 'eq', value: 'cs-CZ' } } })
    expect(s.statusCode, s.body).toBe(201)
    const c = await api.inject({ method: 'POST', url: '/v1/campaigns', headers: await auth(), payload: { name: 'Prosinec', template_id: t.json().id, segment_id: s.json().id, purpose_key: 'newsletter' } })
    expect(c.statusCode, c.body).toBe(201)
    campaignId = c.json().id
    const sch = await api.inject({ method: 'POST', url: `/v1/campaigns/${campaignId}/schedule`, headers: { ...(await auth()), 'if-match': '"1"' }, payload: {} })
    expect(sch.statusCode, sch.body).toBe(200)
    await env.registry.modules.find((m) => m.id === 'campaigns')!.jobs![0]!.run(TENANT)
    // Gita je ve snímku, ale před odesláním se její adresa potlačí: složená zpráva neodejde a mezi měřené se nepočítá.
    await env.tx((tx) => tx.insertInto('delivery.suppressions').values({ tenant_id: TENANT, email_hash: env.keys.emailHash(TENANT, 'gita@example.com'), reason: 'hard_bounce', created_by: null, removed_at: null, removed_by: null }).execute())
    await env.drain()
    expect(env.transport.sent.filter((m) => m.stream === 'bulk')).toHaveLength(6)
  })
  afterAll(() => env.dispose())

  it('se souhlasem composer přepíše odkazy obsahu a doplní pixel, šablona ani patička se nemění', async () => {
    const m = sentTo('anna')
    const tokens = clickTokens(m.html)
    expect(tokens).toHaveLength(2)
    expect(m.html).not.toContain(`href="${TARGET.replace('&', '&amp;')}"`)
    expect(m.html).not.toContain(`href="${BUTTON}"`)
    // mailto zůstává, odkazy patičky (preference) se nepřepisují.
    expect(m.html).toContain('href="mailto:obchod@example.com"')
    expect(m.html).toContain(`${PUBLIC_BASE}/v1/public/preferences?token=v1.`)
    expect(pixelToken(m.html)).not.toBeNull()
    expect(m.html).toMatch(/<img src="[^"]+\/v1\/public\/t\/o\/[^"]+" width="1" height="1" alt="" aria-hidden="true"/)
    // Textová verze vede přes stejné přesměrování.
    expect(clickTokens(m.text)).toEqual(tokens)
    expect(m.text).not.toContain(BUTTON)
    const msg = (await messageOf('anna'))!
    expect(msg).toMatchObject({ kind: 'campaigns.message', ref_id: campaignId, summarized_at: null })
    const links = await env.tx((tx) => tx.selectFrom('tracking.links').select(['idx', 'url']).where('message_id', '=', msg.message_id).orderBy('idx').execute())
    expect(links).toEqual([{ idx: 1, url: TARGET }, { idx: 2, url: BUTTON }])
  })

  it('bez souhlasu s měřením jdou odkazy přímo na cíl, zpráva nemá pixel ani záznam měření', async () => {
    const m = sentTo('bohus')
    expect(clickTokens(m.html)).toEqual([])
    expect(pixelToken(m.html)).toBeNull()
    expect(m.html).toContain(`href="${TARGET.replace('&', '&amp;')}"`)
    expect(m.html).toContain(`href="${BUTTON}"`)
    expect(m.text).toContain(BUTTON)
    expect(m.text).not.toContain('/v1/public/t/')
    expect(await messageOf('bohus')).toBeUndefined()
  })

  it('zpráva složená s měřením, která neodešla, nezůstane mezi měřenými', async () => {
    expect(env.transport.sent.some((m) => m.to === 'gita@example.com')).toBe(false)
    expect(await messageOf('gita')).toBeUndefined()
    const skipped = await env.tx((tx) => tx.selectFrom('delivery.outgoing').select('skip_reason').where('subscriber_id', '=', ids.gita!).executeTakeFirstOrThrow())
    expect(skipped.skip_reason).toBe('suppressed')
  })

  it('token nese jen tenanta, id zprávy a pořadí odkazu, žádný osobní údaj ani cíl', async () => {
    const m = sentTo('anna')
    const msg = (await messageOf('anna'))!
    for (const token of [...clickTokens(m.html), pixelToken(m.html)!]) {
      const parsed = env.keys.parseTrackingToken(token)!
      expect(parsed).toMatchObject({ tenantId: TENANT, messageId: msg.message_id })
      const data = Buffer.from(token.split('.')[0]!, 'base64url')
      expect(data.length).toBeLessThanOrEqual(36)
      expect(data.toString('hex')).not.toContain(ids.anna!.replaceAll('-', ''))
      expect(token).not.toMatch(/anna|example|nabidka|koupit/i)
    }
    // Token zprávy je id zprávy v bráně odesílání, ne id odběratele.
    const outgoing = await env.tx((tx) => tx.selectFrom('delivery.outgoing').select('id').where('subscriber_id', '=', ids.anna!).executeTakeFirstOrThrow())
    expect(msg.message_id).toBe(outgoing.id)
  })

  it('klik se souhlasem zapíše lidský klik a přesměruje 302 na uložený cíl bez referreru, pixel vrátí obrázek', async () => {
    await age('anna', 3600)
    const [first] = clickTokens(sentTo('anna').html)
    const r = await click(first!)
    expect(r.statusCode).toBe(302)
    expect(r.headers.location).toBe(TARGET)
    expect(r.headers['referrer-policy']).toBe('no-referrer')
    expect(r.headers['cache-control']).toBe('no-store, private')
    expect(r.headers['set-cookie']).toBeUndefined()
    const o = await open(pixelToken(sentTo('anna').html)!)
    expect(o.statusCode).toBe(200)
    expect(o.headers['content-type']).toBe('image/gif')
    expect(o.headers['cache-control']).toBe('no-store, private')
    expect(o.rawPayload.subarray(0, 6).toString()).toBe('GIF89a')
    expect(await eventsOf('anna')).toEqual([
      { type: 'click', link_idx: 1, classification: 'human', signals: [] },
      { type: 'open', link_idx: null, classification: 'human', signals: [] },
    ])
  })

  it('podvržený token nepřesměruje nikam: změněný podpis, data, druh a tenant dají 404, pixel jen obrázek bez zápisu', async () => {
    const [first] = clickTokens(sentTo('anna').html)
    const [data, sig] = first!.split('.') as [string, string]
    const flip = (s: string) => (s.at(-2) === 'A' ? `${s.slice(0, -2)}B${s.at(-1)}` : `${s.slice(0, -2)}A${s.at(-1)}`)
    const before = (await eventsOf('anna')).length
    const bytes = Buffer.from(data, 'base64url')
    bytes[20] = bytes[20]! ^ 1
    const wrongMessage = `${bytes.toString('base64url')}.${sig}`
    const otherTenant = env.keys.trackingToken(OTHER_TENANT, 'click', (await messageOf('anna'))!.message_id, 1)
    for (const bad of [`${data}.${flip(sig)}`, wrongMessage, pixelToken(sentTo('anna').html)!, 'v1.neco', 'x'.repeat(99), `${data}.${sig}x`]) {
      const r = await click(bad)
      expect(r.statusCode, bad).toBe(404)
      expect(r.headers.location).toBeUndefined()
      expect(r.headers['content-type']).toMatch(/^text\/html/)
      expect(r.body).toContain('Odkaz není platný')
    }
    // Delší parametr než 100 znaků odmítne už směrovač (414), také bez přesměrování.
    const long = await click('x'.repeat(150))
    expect(long.statusCode).toBe(414)
    expect(long.headers.location).toBeUndefined()
    // Platný podpis jiného tenanta na zprávu tohoto tenanta: zpráva u druhého tenanta neexistuje (RLS), cíl se nenajde.
    const x = await click(otherTenant)
    expect(x.statusCode).toBe(410)
    expect(x.headers.location).toBeUndefined()
    const o = await open(`${data}.${flip(sig)}`)
    expect(o.statusCode).toBe(200)
    expect(o.headers['content-type']).toBe('image/gif')
    expect((await eventsOf('anna')).length).toBe(before)
    expect(await env.metrics.render()).toMatch(/marketing_tracking_rejected_total\{reason="invalid_token"\} \d+/)
  })

  it('žádné otevřené přesměrování: cíl z adresy se ignoruje a odkaz bez uloženého cíle vede na stránku 410', async () => {
    const [first] = clickTokens(sentTo('anna').html)
    const r = await click(first!, { query: '?url=https%3A%2F%2Fevil.example.net%2F&target=https://evil.example.net' })
    expect(r.statusCode).toBe(302)
    expect(r.headers.location).toBe(TARGET)
    // Správně podepsaný token na pořadí odkazu, které zpráva nemá, nikam nevede.
    const forged = env.keys.trackingToken(TENANT, 'click', (await messageOf('anna'))!.message_id, 9)
    const x = await click(forged)
    expect(x.statusCode).toBe(410)
    expect(x.headers.location).toBeUndefined()
    expect(x.body).toContain('Platnost odkazu skončila')
    // Ani zápis cíle mimo https do databáze by přesměrování neotevřel.
    const messageId = (await messageOf('anna'))!.message_id
    await expect(env.tx((tx) => tx.insertInto('tracking.links').values({ tenant_id: TENANT, message_id: messageId, idx: 50, link_id: 'x', url: 'javascript:alert(1)' }).execute())).rejects.toThrow(/check constraint/)
  })

  it('Apple MPP: otevření z rozsahu proxy Apple je strojové, IP ani user agent se neukládají', async () => {
    await age('cyril', 3600)
    const token = pixelToken(sentTo('cyril').html)!
    expect((await open(token, { ip: '17.58.101.9', ua: 'Mozilla/5.0' })).statusCode).toBe(200)
    expect((await open(token, { ip: '::ffff:17.1.2.3' })).statusCode).toBe(200)
    const events = await eventsOf('cyril')
    expect(events).toEqual([
      { type: 'open', link_idx: null, classification: 'machine', signals: ['apple_proxy'] },
      { type: 'open', link_idx: null, classification: 'machine', signals: ['apple_proxy'] },
    ])
    const stored = JSON.stringify(await env.tx((tx) => tx.selectFrom('tracking.events').selectAll().execute()))
    expect(stored).not.toMatch(/17\.58|Mozilla|198\.51/)
  })

  it('skenery: HEAD, user agent nástroje, chybějící user agent, přednačtení a klik hned po odeslání jsou suspected_bot, přesměrování funguje', async () => {
    await env.tx((tx) => tx.deleteFrom('tracking.events').where('subscriber_id', '=', ids.cyril!).execute())
    const [link1, link2] = clickTokens(sentTo('cyril').html) as [string, string]
    const head = await click(link1, { method: 'HEAD' })
    expect(head.statusCode).toBe(302)
    expect(head.headers.location).toBe(TARGET)
    expect(head.body).toBe('')
    // Okno hromadného klikání se zvětší, aby tento test nezaměnil jednotlivé signály za hromadný klik.
    await policy('tracking_scanner_burst_seconds', 1)
    await env.tx((tx) => tx.updateTable('tracking.events').set({ occurred_at: new Date(Date.now() - 10_000) }).where('subscriber_id', '=', ids.cyril!).execute())
    expect((await click(link1, { ua: 'python-requests/2.32' })).statusCode).toBe(302)
    await env.tx((tx) => tx.updateTable('tracking.events').set({ occurred_at: new Date(Date.now() - 10_000) }).where('subscriber_id', '=', ids.cyril!).execute())
    // Prázdný User-Agent (inject by jinak doplnil vlastní).
    expect((await click(link1, { ua: '' })).statusCode).toBe(302)
    await env.tx((tx) => tx.updateTable('tracking.events').set({ occurred_at: new Date(Date.now() - 10_000) }).where('subscriber_id', '=', ids.cyril!).execute())
    expect((await click(link1, { headers: { 'sec-purpose': 'prefetch' } })).statusCode).toBe(302)
    await env.tx((tx) => tx.updateTable('tracking.events').set({ occurred_at: new Date(Date.now() - 10_000) }).where('subscriber_id', '=', ids.cyril!).execute())
    await age('cyril', 5)
    expect((await click(link2)).statusCode).toBe(302)
    expect(await eventsOf('cyril')).toEqual([
      { type: 'click', link_idx: 1, classification: 'suspected_bot', signals: ['head_request'] },
      { type: 'click', link_idx: 1, classification: 'suspected_bot', signals: ['scanner_user_agent'] },
      { type: 'click', link_idx: 1, classification: 'suspected_bot', signals: ['scanner_user_agent'] },
      { type: 'click', link_idx: 1, classification: 'suspected_bot', signals: ['prefetch_header'] },
      { type: 'click', link_idx: 2, classification: 'suspected_bot', signals: ['scanner_timing'] },
    ])
    await policy('tracking_scanner_burst_seconds', 2)
  })

  it('skener otevře dva různé odkazy během dvou sekund: oba kliky se označí zpětně, jeden odkaz opakovaně ne', async () => {
    await env.tx((tx) => tx.deleteFrom('tracking.events').where('subscriber_id', '=', ids.cyril!).execute())
    await age('cyril', 3600)
    const [link1, link2] = clickTokens(sentTo('cyril').html) as [string, string]
    await click(link1)
    await click(link1)
    expect((await eventsOf('cyril')).map((e) => e.classification)).toEqual(['human', 'human'])
    await click(link2)
    expect(await eventsOf('cyril')).toEqual([
      { type: 'click', link_idx: 1, classification: 'suspected_bot', signals: ['scanner_burst'] },
      { type: 'click', link_idx: 1, classification: 'suspected_bot', signals: ['scanner_burst'] },
      { type: 'click', link_idx: 2, classification: 'suspected_bot', signals: ['scanner_burst'] },
    ])
  })

  it('čistá funkce rozpoznání: IPv6 rozsah, velikost písmen user agenta a pixel bez signálu HEAD', () => {
    const rules = { windowSeconds: 30, userAgentTokens: ['Bot'], appleProxy: blockListOf(['17.0.0.0/8', '2620:149::/32', 'neplatne/8']) }
    const base = { method: 'GET' as const, ip: '203.0.113.5', userAgent: BROWSER, headers: {}, secondsSinceComposed: 100 }
    expect(classify({ ...base, type: 'open', ip: '2620:149:a::1' }, rules)).toEqual({ classification: 'machine', signals: ['apple_proxy'] })
    expect(classify({ ...base, type: 'click', ip: '17.1.1.1' }, rules)).toEqual({ classification: 'human', signals: [] })
    expect(classify({ ...base, type: 'click', userAgent: 'Some BOT/1.0' }, rules)).toEqual({ classification: 'suspected_bot', signals: ['scanner_user_agent'] })
    expect(classify({ ...base, type: 'open', method: 'HEAD' }, rules)).toEqual({ classification: 'human', signals: [] })
    expect(classify({ ...base, type: 'open', headers: { purpose: 'prefetch' }, secondsSinceComposed: 1 }, rules)).toEqual({ classification: 'machine', signals: ['prefetch_header', 'scanner_timing'] })
  })

  it('přehled kampaně: jen počty, lidské zvlášť od strojových otevření a podezřelých kliků', async () => {
    expect(await engagement()).toEqual({ measured: 5, opens: { unique: 1, total: 1, machine: 0 }, clicks: { unique: 1, total: 2, suspected_bot: 3 } })
    const cyril = pixelToken(sentTo('cyril').html)!
    await open(cyril, { ip: '17.58.101.9' })
    expect((await engagement()).opens).toEqual({ unique: 1, total: 1, machine: 1 })
    const body = JSON.stringify((await api.inject({ method: 'GET', url: `/v1/campaigns/${campaignId}`, headers: await auth(['analyst']) })).json())
    expect(body).not.toMatch(/@example\.com|anna|cyril/)
  })

  it('pole zapojení pro segmenty počítají jen lidské události a náhled segmentu je použije', async () => {
    const fields = (await api.inject({ method: 'GET', url: '/v1/segment-fields', headers: await auth(['analyst']) })).json().items as { key: string; type: string; group: string }[]
    expect(fields.filter((f) => ['clicks_30d', 'last_click_at', 'last_open_at'].includes(f.key))).toEqual([
      { key: 'clicks_30d', type: 'number', group: 'engagement', label: null, personal: false },
      { key: 'last_click_at', type: 'datetime', group: 'engagement', label: null, personal: false },
      { key: 'last_open_at', type: 'datetime', group: 'engagement', label: null, personal: false },
    ])
    const preview = async (condition: unknown) => (await api.inject({ method: 'POST', url: '/v1/segment-previews', headers: await auth(['analyst']), payload: { condition } })).json().matching
    expect(await preview({ field: 'clicks_30d', op: 'gte', value: '1' })).toBe(1)
    expect(await preview({ field: 'last_open_at', op: 'is_not_empty' })).toBe(1)
    // Cyril má jen strojová otevření a podezřelé kliky, do polí se nepočítají.
    const values = await env.tx(async (tx) => (await env.registry.ports.segments.values(tx, [{ id: ids.cyril!, emailHash: null }, { id: ids.anna!, emailHash: null }], 'cs-CZ')).values)
    expect(values.get(ids.cyril!)).toMatchObject({ clicks_30d: 0, last_click_at: null, last_open_at: null })
    expect(values.get(ids.anna!)).toMatchObject({ clicks_30d: 2 })
    expect(values.get(ids.anna!)!.last_click_at).toEqual(expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/))
  })

  it('odvolání souhlasu s měřením: události se shrnou a smažou, tokeny už nic nezapíšou, přesměrování funguje', async () => {
    await age('dana', 3600)
    const m = sentTo('dana')
    const [first] = clickTokens(m.html)
    await click(first!)
    await open(pixelToken(m.html)!)
    const before = await engagement()
    expect(before).toMatchObject({ opens: { unique: 2, total: 2 }, clicks: { unique: 2, total: 3 } })
    const w = await api.inject({ method: 'POST', url: `/v1/subscribers/${ids.dana}/consents/mereni/withdraw`, headers: await auth(), payload: { reason: 'Žádost odběratele po telefonu' } })
    expect(w.statusCode, w.body).toBe(200)
    expect(await eventsOf('dana')).toEqual([])
    expect(await messageOf('dana')).toBeUndefined()
    // Počty kampaně zůstanou ze souhrnu bez identifikátorů.
    expect(await engagement()).toEqual(before)
    const r = await click(first!)
    expect(r.statusCode).toBe(302)
    expect(r.headers.location).toBe(TARGET)
    await open(pixelToken(m.html)!)
    expect(await engagement()).toEqual(before)
    expect(await env.metrics.render()).toMatch(/marketing_tracking_skipped_total\{reason="detached",type="click"\} 1/)
  })

  it('výmaz odběratele smaže jeho události měření a zprávy odpojí', async () => {
    await age('emil', 3600)
    const m = sentTo('emil')
    await click(clickTokens(m.html)[1]!)
    expect(await eventsOf('emil')).toHaveLength(1)
    await env.tx((tx) => env.registry.ports.privacy.erase(tx, { requestId: randomUUID(), subscriberIds: [ids.emil!], extraHashes: [], crmRecords: [], crmRecordsDeleted: 0 }))
    expect(await eventsOf('emil')).toEqual([])
    const left = await env.tx((tx) => tx.selectFrom('tracking.messages').select(['subscriber_id', 'summarized_at']).where('ref_id', '=', campaignId).where('subscriber_id', 'is', null).execute())
    expect(left.length).toBeGreaterThanOrEqual(2)
    expect((await click(clickTokens(m.html)[1]!)).headers.location).toBe(BUTTON)
    expect(await eventsOf('emil')).toEqual([])
  })

  it('uchování: po lhůtě událostí se zpráva shrne, po lhůtě odkazů zmizí i cíl a odkaz vede na 410', async () => {
    await age('filip', 3600)
    const m = sentTo('filip')
    await click(clickTokens(m.html)[0]!)
    await open(pixelToken(m.html)!)
    const before = await engagement()
    const msg = (await messageOf('filip'))!
    await policy('tracking_events_retention_days', 30)
    await policy('tracking_link_retention_days', 60)
    await age('filip', 31 * 86_400)
    // Událost po lhůtě se nezapíše, i když odkaz ještě přesměruje.
    expect((await click(clickTokens(m.html)[0]!)).statusCode).toBe(302)
    const job = env.registry.modules.find((x) => x.id === 'tracking')!.jobs![0]!
    await job.run(TENANT)
    const after = await env.tx((tx) => tx.selectFrom('tracking.messages').select(['subscriber_id', 'summarized_at']).where('message_id', '=', msg.message_id).executeTakeFirstOrThrow())
    expect(after.subscriber_id).toBeNull()
    expect(after.summarized_at).not.toBeNull()
    expect(await env.tx((tx) => tx.selectFrom('tracking.events').select('id').where('message_id', '=', msg.message_id).execute())).toEqual([])
    expect(await engagement()).toEqual(before)
    expect((await click(clickTokens(m.html)[0]!)).headers.location).toBe(TARGET)
    await env.tx((tx) => tx.updateTable('tracking.messages').set({ composed_at: new Date(Date.now() - 61 * 86_400_000) }).where('message_id', '=', msg.message_id).execute())
    await job.run(TENANT)
    expect(await env.tx((tx) => tx.selectFrom('tracking.links').select('idx').where('message_id', '=', msg.message_id).execute())).toEqual([])
    const gone = await click(clickTokens(m.html)[0]!)
    expect(gone.statusCode).toBe(410)
    expect(gone.headers.location).toBeUndefined()
    // Souhrn kampaně zůstává i po smazání zprávy.
    expect(await engagement()).toEqual(before)
    await policy('tracking_events_retention_days', 395)
    await policy('tracking_link_retention_days', 730)
  })

  it('archivace účelu měření odpojí odběratele bez jiného souhlasu s měřením přes frontu', async () => {
    await age('anna', 3600)
    expect(await messageOf('anna')).toBeDefined()
    const p = (await api.inject({ method: 'GET', url: `/v1/consent-purposes/${ids['purpose:mereni']}`, headers: await auth() })).json()
    const r = await api.inject({ method: 'PATCH', url: `/v1/consent-purposes/${ids['purpose:mereni']}`, headers: { ...(await auth()), 'if-match': `"${p.version}"` }, payload: { status: 'archived' } })
    expect(r.statusCode, r.body).toBe(200)
    await env.drain()
    expect(await messageOf('anna')).toBeUndefined()
    expect(await eventsOf('anna')).toEqual([])
  })

  it('izolace tenantů: druhý tenant události ani cíle nevidí a metriky nenesou osobní údaje', async () => {
    const other = await env.tx(async (tx) => ({ events: await tx.selectFrom('tracking.events').select('id').execute(), links: await tx.selectFrom('tracking.links').select('idx').execute(), messages: await tx.selectFrom('tracking.messages').select('message_id').execute(), summaries: await tx.selectFrom('tracking.summaries').select('ref_id').execute() }), OTHER_TENANT)
    expect(other).toEqual({ events: [], links: [], messages: [], summaries: [] })
    await expect(env.tx((tx) => tx.insertInto('tracking.messages').values({ tenant_id: TENANT, message_id: randomUUID(), subscriber_id: ids.anna!, kind: 'campaigns.message', ref_id: campaignId, composed_at: new Date(), summarized_at: null }).execute(), OTHER_TENANT)).rejects.toThrow(/row-level security/)
    const metrics = await env.metrics.render()
    expect(metrics).toMatch(/marketing_tracking_events_total\{classification="human",type="click"\} \d+/)
    expect(metrics).toMatch(/marketing_tracking_signals_total\{signal="apple_proxy",type="open"\} \d+/)
    expect(metrics).not.toMatch(/@example\.com|17\.58|198\.51|Mozilla/)
    for (const id of Object.values(ids)) expect(metrics).not.toContain(id)
  })
})
