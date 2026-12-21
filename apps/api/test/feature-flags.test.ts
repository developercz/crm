import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readSettingsVersion } from '../src/platform/settings-version.js'
import { LOCKED_MODULES } from '../src/platform/features.js'
import { sql } from 'kysely'
import { OutboxRelay, type ModuleHandler } from '../src/platform/events.js'
import type { ModuleDefinition } from '../src/platform/modules.js'
import type { OwnTransactionJob } from '../src/platform/scheduler.js'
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

  // Příklad listového modulu bez závislých modulů je import, tasks a activities mají závislý import (ADR-155).
  it('ověří důvod, oprávnění, klíč a verzi', async () => {
    expect((await put('module.import', { enabled: false })).statusCode).toBe(422)
    expect((await put('module.import', { enabled: false, reason: '' })).statusCode).toBe(422)
    expect((await put('module.import', { enabled: false, reason: 'údržba' }, undefined, 'sales')).statusCode).toBe(403)
    expect((await put('module.neexistuje', { enabled: false, reason: 'údržba' })).statusCode).toBe(404)
    expect((await put('feature.neexistuje', { enabled: true, reason: 'údržba' })).statusCode).toBe(404)
    expect((await put('Module.import', { enabled: false, reason: 'údržba' })).statusCode).toBe(422)

    const before = Number(await readSettingsVersion(t.db))
    const first = await put('module.import', { enabled: false, reason: 'údržba' })
    expect(first.statusCode).toBe(200)
    expect(contract.validateSchema('FeatureFlag', first.json())).toEqual([])
    expect(first.json()).toMatchObject({ key: 'module.import', enabled: false, version: 1 })
    expect(first.headers.etag).toBe('"1"')
    expect(Number(await readSettingsVersion(t.db))).toBe(before + 1)

    expect((await put('module.import', { enabled: true, reason: 'konec údržby' })).statusCode).toBe(428)
    expect((await put('module.import', { enabled: true, reason: 'konec údržby' }, '"7"')).statusCode).toBe(412)
    const back = await put('module.import', { enabled: true, reason: 'konec údržby' }, '"1"')
    expect(back.statusCode).toBe(200)
    expect(back.json()).toMatchObject({ enabled: true, version: 2 })

    // Stejná hodnota nic nemění, verze nastavení ani událost nevznikne.
    const same = await put('module.import', { enabled: true, reason: 'nic' }, '"2"')
    expect(same.json().version).toBe(2)
    expect(Number(await readSettingsVersion(t.db))).toBe(before + 2)

    const events = await t.db.selectFrom('platform.outbox').select(['aggregate_id', 'aggregate_version', 'data']).where('type', '=', 'settings.feature_flag_changed').orderBy('aggregate_version').execute()
    expect(events.map((e) => e.aggregate_id)).toEqual(['6f1c2a00-0000-4000-8000-000000000003', '6f1c2a00-0000-4000-8000-000000000003'])
    expect(events.map((e) => e.data)).toEqual([
      { key: 'module.import', kind: 'module', enabled: false, settings_version: before + 1 },
      { key: 'module.import', kind: 'module', enabled: true, settings_version: before + 2 },
    ])
    expect(events.map((e) => e.aggregate_version)).toEqual([before + 1, before + 2])
    const audit = await t.db.selectFrom('platform.audit_events').select(['entity_type', 'entity_id', 'reason', 'changed_fields']).where('action', '=', 'settings.feature_flag_changed').orderBy('id').execute()
    expect(audit).toEqual([
      { entity_type: 'feature_flag', entity_id: 'module.import', reason: 'údržba', changed_fields: ['enabled'] },
      { entity_type: 'feature_flag', entity_id: 'module.import', reason: 'konec údržby', changed_fields: ['enabled'] },
    ])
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
    // Import závisí na úkolech, vypíná se od závislých modulů (ADR-155).
    expect((await flag('module.import', false)).statusCode).toBe(200)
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

describe.skipIf(!DATABASE_URL)('handlery a úlohy vypnutého modulu (ADR-137)', () => {
  let t: TestApp
  let admin: string
  let sales: string
  const salesId = randomUUID()
  const flag = (key: string, enabled: boolean, ifMatch?: string) =>
    t.app.inject({ method: 'PUT', url: `/v1/settings/features/${key}`, headers: { authorization: admin, ...(ifMatch ? { 'if-match': ifMatch } : {}) }, payload: { enabled, reason: 'test' } })
  const expireLeases = () => sql`UPDATE platform.outbox SET lease_until = now() - interval '1 second' WHERE published_at IS NULL`.execute(t.db)
  const inbox = (handler: string, eventId: string) => t.db.selectFrom('platform.inbox').select(['status', 'attempts', 'last_error']).where('handler', '=', handler).where('event_id', '=', eventId).executeTakeFirst()
  const outbox = (eventId: string) => t.db.selectFrom('platform.outbox').select(['published_at', 'attempts', 'lease_until']).where('event_id', '=', eventId).executeTakeFirstOrThrow()
  const lastEvent = async (type: string, aggregateId: string) =>
    (await t.db.selectFrom('platform.outbox').select('event_id').where('type', '=', type).where('aggregate_id', '=', aggregateId).executeTakeFirstOrThrow()).event_id

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    admin = `Bearer ${await t.token(randomUUID(), ['admin'])}`
    sales = await t.signIn(salesId, ['sales'])
    // Import závisí na úkolech, vypíná se od závislých modulů (ADR-155).
    expect((await flag('module.import', false)).statusCode).toBe(200)
  })
  afterAll(async () => {
    await t?.close()
  })

  it('handler vypnutého modulu čeká ve failed bez pokusů, ostatní handlery téže události běží, po zapnutí doběhne', async () => {
    const seen: string[] = []
    const handler = (name: string, module: string): ModuleHandler => ({ name, module, types: ['account.created'], handle: async (e) => void seen.push(`${name}:${e.event_id}`) })
    const relay = new OutboxRelay(t.db, [handler('test.off', 'tasks'), handler('test.on', 'core')], t.events, t.policies, t.features, t.relayLog)
    expect((await flag('module.tasks', false)).statusCode).toBe(200)
    // Vlastník musí být známý aktivní uživatel (ADR-138), proto obchodník firmu vlastní sám.
    const account = (await t.app.inject({ method: 'POST', url: '/v1/accounts', headers: { authorization: sales, 'idempotency-key': randomUUID() }, payload: { name: 'Relay', owner_id: salesId } })).json()
    const eventId = await lastEvent('account.created', account.id)
    for (let i = 0; i < 10; i++) {
      await expireLeases()
      await relay.tick()
    }
    expect(await inbox('test.off', eventId)).toEqual({ status: 'failed', attempts: 0, last_error: 'module_disabled' })
    expect(await inbox('test.on', eventId)).toMatchObject({ status: 'processed' })
    expect(seen.filter((s) => s.endsWith(eventId))).toEqual([`test.on:${eventId}`])
    const waiting = await outbox(eventId)
    expect(waiting.published_at).toBeNull()
    expect(waiting.attempts).toBe(0)
    // Další pokus s pevným odstupem bez zvýšení pokusů.
    await relay.tick()
    expect(new Date((await outbox(eventId)).lease_until!).getTime()).toBeGreaterThan(Date.now() + 30_000)

    expect((await flag('module.tasks', true, '"1"')).statusCode).toBe(200)
    await expireLeases()
    while ((await relay.tick()) > 0) {}
    expect(await inbox('test.off', eventId)).toMatchObject({ status: 'processed' })
    expect(seen.filter((s) => s.endsWith(eventId))).toEqual([`test.on:${eventId}`, `test.off:${eventId}`])
    expect((await outbox(eventId)).published_at).not.toBeNull()
  })

  it('handler upozornění se při vypnutí nedostane do dead a po zapnutí upozornění vytvoří', async () => {
    const admin2 = `Bearer ${await t.token(randomUUID(), ['admin'])}`
    for (const who of [admin, admin2]) await t.app.inject({ method: 'GET', url: '/v1/users/me', headers: { authorization: who } })
    expect((await flag('module.notifications', false)).statusCode).toBe(200)
    const sensitive = [...contract.permissions].find(([, d]) => d.sensitive && !d.roles.includes('sales'))![0]
    const role = (await t.app.inject({ method: 'GET', url: '/v1/settings/roles', headers: { authorization: admin } })).json().items.find((r: { role: string }) => r.role === 'sales')
    const change = await t.app.inject({ method: 'PUT', url: '/v1/settings/roles/sales', headers: { authorization: admin, 'if-match': `"${role.version}"` }, payload: { permissions: [...role.permissions, sensitive], reason: 'test' } })
    expect(change.statusCode).toBe(202)
    const eventId = await lastEvent('settings.role_change_requested', change.json().id)
    for (let i = 0; i < 6; i++) {
      await expireLeases()
      await t.deliver()
    }
    expect(await inbox('notifications.notify', eventId)).toEqual({ status: 'failed', attempts: 0, last_error: 'module_disabled' })
    expect(await t.db.selectFrom('notifications.notifications').select('id').where('source_event_id', '=', eventId).execute()).toEqual([])
    expect((await flag('module.notifications', true, '"1"')).statusCode).toBe(200)
    await expireLeases()
    await t.deliver()
    expect(await inbox('notifications.notify', eventId)).toMatchObject({ status: 'processed' })
    expect((await t.db.selectFrom('notifications.notifications').select('id').where('source_event_id', '=', eventId).execute()).length).toBe(1)
    expect((await outbox(eventId)).published_at).not.toBeNull()
  })

  it('úloha vypnutého modulu neběží, po zapnutí poběží, úloha platformy běží vždy', async () => {
    expect((await flag('module.tasks', false, '"2"')).statusCode).toBe(200)
    expect(await t.scheduler.run('tasks.hold_reminders')).toBeNull()
    expect(await t.scheduler.run('platform.housekeeping')).not.toBeNull()
    expect((await flag('module.tasks', true, '"3"')).statusCode).toBe(200)
    expect(await t.scheduler.run('tasks.hold_reminders')).not.toBeNull()
  })
})

// Závislosti modulů a předpoklady funkcí (ADR-155).
describe.skipIf(!DATABASE_URL)('závislosti modulů a předpoklady funkcí (ADR-155)', () => {
  let t: TestApp
  let admin: string
  // Testovací modul, který dodává nákupní ceny z ERP jako budoucí adaptér C4.
  const erp: ModuleDefinition = { id: 'erpstub', category: 'connector', dependsOn: ['platform'], migrations: null, personalData: false, erasurePhase: null, operations: {}, provides: ['product_cost_prices'] }
  const put = (key: string, enabled: boolean, ifMatch?: string) =>
    t.app.inject({ method: 'PUT', url: `/v1/settings/features/${key}`, headers: { authorization: admin, ...(ifMatch ? { 'if-match': ifMatch } : {}) }, payload: { enabled, reason: 'test závislostí' } })
  const flags = async () => (await t.app.inject({ method: 'GET', url: '/v1/settings/features', headers: { authorization: admin } })).json().items as { key: string; enabled: boolean; version: number; depends_on: string[]; dependents: string[]; requires_capability: string | null; capability_available: boolean }[]
  const flag = async (key: string) => (await flags()).find((f) => f.key === key)!
  const etag = async (key: string) => `"${(await flag(key)).version}"`

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!, { extraModules: [erp] })
    admin = `Bearer ${await t.token(randomUUID(), ['admin'])}`
    // Import závisí na aktivitách. Testy níže ukazují závislost příloh, proto je import vypnutý předem (ADR-155).
    expect((await put('module.import', false)).statusCode).toBe(200)
  })
  afterAll(async () => {
    await t?.close()
  })

  it('výpis nese závislosti a závislé moduly, funkce předpoklad a jeho dostupnost', async () => {
    const processes = await flag('module.processes')
    expect(processes.dependents).toEqual(expect.arrayContaining(['access', 'deals', 'attachments', 'notifications']))
    expect((await flag('module.deals')).depends_on).toContain('processes')
    expect(await flag('feature.margin_rules')).toMatchObject({ requires_capability: 'product_cost_prices', capability_available: true, depends_on: [], dependents: [] })
    for (const f of await flags()) expect(contract.validateSchema('FeatureFlag', f), f.key).toEqual([])
  })

  it('každý z pěti modulů doménového jádra API vypnout odmítne (ADR-155 bod 4)', async () => {
    for (const id of ['core', 'deals', 'leads', 'processes', 'dedupe']) {
      const res = await put(`module.${id}`, false)
      expect(res.statusCode, id).toBe(422)
      expect(res.json().errors[0].field).toBe('key')
      expect((await flag(`module.${id}`)).enabled).toBe(true)
    }
    expect(await t.db.selectFrom('platform.feature_flags').select('key').where('key', 'in', ['module.core', 'module.deals', 'module.leads', 'module.processes', 'module.dedupe']).execute()).toEqual([])
  })

  it('vypnutelný modul se zapnutými závislými moduly nejde vypnout, odpověď 409 je vyjmenuje', async () => {
    const res = await put('module.activities', false)
    expect(res.statusCode).toBe(409)
    expect(res.json().type).toMatch(/\/module-dependency$/)
    expect(res.json().errors.map((e: { field: string }) => e.field)).toEqual(['module.attachments'])
  })

  it('vypíná se od závislých modulů a zapíná od závislostí', async () => {
    // attachments závisí na activities.
    const early = await put('module.activities', false)
    expect(early.statusCode).toBe(409)
    expect(early.json().errors.map((e: { field: string }) => e.field)).toEqual(['module.attachments'])
    expect((await put('module.attachments', false)).statusCode).toBe(200)
    expect((await put('module.activities', false)).statusCode).toBe(200)

    // Obráceně: attachments nejde zapnout, dokud je vypnutá jeho závislost activities.
    const reversed = await put('module.attachments', true, await etag('module.attachments'))
    expect(reversed.statusCode).toBe(409)
    expect(reversed.json().errors.map((e: { field: string }) => e.field)).toEqual(['module.activities'])
    expect((await put('module.activities', true, await etag('module.activities'))).statusCode).toBe(200)
    expect((await put('module.attachments', true, await etag('module.attachments'))).statusCode).toBe(200)
  })

  it('dvě souběžné změny kontrolu závislostí neobejdou', async () => {
    expect((await put('module.attachments', false, await etag('module.attachments'))).statusCode).toBe(200)
    // Souběžně zapnutí attachments (potřebuje activities) a vypnutí activities (nesmí, je-li attachments zapnutý).
    const [on, off] = await Promise.all([put('module.attachments', true, await etag('module.attachments')), put('module.activities', false, await etag('module.activities'))])
    expect([on.statusCode, off.statusCode].sort()).toEqual([200, 409])
    const state = await flags()
    const enabled = (key: string) => state.find((f) => f.key === key)!.enabled
    // Nikdy nezůstane zapnutý modul s vypnutou závislostí.
    expect(enabled('module.attachments') && !enabled('module.activities')).toBe(false)
    // Úklid pro další testy.
    if (!enabled('module.activities')) expect((await put('module.activities', true, await etag('module.activities'))).statusCode).toBe(200)
    if (!enabled('module.attachments')) expect((await put('module.attachments', true, await etag('module.attachments'))).statusCode).toBe(200)
  })

  it('funkci nejde zapnout bez schopnosti, s modulem, který ji dodává, projde a ten pak nejde vypnout', async () => {
    expect((await put('module.erpstub', false)).statusCode).toBe(200)
    expect((await flag('feature.margin_rules')).capability_available).toBe(false)
    const missing = await put('feature.margin_rules', true)
    expect(missing.statusCode).toBe(409)
    expect(missing.json().type).toMatch(/\/capability-missing$/)
    expect(missing.json().errors).toEqual([{ field: 'capability', message: expect.any(String) }])

    expect((await put('module.erpstub', true, '"1"')).statusCode).toBe(200)
    expect((await flag('feature.margin_rules')).capability_available).toBe(true)
    expect((await put('feature.margin_rules', true)).statusCode).toBe(200)

    const inUse = await put('module.erpstub', false, '"2"')
    expect(inUse.statusCode).toBe(409)
    expect(inUse.json().type).toMatch(/\/capability-in-use$/)
    expect(inUse.json().errors.map((e: { field: string }) => e.field)).toEqual(['feature.margin_rules'])
    // Po vypnutí funkce jde vypnout i modul, který schopnost dodává.
    expect((await put('feature.margin_rules', false, '"1"')).statusCode).toBe(200)
    expect((await put('module.erpstub', false, '"2"')).statusCode).toBe(200)
  })
})

describe.skipIf(!DATABASE_URL)('funkce s předpokladem v registru bez dodavatele (ADR-155)', () => {
  let t: TestApp
  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
  })
  afterAll(async () => {
    await t?.close()
  })

  it('margin_rules nejde zapnout, dokud nákupní ceny nedodává žádný modul', async () => {
    const admin = `Bearer ${await t.token(randomUUID(), ['admin'])}`
    const res = await t.app.inject({ method: 'PUT', url: '/v1/settings/features/feature.margin_rules', headers: { authorization: admin }, payload: { enabled: true, reason: 'pokus' } })
    expect(res.statusCode).toBe(409)
    expect(res.json().type).toMatch(/\/capability-missing$/)
    expect(res.json().detail).toContain('product_cost_prices')
    expect(await t.features.featureEnabled('margin_rules')).toBe(false)
  })
})

// Úloha s vlastními transakcemi podléhá vypnutí modulu stejně jako běžná úloha (ADR-137, ADR-138).
describe.skipIf(!DATABASE_URL)('úloha s vlastními transakcemi vypnutého modulu (ADR-137)', () => {
  let t: TestApp
  let admin: string
  let runs = 0
  const ownJob: OwnTransactionJob = {
    name: 'jobstub.own',
    intervalSeconds: 60,
    transactions: 'own',
    leaseSeconds: 30,
    async run(job) {
      runs++
      return job.transaction(async () => 1)
    },
  }
  // Testovací konektor, který lze vypnout, s jedinou úlohou s vlastními transakcemi.
  const stub: ModuleDefinition = { id: 'jobstub', category: 'connector', dependsOn: ['platform'], migrations: null, personalData: false, erasurePhase: null, operations: {}, jobs: [ownJob] }
  const flag = (enabled: boolean, ifMatch?: string) =>
    t.app.inject({ method: 'PUT', url: '/v1/settings/features/module.jobstub', headers: { authorization: admin, ...(ifMatch ? { 'if-match': ifMatch } : {}) }, payload: { enabled, reason: 'test úlohy' } })

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!, { extraModules: [stub] })
    admin = `Bearer ${await t.token(randomUUID(), ['admin'])}`
  })
  afterAll(async () => {
    await t?.close()
  })

  it('úloha vypnutého modulu se nespustí ani nevezme lease, po zapnutí poběží', async () => {
    expect((await flag(false)).statusCode).toBe(200)
    expect(await t.scheduler.run('jobstub.own')).toBeNull()
    expect(runs).toBe(0)
    expect(await t.db.selectFrom('platform.job_leases').selectAll().execute()).toEqual([])
    expect((await flag(true, '"1"')).statusCode).toBe(200)
    expect(await t.scheduler.run('jobstub.own')).toBe(1)
    expect(runs).toBe(1)
  })
})
