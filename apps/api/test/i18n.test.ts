import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { contract, createTestApp, type TestApp } from './helpers.js'
import { checkMessage } from '../src/platform/messages.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const ADMIN = randomUUID()
const SALES = randomUUID()

describe('ICU zprávy (ADR-96)', () => {
  it('kontrola syntaxe a proměnných', () => {
    const src = '{count, plural, one {# záznam} other {# záznamů}} pro {name}'
    expect(checkMessage(src, '{count, plural, one {# record} other {# records}} for {name}')).toEqual([])
    expect(checkMessage(src, '{count} records')).toEqual([{ key: 'api.i18n.missing_variables', params: { variables: ['name'] } }])
    expect(checkMessage('Ahoj {name}', 'Hi {user}').map((m) => m.key)).toEqual(['api.i18n.missing_variables', 'api.i18n.unknown_variables'])
    expect(checkMessage('Ahoj', 'Hi {')[0]!.key).toBe('api.i18n.icu_syntax')
    expect(checkMessage('<b>Pozor</b>', 'Warning')).toEqual([{ key: 'api.i18n.missing_variables', params: { variables: ['<b>'] } }])
  })
})

describe.skipIf(!DATABASE_URL)('jazykové verze, texty UI, nastavení uživatele, uživatelé a audit (ADR-90, ADR-96, ADR-108)', () => {
  let t: TestApp
  const auth: Record<string, string> = {}
  const req = (method: string, url: string, who: string, payload?: object, ifMatch?: string) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: auth[who]!, ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) },
      ...(payload ? { payload } : {}),
    })

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    auth.admin = `Bearer ${await t.token(ADMIN, ['admin'], { name: 'Adéla Správcová' })}`
    auth.sales = `Bearer ${await t.token(SALES, ['sales'], { name: 'Petr Obchodník' })}`
    for (const who of ['admin', 'sales']) await req('GET', '/v1/users/me', who)
  })
  afterAll(async () => {
    await t?.close()
  })

  it('výchozí jazyk firmy je zapnutý, nelze ho vypnout a nemá fallback', async () => {
    const list = (await req('GET', '/v1/settings/locales', 'sales')).json()
    expect(list.items).toHaveLength(1)
    const cs = list.items[0]
    expect(contract.validateSchema('Locale', cs)).toEqual([])
    expect(cs).toMatchObject({ code: 'cs-CZ', enabled: true, fallback: null, coverage: 1 })
    expect((await req('PATCH', '/v1/settings/locales/cs-CZ', 'admin', { enabled: false }, `"${cs.version}"`)).statusCode).toBe(409)
    expect((await req('PATCH', '/v1/settings/locales/cs-CZ', 'admin', { fallback: 'cs-CZ' }, `"${cs.version}"`)).statusCode).toBe(422)
  })

  it('nový jazyk: vznikne vypnutý, překlad s kontrolou ICU, zapnutí a volba uživatelem', async () => {
    expect((await req('POST', '/v1/settings/locales', 'sales', { code: 'en', name: 'English' })).statusCode).toBe(403)
    const created = await req('POST', '/v1/settings/locales', 'admin', { code: 'en', name: 'English' })
    expect(created.statusCode).toBe(201)
    const en = created.json()
    expect(en).toMatchObject({ code: 'en', enabled: false, fallback: 'cs-CZ', coverage: 0, messages_version: 0 })
    expect((await req('POST', '/v1/settings/locales', 'admin', { code: 'en', name: 'English' })).statusCode).toBe(409)
    expect((await req('POST', '/v1/settings/locales', 'admin', { code: 'de', name: 'Deutsch', fallback: 'fr' })).statusCode).toBe(422)

    // Vypnutý jazyk vidí jen správa jazyků.
    expect((await req('GET', '/v1/settings/locales?include_disabled=true', 'sales')).json().items.map((l: { code: string }) => l.code)).toEqual(['cs-CZ'])
    expect((await req('GET', '/v1/settings/locales?include_disabled=true', 'admin')).json().items.map((l: { code: string }) => l.code)).toEqual(['cs-CZ', 'en'])
    expect((await req('GET', '/v1/i18n/messages/en', 'sales')).statusCode).toBe(404)

    const bundle = (await req('GET', '/v1/i18n/messages/en?resolved=false', 'admin')).json()
    expect(contract.validateSchema('MessageBundle', bundle)).toEqual([])
    expect(bundle.messages).toEqual({})
    expect(bundle.missing_keys).toContain('nav.accounts')

    const put = (messages: object, v: number) => req('PUT', '/v1/i18n/messages/en', 'admin', { messages }, `"${v}"`)
    const bad = await put({ 'nav.accounts': 'Accounts', 'user.greeting': 'Hello {user}', 'nav.unknown': 'x' }, 0)
    expect(bad.statusCode).toBe(422)
    expect(bad.json().errors.map((e: { field: string }) => e.field).sort()).toEqual(['messages.nav.unknown', 'messages.user.greeting', 'messages.user.greeting'])
    expect((await put({ 'nav.accounts': 'Accounts' }, 5)).statusCode).toBe(412)
    const ok = await put({ 'nav.accounts': 'Accounts', 'user.greeting': 'Hello, {name}', 'common.records_count': '{count, plural, one {# record} other {# records}}' }, 0)
    expect(ok.statusCode).toBe(200)
    expect(ok.json()).toMatchObject({ locale: 'en', version: 1 })
    expect((await req('PUT', '/v1/i18n/messages/cs-CZ', 'admin', { messages: {} }, '"0"')).statusCode).toBe(409)

    // Zapnutí a výsledné texty s doplněním z fallbacku.
    const current = (await req('GET', '/v1/settings/locales?include_disabled=true', 'admin')).json().items.find((l: { code: string }) => l.code === 'en')
    expect(current.coverage).toBeGreaterThan(0)
    const enabled = await req('PATCH', '/v1/settings/locales/en', 'admin', { enabled: true }, `"${current.version}"`)
    expect(enabled.statusCode).toBe(200)
    const resolved = await req('GET', '/v1/i18n/messages/en', 'sales')
    expect(resolved.statusCode).toBe(200)
    expect(resolved.json().messages).toMatchObject({ 'nav.accounts': 'Accounts', 'nav.contacts': 'Kontakty' })
    expect(resolved.json().missing_keys).toEqual([])
    expect(resolved.headers.etag).toMatch(/^"[A-Za-z0-9_-]{22}"$/)

    const types = (await t.db.selectFrom('platform.outbox').select('data').where('type', '=', 'settings.locale_changed').where('aggregate_id', '=', en.id).execute()).map((e) => (e.data as { change: string }).change)
    expect(types).toEqual(['created', 'messages_updated', 'updated'])

    // Uživatel si zvolí jazyk, projeví se v /users/me.
    const prefs = await req('GET', '/v1/users/me/preferences', 'sales')
    expect(prefs.json()).toEqual({ locale: null, time_zone: null, version: 1 })
    expect((await req('PUT', '/v1/users/me/preferences', 'sales', { locale: 'fr' }, '"1"')).statusCode).toBe(422)
    const set = await req('PUT', '/v1/users/me/preferences', 'sales', { locale: 'en' }, '"1"')
    expect(set.statusCode).toBe(200)
    expect(set.json()).toEqual({ locale: 'en', time_zone: null, version: 2 })
    expect((await req('GET', '/v1/users/me', 'sales')).json()).toMatchObject({ locale: 'en', effective_locale: 'en' })

    // Vypnutý jazyk nahradí výchozí jazyk firmy.
    const v = (await req('GET', '/v1/settings/locales?include_disabled=true', 'admin')).json().items.find((l: { code: string }) => l.code === 'en').version
    await req('PATCH', '/v1/settings/locales/en', 'admin', { enabled: false }, `"${v}"`)
    expect((await req('GET', '/v1/users/me', 'sales')).json()).toMatchObject({ locale: 'en', effective_locale: 'cs-CZ' })
  })

  it('chybové texty API v jazyce uživatele, bez přihlášení podle Accept-Language (ADR-110)', async () => {
    const sk = (await req('POST', '/v1/settings/locales', 'admin', { code: 'sk', name: 'Slovenčina' })).json()
    const put = await req('PUT', '/v1/i18n/messages/sk', 'admin', { messages: { 'api.problem.not_found': 'Záznam neexistuje', 'api.problem.unauthorized': 'Chýbajúci alebo neplatný token', 'api.schema.max_length': 'môže mať najviac {limit} znakov' } }, '"0"')
    expect(put.statusCode).toBe(200)
    await req('PATCH', '/v1/settings/locales/sk', 'admin', { enabled: true }, `"${sk.version + 1}"`)
    const prefs = (await req('GET', '/v1/users/me/preferences', 'admin')).json()
    expect((await req('PUT', '/v1/users/me/preferences', 'admin', { locale: 'sk' }, `"${prefs.version}"`)).statusCode).toBe(200)

    const notFound = await req('GET', `/v1/contacts/${randomUUID()}`, 'admin')
    expect(notFound.statusCode).toBe(404)
    expect(notFound.headers['content-language']).toBe('sk')
    expect(notFound.json()).toMatchObject({ type: 'https://crm.example.cz/problems/not-found', title: 'Záznam neexistuje' })

    // Chybějící překlad se vezme z fallbacku, parametry se dosadí.
    const invalid = await req('POST', '/v1/accounts', 'admin', { name: 'x'.repeat(500), owner_id: ADMIN })
    expect(invalid.statusCode).toBe(422)
    expect(invalid.json().title).toBe('Neplatný požadavek')
    expect(invalid.json().errors).toContainEqual({ field: 'name', message: 'môže mať najviac 200 znakov' })

    const anonymous = (lang: string) => t.app.inject({ method: 'GET', url: '/v1/users/me', headers: { 'accept-language': lang } })
    const skAnon = await anonymous('fr;q=0.9, sk-SK;q=0.8')
    expect(skAnon.statusCode).toBe(401)
    expect(skAnon.headers['content-language']).toBe('sk')
    expect(skAnon.json().title).toBe('Chýbajúci alebo neplatný token')
    const fallback = await anonymous('fr')
    expect(fallback.headers['content-language']).toBe('cs-CZ')
    expect(fallback.json().title).toBe('Chybějící nebo neplatný token')
  })

  it('výchozí jazyk firmy musí být zapnutý jazyk', async () => {
    const policies = await req('GET', '/v1/settings/policies', 'admin')
    const res = await req('PATCH', '/v1/settings/policies', 'admin', { values: { default_locale: 'en' }, reason: 'test' }, policies.headers.etag as string)
    expect(res.statusCode).toBe(422)
  })

  it('seznam uživatelů s rolemi, oprávněními a jazykem', async () => {
    const res = await req('GET', '/v1/users', 'sales')
    expect(res.statusCode).toBe(200)
    const items = res.json().items
    for (const u of items) expect(contract.validateSchema('User', u)).toEqual([])
    const sales = items.find((u: { id: string }) => u.id === SALES)
    expect(sales).toMatchObject({ display_name: 'Petr Obchodník', roles: ['sales'], locale: 'en' })
    expect(sales.permissions).toContain('crm:leads:read')
  })

  it('audit vidí jen admin, filtruje, stránkuje a čtení se zapíše', async () => {
    expect((await req('GET', '/v1/audit?limit=10', 'sales')).statusCode).toBe(403)
    const page1 = await req('GET', '/v1/audit?limit=2&entity_type=locale', 'admin')
    expect(page1.statusCode).toBe(200)
    const body = page1.json()
    expect(body.items).toHaveLength(2)
    for (const a of body.items) expect(contract.validateSchema('AuditEvent', a)).toEqual([])
    expect(body.items.every((a: { entity_type: string }) => a.entity_type === 'locale')).toBe(true)
    const page2 = (await req('GET', `/v1/audit?limit=2&entity_type=locale&cursor=${body.next_cursor}`, 'admin')).json()
    expect(page2.items.length).toBeGreaterThan(0)
    expect(page2.items.map((a: { id: number }) => a.id).some((id: number) => body.items.some((b: { id: number }) => b.id === id))).toBe(false)
    const reads = await t.db.selectFrom('platform.audit_events').select(['action', 'changed_fields']).where('action', '=', 'audit.read').where('actor_id', '=', ADMIN).execute()
    expect(reads.length).toBeGreaterThanOrEqual(2)
    expect(reads[0]!.changed_fields).toEqual(['entity_type'])
  })
})
