import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { sql } from 'kysely'
import { DEFAULT_THEME, type TemplateContent } from '@crm/email-templates'
import { createTestEnv, OTHER_TENANT, TENANT, type TestEnv } from './helpers.js'

// Šablony e-mailů (ADR-258 až ADR-263): kontrola, verze a připnutí, uchování, náhled, výběr jazyka, testovací
// odeslání, oprávnění, audit bez obsahu a izolace tenantů.

const FIXTURES = join(import.meta.dirname, 'fixtures')
function expectFixture(name: string, actual: string) {
  const file = join(FIXTURES, name)
  if (process.env.UPDATE_FIXTURES === '1') writeFileSync(file, actual)
  expect(actual).toBe(readFileSync(file, 'utf8'))
}

const content = (over: Partial<TemplateContent> = {}): TemplateContent => ({
  locales: ['cs-CZ', 'en-GB'],
  default_locale: 'cs-CZ',
  subject: { 'cs-CZ': [{ type: 'text', text: 'Novinky pro ' }, { type: 'var', name: 'first_name', fallback: 'vás' }], 'en-GB': [{ type: 'text', text: 'News for ' }, { type: 'var', name: 'first_name', fallback: 'you' }] },
  preheader: { 'cs-CZ': 'Prosincové novinky', 'en-GB': 'December news' },
  theme: { ...DEFAULT_THEME },
  blocks: [
    { id: 'h1', type: 'heading', level: 1, align: 'left', text: { 'cs-CZ': [{ type: 'text', text: 'Dobrý den, ' }, { type: 'var', name: 'first_name' }], 'en-GB': [{ type: 'text', text: 'Hello, ' }, { type: 'var', name: 'first_name' }] } },
    { id: 't1', type: 'text', align: 'left', content: { 'cs-CZ': [{ type: 'paragraph', children: [{ type: 'text', text: 'Více na ' }, { type: 'link', href: 'https://www.example.com/', children: [{ type: 'text', text: 'webu' }] }] }], 'en-GB': [{ type: 'paragraph', children: [{ type: 'text', text: 'More on the ' }, { type: 'link', href: 'https://www.example.com/en', children: [{ type: 'text', text: 'website' }] }] }] } },
    { id: 'f1', type: 'footer' },
  ],
  ...over,
})

describe('šablony e-mailů', () => {
  let env: TestEnv
  let api: FastifyInstance
  const auth = async (roles = ['marketer'], extra: { email?: string | null; emailVerified?: boolean; sub?: string } = {}) => ({ authorization: `Bearer ${await env.token({ roles, ...extra })}` })
  const create = async (c: unknown = content(), name = 'Newsletter') => api.inject({ method: 'POST', url: '/v1/templates', headers: await auth(), payload: { name, content: c } })
  const setIdentity = async () => {
    const r = await api.inject({ method: 'PUT', url: '/v1/settings/sender-identity', headers: { ...(await auth(['admin'])), 'if-match': '"0"' }, payload: { legal_name: 'Example s.r.o.', address: 'Ukázková 1, 110 00 Praha 1', registration: 'IČO 12345678' } })
    expect(r.statusCode).toBe(200)
  }

  beforeAll(async () => {
    env = await createTestEnv()
    api = await env.app('api')
  })
  afterAll(() => env.dispose())

  it('identifikace odesílatele: prázdná, uložení s If-Match a jen správce', async () => {
    const empty = await api.inject({ method: 'GET', url: '/v1/settings/sender-identity', headers: await auth() })
    expect(empty.json()).toEqual({ legal_name: null, address: null, registration: null, version: 0, updated_at: null })
    const denied = await api.inject({ method: 'PUT', url: '/v1/settings/sender-identity', headers: { ...(await auth()), 'if-match': '"0"' }, payload: { legal_name: 'X', address: 'Y', registration: null } })
    expect(denied.statusCode).toBe(403)
    const stale = await api.inject({ method: 'PUT', url: '/v1/settings/sender-identity', headers: { ...(await auth(['admin'])), 'if-match': '"3"' }, payload: { legal_name: 'X', address: 'Y', registration: null } })
    expect(stale.statusCode).toBe(412)
  })

  it('jazyky šablon: jen jazyky s povinnými texty patičky, neúplný balíček se rozhraní nenabízí', async () => {
    const r = await api.inject({ method: 'GET', url: '/v1/template-locales', headers: await auth(['analyst']) })
    expect(r.json().items).toEqual([
      { locale: 'cs-CZ', footer_texts: true },
      { locale: 'en-GB', footer_texts: true },
      { locale: 'en-US', footer_texts: true },
      { locale: 'de-DE', footer_texts: false },
      { locale: 'pl-PL', footer_texts: false },
      { locale: 'es-ES', footer_texts: false },
      { locale: 'it-IT', footer_texts: false },
    ])
    const me = await api.inject({ method: 'GET', url: '/v1/me', headers: { ...(await auth()), 'accept-language': 'en' } })
    expect(me.headers['content-language']).toBeUndefined()
    const problem = await api.inject({ method: 'GET', url: `/v1/templates/${TENANT}`, headers: { ...(await auth()), 'accept-language': 'en-GB' } })
    expect(problem.headers['content-language']).toBe('cs-CZ')
  })

  it('kontrola při uložení vrací 422 s cestou pole', async () => {
    const noFooter = content()
    noFooter.blocks.pop()
    const r1 = await create(noFooter)
    expect(r1.statusCode).toBe(422)
    expect(r1.json().errors).toEqual([{ field: 'content.blocks', message: 'Šablona musí mít patičku s odhlášením a identifikací odesílatele.' }])
    const js = content()
    ;(js.blocks[1] as any).content['cs-CZ'][0].children[1].href = 'javascript:alert(1)'
    expect((await create(js)).json().errors).toEqual([{ field: 'content.blocks.1.content.cs-CZ.0.children.1.href', message: 'Odkaz musí začínat https://, mailto: nebo tel:.' }])
    const de = content({ locales: ['cs-CZ', 'de-DE'] })
    expect((await create(de)).json().errors).toEqual(expect.arrayContaining([{ field: 'content.locales.1', message: expect.stringContaining('de-DE') }]))
    const img = content()
    img.blocks.splice(1, 0, { id: 'i1', type: 'image', src: 'https://img.example.com/a.png', alt: { 'cs-CZ': 'Obrázek', 'en-GB': 'Picture' }, width: 300, align: 'center' })
    expect((await create(img)).json().errors).toEqual([{ field: 'content.blocks.1.src', message: 'Obrázek není z povolené domény. Domény obrázků nastaví správce.' }])
    await env.tx((tx) => tx.insertInto('settings.policies').values({ tenant_id: TENANT, key: 'template_image_hosts', value: JSON.stringify(['img.example.com']), changed_by: null }).execute())
    expect((await create(img, 'S obrázkem')).statusCode).toBe(201)
    const own = content()
    ;(own.blocks[1] as any).content['en-GB'][0].children[1].href = 'https://forms.test/v1/public/unsubscribe'
    expect((await create(own)).json().errors[0].field).toBe('content.blocks.1.content.en-GB.0.children.1.href')
    // Schéma kontraktu odmítne HTML místo stromu bloků.
    const html = await create({ ...content(), blocks: [{ id: 'x', type: 'html', html: '<script>alert(1)</script>' }, { id: 'f1', type: 'footer' }] })
    expect(html.statusCode).toBe(422)
  })

  it('verze: úprava obsahu je nová neměnná verze, připnutá verze se vykreslí beze změny', async () => {
    await setIdentity()
    const created = await create()
    expect(created.statusCode).toBe(201)
    const t = created.json()
    expect(t).toMatchObject({ name: 'Newsletter', current_version: 1, locales: ['cs-CZ', 'en-GB'], version: 1 })
    await env.tx((tx) => env.registry.ports.templates.pin(tx, { templateId: t.id, version: 1, kind: 'campaign', refId: '5c000000-0000-4000-8000-000000000001' }))
    const changed = content()
    ;(changed.blocks[0] as any).text['cs-CZ'][0].text = 'Ahoj, '
    const upd = await api.inject({ method: 'PATCH', url: `/v1/templates/${t.id}`, headers: { ...(await auth()), 'if-match': '"1"' }, payload: { content: changed } })
    expect(upd.statusCode).toBe(200)
    expect(upd.json()).toMatchObject({ current_version: 2, version: 2 })
    expect((await api.inject({ method: 'PATCH', url: `/v1/templates/${t.id}`, headers: { ...(await auth()), 'if-match': '"1"' }, payload: { name: 'X' } })).statusCode).toBe(412)
    const v1 = await api.inject({ method: 'GET', url: `/v1/templates/${t.id}/versions/1`, headers: await auth(['analyst']) })
    expect(v1.json()).toMatchObject({ version: 1, current: false, pinned: true })
    expect(v1.json().content.blocks[0].text['cs-CZ'][0].text).toBe('Dobrý den, ')
    const list = await api.inject({ method: 'GET', url: `/v1/templates/${t.id}/versions`, headers: await auth() })
    expect(list.json().items.map((v: { version: number; current: boolean; pinned: boolean }) => [v.version, v.current, v.pinned])).toEqual([
      [2, true, false],
      [1, false, true],
    ])
    // Kampaň s připnutou verzí 1 dostane původní text i po změně šablony (snapshot, ADR-261).
    const rendered = await env.tx((tx) => env.registry.ports.templates.render(tx, { templateId: t.id, version: 1, recipient: { locale: 'cs', data: { first_name: 'Petr' } }, links: { unsubscribe: 'https://forms.test/v1/public/unsubscribe?token=v1.a.b.c', preferences: 'https://forms.test/v1/public/preferences?token=v1.a.b.c' } }))
    expect(rendered.locale).toBe('cs-CZ')
    expect(rendered.html).toContain('Dobrý den, Petr')
    expect(rendered.html).toContain('href="https://forms.test/v1/public/unsubscribe?token=v1.a.b.c"')
    // Obsah verze nejde změnit ani aplikační rolí.
    await expect(env.tx((tx) => tx.updateTable('templates.template_versions').set({ locales: ['xx'] }).execute())).rejects.toThrow(/permission denied/)
    // Audit bez obsahu šablony, jen názvy polí a číslo verze.
    const audit = await env.tx((tx) => tx.selectFrom('audit.log').select(['action', 'changed_fields']).where('entity_id', '=', t.id).orderBy('created_at').execute())
    expect(audit).toEqual([
      { action: 'templates.created', changed_fields: ['name', 'content'] },
      { action: 'templates.version_created', changed_fields: ['content', 'version:2'] },
    ])
  })

  it('uchování verzí smaže starou nepřipnutou verzi, platnou a připnutou nechá', async () => {
    const t = (await create(content(), 'Uchování')).json()
    let version = 1
    for (let i = 0; i < 3; i++) {
      const r = await api.inject({ method: 'PATCH', url: `/v1/templates/${t.id}`, headers: { ...(await auth()), 'if-match': `"${version}"` }, payload: { content: content({ preheader: { 'cs-CZ': `Verze ${i + 2}`, 'en-GB': `Version ${i + 2}` } }) } })
      version = r.json().version
    }
    await env.tx((tx) => env.registry.ports.templates.pin(tx, { templateId: t.id, version: 2, kind: 'campaign', refId: '5c000000-0000-4000-8000-000000000002' }))
    await env.admin.query(`UPDATE templates.template_versions SET created_at = now() - interval '400 days' WHERE template_id = $1`, [t.id])
    await env.scheduler().runDue()
    const left = await env.tx((tx) => tx.selectFrom('templates.template_versions').select('version').where('template_id', '=', t.id).orderBy('version').execute())
    expect(left.map((v) => v.version)).toEqual([2, 4])
    const audit = await env.tx((tx) => tx.selectFrom('audit.log').select(['actor_type', 'changed_fields']).where('action', '=', 'templates.versions_pruned').where('entity_id', '=', t.id).execute())
    expect(audit).toEqual([{ actor_type: 'system', changed_fields: ['1', '3'] }])
    // Připnutou verzi chrání i databáze.
    await expect(env.tx((tx) => tx.deleteFrom('templates.template_versions').where('template_id', '=', t.id).where('version', '=', 2).execute())).rejects.toThrow(/foreign key/)
  })

  it('náhled s ukázkovými daty odpovídá očekávanému výstupu a odkazy patičky nic neodhlásí', async () => {
    const r = await api.inject({ method: 'POST', url: '/v1/template-previews', headers: await auth(['analyst']), payload: { content: content(), locale: 'en-GB' } })
    expect(r.statusCode).toBe(200)
    const p = r.json()
    expect(p).toMatchObject({ locale: 'en-GB', subject: 'News for Jane', preheader: 'December news', warnings: [] })
    expectFixture('preview.en-GB.html', p.html)
    expectFixture('preview.en-GB.txt', p.text)
    expect(p.html).toContain('This is a commercial communication. Sender: Example s.r.o.')
    expect(p.html).not.toMatch(/token=/)
    const bad = await api.inject({ method: 'POST', url: '/v1/template-previews', headers: await auth(), payload: { content: content(), locale: 'pl-PL' } })
    expect(bad.json().errors).toEqual([{ field: 'locale', message: 'Šablona tento jazyk nemá.' }])
  })

  it('náhled s daty odběratele jen s oprávněním, v jeho jazyce a s auditem', async () => {
    const sub = await env.tx((tx) => tx.insertInto('audience.subscribers').values({ tenant_id: TENANT, email: 'anna@example.com', email_hash: Buffer.alloc(32, 7), first_name: '<b>Anna</b>', last_name: null, locale: 'en-US', source: 'form', crm_contact_id: null, crm_lead_id: null, confirmed_at: null, erased_at: null }).returning('id').executeTakeFirstOrThrow())
    const denied = await api.inject({ method: 'POST', url: '/v1/template-previews/subscriber', headers: await auth(['analyst']), payload: { content: content(), subscriber_id: sub.id } })
    expect(denied.statusCode).toBe(403)
    const r = await api.inject({ method: 'POST', url: '/v1/template-previews/subscriber', headers: await auth(['marketer']), payload: { content: content(), subscriber_id: sub.id } })
    expect(r.statusCode).toBe(200)
    expect(r.json().locale).toBe('en-GB')
    expect(r.json().subject).toBe('News for <b>Anna</b>')
    expect(r.json().html).toContain('Hello, &lt;b&gt;Anna&lt;/b&gt;')
    const audit = await env.tx((tx) => tx.selectFrom('audit.log').select(['action', 'entity_type', 'entity_id', 'outcome']).where('action', 'in', ['templates.previewed_personal', 'permission.denied']).where('entity_id', 'in', ['previewTemplateForSubscriber', sub.id]).orderBy('created_at').execute())
    expect(audit).toEqual([
      { action: 'permission.denied', entity_type: 'operation', entity_id: 'previewTemplateForSubscriber', outcome: 'denied' },
      { action: 'templates.previewed_personal', entity_type: 'subscriber', entity_id: sub.id, outcome: 'success' },
    ])
    // Proměnná bez hodnoty a bez výchozí hodnoty je upozornění.
    const noName = await env.tx((tx) => tx.insertInto('audience.subscribers').values({ tenant_id: TENANT, email: 'bez@example.com', email_hash: Buffer.alloc(32, 8), first_name: null, last_name: null, locale: 'cs-CZ', source: 'form', crm_contact_id: null, crm_lead_id: null, confirmed_at: null, erased_at: null }).returning('id').executeTakeFirstOrThrow())
    const w = await api.inject({ method: 'POST', url: '/v1/template-previews/subscriber', headers: await auth(), payload: { content: content(), subscriber_id: noName.id } })
    expect(w.json().warnings).toEqual([{ path: 'content.blocks.0.text.cs-CZ.1', code: 'variable_empty', message: 'Proměnná nemá hodnotu ani výchozí hodnotu, v e-mailu bude prázdná.' }])
    await env.tx((tx) => tx.updateTable('audience.subscribers').set({ status: 'erased', email: null, email_hash: null }).where('id', '=', noName.id).execute())
    expect((await api.inject({ method: 'POST', url: '/v1/template-previews/subscriber', headers: await auth(), payload: { content: content(), subscriber_id: noName.id } })).statusCode).toBe(404)
  })

  it('testovací odeslání jen na ověřenou adresu přihlášeného přes port poskytovatele', async () => {
    const t = (await create(content(), 'Test')).json()
    expect((await api.inject({ method: 'POST', url: `/v1/templates/${t.id}/test-sends`, headers: await auth(['analyst']), payload: { locale: 'cs-CZ' } })).statusCode).toBe(403)
    const unverified = await api.inject({ method: 'POST', url: `/v1/templates/${t.id}/test-sends`, headers: await auth(['marketer'], { emailVerified: false }), payload: { locale: 'cs-CZ' } })
    expect(unverified.statusCode).toBe(409)
    expect(unverified.json().detail).toBe('Váš účet nemá ověřenou e-mailovou adresu, testovací zprávu není kam poslat.')
    // Příjemce v požadavku není, kontrakt ho odmítne.
    expect((await api.inject({ method: 'POST', url: `/v1/templates/${t.id}/test-sends`, headers: await auth(), payload: { locale: 'cs-CZ', to: 'cizi@example.com' } })).statusCode).toBe(422)
    const r = await api.inject({ method: 'POST', url: `/v1/templates/${t.id}/test-sends`, headers: await auth(), payload: { locale: 'en-GB' } })
    expect(r.statusCode).toBe(202)
    expect(r.json()).toMatchObject({ status: 'queued', recipient: 'marie.marketingova@example.cz', version: 1, locale: 'en-GB' })
    const before = env.transport.sent.length
    await env.drain()
    const sent = env.transport.sent.slice(before)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ to: 'marie.marketingova@example.cz', from: 'Novinky <novinky@news.example.cz>', stream: 'bulk', subject: '[Test] News for Jane', headers: {} })
    expect(sent[0]!.html).toContain('Manage subscription')
    const row = await env.tx((tx) => tx.selectFrom('templates.test_sends').select(['status', 'recipient']).where('id', '=', r.json().id).executeTakeFirstOrThrow())
    expect(row).toEqual({ status: 'sent', recipient: null })
    expect(await env.tx((tx) => tx.selectFrom('templates.version_pins').select('ref_id').where('kind', '=', 'test_send').execute())).toEqual([])
  })

  it('testovací odeslání má denní strop podle politiky a potlačená adresa nic nedostane', async () => {
    const t = (await create(content(), 'Strop')).json()
    await env.tx((tx) => tx.insertInto('settings.policies').values({ tenant_id: TENANT, key: 'template_test_sends_per_user_per_day', value: '1', changed_by: null }).execute())
    const sub = '0b000000-0000-4000-8000-0000000000ff'
    const first = await api.inject({ method: 'POST', url: `/v1/templates/${t.id}/test-sends`, headers: await auth(['marketer'], { sub, email: 'potlacena@example.cz' }), payload: { locale: 'cs-CZ' } })
    expect(first.statusCode).toBe(202)
    const second = await api.inject({ method: 'POST', url: `/v1/templates/${t.id}/test-sends`, headers: await auth(['marketer'], { sub, email: 'potlacena@example.cz' }), payload: { locale: 'cs-CZ' } })
    expect(second.statusCode).toBe(429)
    expect(Number(second.headers['retry-after'])).toBeGreaterThanOrEqual(60)
    await env.tx((tx) => env.registry.ports.delivery.suppress(tx, env.keys.emailHash(TENANT, 'potlacena@example.cz'), 'manual', null))
    const before = env.transport.sent.length
    await env.drain()
    expect(env.transport.sent.length).toBe(before)
    expect(await env.tx((tx) => tx.selectFrom('templates.test_sends').select(['status', 'skip_reason', 'recipient']).where('id', '=', first.json().id).executeTakeFirstOrThrow())).toEqual({ status: 'skipped', skip_reason: 'suppressed', recipient: null })
  })

  it('jiný tenant šablonu nevidí', async () => {
    const t = (await create(content(), 'Izolace')).json()
    const other = await api.inject({ method: 'GET', url: `/v1/templates/${t.id}`, headers: { authorization: `Bearer ${await env.token({ roles: ['admin'], issuer: 'https://auth.test/realms/druhy' })}` } })
    // Vydavatel druhého tenanta nemá v testu ověřovací klíče, proto se izolace ověří i přímo v databázi.
    expect([401, 404]).toContain(other.statusCode)
    expect(await env.tx((tx) => tx.selectFrom('templates.templates').select('id').execute(), OTHER_TENANT)).toEqual([])
    expect(await env.tx((tx) => tx.selectFrom('templates.template_versions').select('version').execute(), OTHER_TENANT)).toEqual([])
    const count = await sql<{ n: number }>`SELECT count(*)::int AS n FROM templates.templates`.execute(env.db)
    expect(count.rows[0]!.n).toBe(0)
  })
})

describe('konfigurace a jazyky šablon', () => {
  it('adresy odesílatele: obchodní je volitelná, neznámý klíč nebo cizí tvar zastaví start', async () => {
    const { parseSenders } = await import('../src/platform/config.js')
    expect(parseSenders({ [TENANT]: { transactional: 'A <a@info.example.cz>', bulk: 'B <b@news.example.cz>' } }).get(TENANT)).toEqual({ transactional: 'A <a@info.example.cz>', bulk: 'B <b@news.example.cz>' })
    expect(parseSenders({ [TENANT]: { transactional: 'A <a@info.example.cz>' } }).get(TENANT)).toEqual({ transactional: 'A <a@info.example.cz>' })
    expect(() => parseSenders({ [TENANT]: { transactional: 'A', marketing: 'B' } })).toThrow(/neznámá adresa/)
    expect(() => parseSenders({ x: { transactional: 'A' } })).toThrow(/není id tenanta/)
  })

  it('neúplný balíček jazyka slouží jen pro povinné texty patičky, rozhraní ho nenabízí', async () => {
    const { createLocalization } = await import('../src/platform/i18n.js')
    const { messages } = await import('./helpers.js')
    const l = createLocalization(messages)
    expect(l.available).toEqual(['cs-CZ'])
    expect(l.negotiate('en-GB')).toBe('cs-CZ')
    expect(l.bundle('en')).toBeNull()
    expect(l.own('en-US')?.code).toBe('en')
    expect(l.own('de-DE')).toBeNull()
    expect(l.own('cs')?.code).toBe('cs-CZ')
  })
})
