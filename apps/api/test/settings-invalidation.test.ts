import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import pg from 'pg'
import type { LightMyRequestResponse } from 'fastify'
import { createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const SALES = randomUUID()
// Doba platnosti cache je v testu hodina, takže změnu v jiné instanci nemůže způsobit její vypršení.
const CACHE_SECONDS = 3600

type Instance = { app: TestApp['app']; listener: TestApp['listener'] }

describe.skipIf(!DATABASE_URL)('zneplatnění cache ve všech instancích přes pg_notify (ADR-136)', () => {
  let a: TestApp
  let b: Instance
  // Kontrolní instance bez posluchače ukazuje, že cache v testu opravdu platí.
  let control: Instance
  let admin: string
  let bi: string
  let sales: string
  let accountId: string
  let pipeline: { id: string; stages: { id: string; name: string }[] }

  const req = (inst: Instance, method: string, url: string, who: string, payload?: object, ifMatch?: string) =>
    inst.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: who, ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) },
      ...(payload ? { payload } : {}),
    })
  // Opakuje požadavek, dokud nevrátí očekávaný stav, nejdéle 5 s (kritérium přijetí B2).
  const within5s = async (send: () => Promise<LightMyRequestResponse>, status: number) => {
    const started = Date.now()
    let res = await send()
    while (res.statusCode !== status && Date.now() - started < 5000) {
      await new Promise((r) => setTimeout(r, 50))
      res = await send()
    }
    return { status: res.statusCode, ms: Date.now() - started }
  }
  const removeFromRole = async (role: string, permission: string) => {
    const current = (await req(a, 'GET', '/v1/settings/roles', admin)).json().items.find((r: { role: string }) => r.role === role)
    const res = await req(a, 'PUT', `/v1/settings/roles/${role}`, admin, { permissions: current.permissions.filter((p: string) => p !== permission), reason: 'test B2' }, `"${current.version}"`)
    expect(res.statusCode).toBe(200)
  }
  const terminateListeners = async () => {
    const c = new pg.Client({ connectionString: a.ownerDatabaseUrl })
    await c.connect()
    await c.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'crm-settings-listener' AND datname = current_database()`)
    await c.end()
  }
  const until = async (cond: () => boolean, ms = 5000) => {
    const deadline = Date.now() + ms
    while (!cond() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
    return cond()
  }

  beforeAll(async () => {
    a = await createTestApp(DATABASE_URL!, { cacheSeconds: CACHE_SECONDS, settingsListener: {} })
    b = await a.instance({ cacheSeconds: CACHE_SECONDS, settingsListener: {} })
    control = await a.instance({ cacheSeconds: CACHE_SECONDS })
    admin = `Bearer ${await a.token(randomUUID(), ['admin'])}`
    bi = `Bearer ${await a.token(randomUUID(), ['bi'])}`
    sales = `Bearer ${await a.token(SALES, ['sales'])}`
    accountId = (await req(a, 'POST', '/v1/accounts', sales, { name: 'Alfa', owner_id: SALES })).json().id
    pipeline = (
      await req(a, 'POST', '/v1/pipelines', admin, {
        name: 'Hlavní',
        stages: [
          { name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10 },
          { name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 20, is_won: true },
          { name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 30, is_lost: true },
        ],
      })
    ).json()
  })
  afterAll(async () => {
    await a?.close()
  })

  it('odebrané oprávnění role přestane platit v obou instancích do 5 s', async () => {
    for (const inst of [a, b, control]) expect((await req(inst, 'GET', '/v1/accounts', bi)).statusCode).toBe(200)
    await removeFromRole('bi', 'crm:accounts:read')
    const inB = await within5s(() => req(b, 'GET', '/v1/accounts', bi), 403)
    expect(inB.status).toBe(403)
    expect((await within5s(() => req(a, 'GET', '/v1/accounts', bi), 403)).status).toBe(403)
    // Bez posluchače drží instance oprávnění z cache, rozdíl tedy způsobil posluchač, ne vypršení.
    expect((await req(control, 'GET', '/v1/accounts', bi)).statusCode).toBe(200)
  })

  it('změna politiky se projeví v druhé instanci do 5 s', async () => {
    const stageId = pipeline.stages.find((s) => s.name === 'Kvalifikace')!.id
    const create = (inst: Instance) =>
      req(inst, 'POST', '/v1/deals', sales, {
        name: `Obchod ${randomUUID()}`,
        account_id: accountId,
        pipeline_id: pipeline.id,
        stage_id: stageId,
        amount: { amount: '900.00', currency: 'CZK' },
        list_amount: { amount: '1000.00', currency: 'CZK' },
        owner_id: SALES,
      })
    expect((await create(b)).statusCode).toBe(201)
    expect((await create(control)).statusCode).toBe(201)
    const current = await req(a, 'GET', '/v1/settings/policies', admin)
    const patched = await req(a, 'PATCH', '/v1/settings/policies', admin, { values: { deal_level_discount: 'forbidden' }, reason: 'test B2' }, current.headers.etag as string)
    expect(patched.statusCode).toBe(200)
    expect((await within5s(() => create(b), 422)).status).toBe(422)
    expect((await create(control)).statusCode).toBe(201)
  })

  it('vypnutí modulu přes instanci A vrací 503 v instanci B do 5 s (ADR-137)', async () => {
    for (const inst of [a, b, control]) expect((await req(inst, 'GET', '/v1/tasks', sales)).statusCode).toBe(200)
    // Import závisí na úkolech, vypíná se od závislých modulů (ADR-155).
    expect((await req(a, 'PUT', '/v1/settings/features/module.import', admin, { enabled: false, reason: 'test B3' })).statusCode).toBe(200)
    const off = await req(a, 'PUT', '/v1/settings/features/module.tasks', admin, { enabled: false, reason: 'test B3' })
    expect(off.statusCode).toBe(200)
    expect((await within5s(() => req(b, 'GET', '/v1/tasks', sales), 503)).status).toBe(503)
    expect((await req(control, 'GET', '/v1/tasks', sales)).statusCode).toBe(200)
    const on = await req(a, 'PUT', '/v1/settings/features/module.tasks', admin, { enabled: true, reason: 'test B3' }, '"1"')
    expect(on.statusCode).toBe(200)
    expect((await within5s(() => req(b, 'GET', '/v1/tasks', sales), 200)).status).toBe(200)
    expect((await req(a, 'PUT', '/v1/settings/features/module.import', admin, { enabled: true, reason: 'test B3' }, '"1"')).statusCode).toBe(200)
  })

  it('po výpadku spojení posluchače platí změna z doby výpadku hned po obnovení', async () => {
    expect((await req(b, 'GET', '/v1/contacts', bi)).statusCode).toBe(200)
    await terminateListeners()
    expect(await until(() => !b.listener!.connected)).toBe(true)
    await removeFromRole('bi', 'crm:contacts:read')
    expect(await until(() => b.listener!.connected)).toBe(true)
    // Bez čekání: nové připojení cache zahodilo, notifikace z doby výpadku se nedoručila.
    expect((await req(b, 'GET', '/v1/contacts', bi)).statusCode).toBe(403)
    expect((await req(control, 'GET', '/v1/contacts', bi)).statusCode).toBe(200)
  })
})
