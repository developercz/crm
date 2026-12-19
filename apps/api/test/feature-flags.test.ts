import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readSettingsVersion } from '../src/platform/settings-version.js'
import { LOCKED_MODULES } from '../src/platform/features.js'
import { contract, createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL

describe.skipIf(!DATABASE_URL)('nastavení feature flagů (ADR-137)', () => {
  let t: TestApp
  const auth: Record<string, string> = {}
  const req = (method: string, url: string, who: string, payload?: object, ifMatch?: string) =>
    t.app.inject({
      method: method as 'PUT',
      url,
      headers: { authorization: auth[who]!, ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) },
      ...(payload ? { payload } : {}),
    })
  const put = (key: string, payload: object, ifMatch?: string, who = 'admin') => req('PUT', `/v1/settings/features/${key}`, who, payload, ifMatch)

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    auth.admin = `Bearer ${await t.token(randomUUID(), ['admin'])}`
    auth.sales = `Bearer ${await t.token(randomUUID(), ['sales'])}`
  })
  afterAll(async () => {
    await t?.close()
  })

  it('výpis vidí každý přihlášený, moduly s výchozí hodnotou a funkce z katalogu', async () => {
    expect((await t.app.inject({ method: 'GET', url: '/v1/settings/features' })).statusCode).toBe(401)
    const res = await req('GET', '/v1/settings/features', 'sales')
    expect(res.statusCode).toBe(200)
    const items = res.json().items as { key: string; kind: string; enabled: boolean; locked: boolean; version: number; changed_by: string | null }[]
    for (const i of items) expect(contract.validateSchema('FeatureFlag', i)).toEqual([])
    const keys = items.map((i) => i.key)
    expect(keys.filter((k) => k.startsWith('module.'))).toEqual([...keys.filter((k) => k.startsWith('module.'))].sort())
    expect(keys.at(-1)).toBe('feature.margin_rules')
    expect(items.find((i) => i.key === 'feature.margin_rules')).toMatchObject({ kind: 'feature', module_id: 'processes', enabled: false, default_enabled: false, locked: false, version: 0, changed_by: null })
    expect(items.find((i) => i.key === 'module.tasks')).toMatchObject({ kind: 'module', enabled: true, locked: false })
    expect(items.filter((i) => i.locked).map((i) => i.key.slice('module.'.length)).sort()).toEqual([...LOCKED_MODULES].sort())
  })

  it('nevypnutelné moduly vrací 422 a nic nezapíšou', async () => {
    for (const id of LOCKED_MODULES) {
      const res = await put(`module.${id}`, { enabled: false, reason: 'pokus' })
      expect(res.statusCode, id).toBe(422)
      expect(res.json().errors[0].field).toBe('key')
    }
    expect(await t.db.selectFrom('platform.feature_flags').selectAll().execute()).toEqual([])
  })

  it('ověří důvod, oprávnění, klíč a verzi', async () => {
    expect((await put('module.tasks', { enabled: false })).statusCode).toBe(422)
    expect((await put('module.tasks', { enabled: false, reason: '' })).statusCode).toBe(422)
    expect((await put('module.tasks', { enabled: false, reason: 'údržba' }, undefined, 'sales')).statusCode).toBe(403)
    expect((await put('module.neexistuje', { enabled: false, reason: 'údržba' })).statusCode).toBe(404)
    expect((await put('feature.neexistuje', { enabled: true, reason: 'údržba' })).statusCode).toBe(404)
    expect((await put('Module.tasks', { enabled: false, reason: 'údržba' })).statusCode).toBe(422)

    const before = Number(await readSettingsVersion(t.db))
    const first = await put('module.tasks', { enabled: false, reason: 'údržba' })
    expect(first.statusCode).toBe(200)
    expect(contract.validateSchema('FeatureFlag', first.json())).toEqual([])
    expect(first.json()).toMatchObject({ key: 'module.tasks', enabled: false, version: 1 })
    expect(first.headers.etag).toBe('"1"')
    expect(Number(await readSettingsVersion(t.db))).toBe(before + 1)

    expect((await put('module.tasks', { enabled: true, reason: 'konec údržby' })).statusCode).toBe(428)
    expect((await put('module.tasks', { enabled: true, reason: 'konec údržby' }, '"7"')).statusCode).toBe(412)
    const back = await put('module.tasks', { enabled: true, reason: 'konec údržby' }, '"1"')
    expect(back.statusCode).toBe(200)
    expect(back.json()).toMatchObject({ enabled: true, version: 2 })

    // Stejná hodnota nic nemění, verze nastavení ani událost nevznikne.
    const same = await put('module.tasks', { enabled: true, reason: 'nic' }, '"2"')
    expect(same.json().version).toBe(2)
    expect(Number(await readSettingsVersion(t.db))).toBe(before + 2)

    const events = await t.db.selectFrom('platform.outbox').select(['aggregate_id', 'aggregate_version', 'data']).where('type', '=', 'settings.feature_flag_changed').orderBy('aggregate_version').execute()
    expect(events.map((e) => e.aggregate_id)).toEqual(['6f1c2a00-0000-4000-8000-000000000003', '6f1c2a00-0000-4000-8000-000000000003'])
    expect(events.map((e) => e.data)).toEqual([
      { key: 'module.tasks', kind: 'module', enabled: false, settings_version: before + 1 },
      { key: 'module.tasks', kind: 'module', enabled: true, settings_version: before + 2 },
    ])
    expect(events.map((e) => e.aggregate_version)).toEqual([before + 1, before + 2])
    const audit = await t.db.selectFrom('platform.audit_events').select(['entity_type', 'entity_id', 'reason', 'changed_fields']).where('action', '=', 'settings.feature_flag_changed').orderBy('id').execute()
    expect(audit).toEqual([
      { entity_type: 'feature_flag', entity_id: 'module.tasks', reason: 'údržba', changed_fields: ['enabled'] },
      { entity_type: 'feature_flag', entity_id: 'module.tasks', reason: 'konec údržby', changed_fields: ['enabled'] },
    ])
  })

  it('funkční flag se zapne a projeví se ve výpisu se jménem autora změny', async () => {
    const res = await put('feature.margin_rules', { enabled: true, reason: 'nákupní ceny z ERP běží' })
    expect(res.statusCode).toBe(200)
    const flag = (await req('GET', '/v1/settings/features', 'sales')).json().items.find((i: { key: string }) => i.key === 'feature.margin_rules')
    expect(flag).toMatchObject({ enabled: true, version: 1 })
    expect(flag.changed_by).toEqual(expect.any(String))
    expect(await t.features.featureEnabled('margin_rules')).toBe(true)
    await put('feature.margin_rules', { enabled: false, reason: 'zpět' }, '"1"')
  })
})

describe.skipIf(!DATABASE_URL)('vypnutý modul vrací 503 module-disabled (ADR-137)', () => {
  let t: TestApp
  let admin: string
  let sales: string
  let bi: string
  const flag = (key: string, enabled: boolean, ifMatch?: string) =>
    t.app.inject({ method: 'PUT', url: `/v1/settings/features/${key}`, headers: { authorization: admin, ...(ifMatch ? { 'if-match': ifMatch } : {}) }, payload: { enabled, reason: 'test' } })

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    admin = `Bearer ${await t.token(randomUUID(), ['admin'])}`
    sales = `Bearer ${await t.token(randomUUID(), ['sales'])}`
    bi = `Bearer ${await t.token(randomUUID(), ['bi'])}`
  })
  afterAll(async () => {
    await t?.close()
  })

  it('čtení i zápis vrací 503, 401 a 403 mají přednost, klíč idempotence se nerezervuje', async () => {
    expect((await flag('module.tasks', false)).statusCode).toBe(200)
    const list = await t.app.inject({ method: 'GET', url: '/v1/tasks', headers: { authorization: sales } })
    expect(list.statusCode).toBe(503)
    expect(list.headers['content-type']).toContain('application/problem+json')
    expect(list.json()).toMatchObject({ type: 'https://crm.example.cz/problems/module-disabled', status: 503, title: 'Modul je vypnutý' })
    expect(list.json().detail).toContain('tasks')

    // Nepřihlášený dostane 401 a uživatel bez oprávnění 403, stav modulu se nedozví.
    expect((await t.app.inject({ method: 'GET', url: '/v1/tasks' })).statusCode).toBe(401)
    expect((await t.app.inject({ method: 'GET', url: '/v1/tasks', headers: { authorization: bi } })).statusCode).toBe(403)

    const key = randomUUID()
    const create = () =>
      t.app.inject({ method: 'POST', url: '/v1/tasks', headers: { authorization: sales, 'idempotency-key': key }, payload: { title: 'Zavolat', due_at: '2027-01-10T09:00:00Z' } })
    expect((await create()).statusCode).toBe(503)
    expect(await t.db.selectFrom('platform.idempotency_keys').select('key').where('key', '=', key).execute()).toEqual([])

    // Ostatní moduly běží dál.
    expect((await t.app.inject({ method: 'GET', url: '/v1/accounts', headers: { authorization: sales } })).statusCode).toBe(200)

    expect((await flag('module.tasks', true, '"1"')).statusCode).toBe(200)
    const again = await create()
    expect(again.statusCode).toBe(201)
    expect(again.headers['idempotent-replayed']).toBeUndefined()
  })
})
