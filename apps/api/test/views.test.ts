import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { contract, createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const SALES = randomUUID()
const COLLEAGUE = randomUUID()
const OUTSIDER = randomUUID()
const TEAM = randomUUID()
const OTHER_TEAM = randomUUID()

describe.skipIf(!DATABASE_URL)('uložené pohledy (ADR-121)', () => {
  let t: TestApp
  const auth: Record<string, string> = {}
  const req = (method: string, url: string, who: string, payload?: object, ifMatch?: string) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: auth[who]!, ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) },
      ...(payload ? { payload } : {}),
    })
  const list = async (who: string, entity = 'deal') => (await req('GET', `/v1/views?entity_type=${entity}`, who)).json().items as { id: string; name: string }[]
  const expectView = (v: unknown) => expect(contract.validateSchema('SavedView', v)).toEqual([])

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    auth.sales = `Bearer ${await t.token(SALES, ['sales'])}`
    auth.colleague = `Bearer ${await t.token(COLLEAGUE, ['sales'])}`
    auth.outsider = `Bearer ${await t.token(OUTSIDER, ['sales'])}`
    auth.admin = `Bearer ${await t.token(randomUUID(), ['admin'])}`
    for (const who of ['sales', 'colleague', 'outsider', 'admin']) await req('GET', '/v1/users/me', who)
    await t.db.insertInto('org.teams').values([{ id: TEAM, name: 'Prodej', status: 'active', version: 1 }, { id: OTHER_TEAM, name: 'Servis', status: 'active', version: 1 }] as never).execute()
    await req('POST', '/v1/org/assignments', 'admin', { user_id: SALES, team_id: TEAM, valid_from: '2020-01-01', reason: 'nástup' })
    await req('POST', '/v1/org/assignments', 'admin', { user_id: COLLEAGUE, team_id: TEAM, valid_from: '2020-01-01', reason: 'nástup' })
    await req('POST', '/v1/org/assignments', 'admin', { user_id: OUTSIDER, team_id: OTHER_TEAM, valid_from: '2020-01-01', reason: 'nástup' })
  })
  afterAll(async () => {
    await t?.close()
  })

  it('soukromý pohled vidí a mění jen autor, filtry se validují podle parametrů seznamu', async () => {
    const created = await req('POST', '/v1/views', 'sales', { entity_type: 'deal', name: 'Moje velké', visibility: 'private', filters: { status: 'open', owner_id: SALES }, columns: ['name', 'amount'] })
    expect(created.statusCode).toBe(201)
    const v = created.json()
    expectView(v)
    expect(v).toMatchObject({ visibility: 'private', team_id: null, filters: { status: 'open', owner_id: SALES }, columns: ['name', 'amount'], created_by: SALES })
    expect((await list('sales')).map((x) => x.id)).toContain(v.id)
    expect((await list('colleague')).map((x) => x.id)).not.toContain(v.id)
    expect((await list('admin')).map((x) => x.id)).not.toContain(v.id)
    expect((await req('PATCH', `/v1/views/${v.id}`, 'colleague', { name: 'Cizí' }, '"1"')).statusCode).toBe(404)
    const renamed = await req('PATCH', `/v1/views/${v.id}`, 'sales', { name: 'Moje otevřené' }, '"1"')
    expect([renamed.statusCode, renamed.json().version]).toEqual([200, 2])
    expect((await req('PATCH', `/v1/views/${v.id}`, 'sales', { name: 'X' }, '"1"')).statusCode).toBe(412)

    // Neznámý parametr, stránkování, volný text a neplatná hodnota vrací 422.
    for (const filters of [{ stage: 'x' }, { limit: 10 }, { q: 'Novák' }, { status: 'pending' }, { owner_id: 'není-uuid' }]) {
      const bad = await req('POST', '/v1/views', 'sales', { entity_type: 'deal', name: 'Chybný', visibility: 'private', filters })
      expect(bad.statusCode).toBe(422)
      expect(bad.json().errors[0].field).toMatch(/^filters\./)
    }
    // Filtr jiného typu záznamů: active patří leadům, ne obchodům.
    expect((await req('POST', '/v1/views', 'sales', { entity_type: 'lead', name: 'Otevřené', visibility: 'private', filters: { active: true } })).statusCode).toBe(201)
    expect((await req('POST', '/v1/views', 'sales', { entity_type: 'deal', name: 'Otevřené', visibility: 'private', filters: { active: true } })).statusCode).toBe(422)
    expect((await req('POST', '/v1/views', 'sales', { entity_type: 'deal', name: 'S týmem', visibility: 'private', team_id: TEAM })).statusCode).toBe(422)
  })

  it('pohled týmu spravuje jen správce, vidí ho členové týmu a archivovaný zmizí', async () => {
    expect((await req('POST', '/v1/views', 'sales', { entity_type: 'deal', name: 'Tým', visibility: 'team', team_id: TEAM })).statusCode).toBe(403)
    expect((await req('POST', '/v1/views', 'admin', { entity_type: 'deal', name: 'Tým', visibility: 'team' })).statusCode).toBe(422)
    expect((await req('POST', '/v1/views', 'admin', { entity_type: 'deal', name: 'Tým', visibility: 'team', team_id: randomUUID() })).statusCode).toBe(422)
    const team = (await req('POST', '/v1/views', 'admin', { entity_type: 'deal', name: 'Otevřené týmu', visibility: 'team', team_id: TEAM, filters: { status: 'open' } })).json()
    expectView(team)
    expect((await list('sales')).map((x) => x.id)).toContain(team.id)
    expect((await list('colleague')).map((x) => x.id)).toContain(team.id)
    expect((await list('outsider')).map((x) => x.id)).not.toContain(team.id)
    expect((await list('admin')).map((x) => x.id)).toContain(team.id)
    expect((await list('sales', 'lead')).map((x) => x.id)).not.toContain(team.id)
    expect((await req('PATCH', `/v1/views/${team.id}`, 'sales', { name: 'Moje' }, '"1"')).statusCode).toBe(403)
    expect((await req('POST', `/v1/views/${team.id}/archive`, 'outsider', undefined, '"1"')).statusCode).toBe(404)
    const archived = await req('POST', `/v1/views/${team.id}/archive`, 'admin', undefined, '"1"')
    expect([archived.statusCode, archived.json().status]).toEqual([200, 'archived'])
    expect((await list('sales')).map((x) => x.id)).not.toContain(team.id)
    expect((await req('POST', `/v1/views/${team.id}/archive`, 'admin', undefined, '"2"')).statusCode).toBe(409)
    const audit = await t.db.selectFrom('platform.audit_events').select('action').where('entity_id', '=', team.id).orderBy('id').execute()
    expect(audit.map((a) => a.action)).toEqual(['view.created', 'view.archived'])
  })
})
