import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { contract, createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const ADMIN = randomUUID()

describe.skipIf(!DATABASE_URL)('organizace (ADR-58, ADR-70)', () => {
  let t: TestApp
  let admin: string

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    admin = `Bearer ${await t.token(ADMIN, ['admin'], { name: 'Josef Admin', email: 'admin@example.cz' })}`
  })
  afterAll(async () => {
    await t?.close()
  })

  const post = (url: string, payload: object) =>
    t.app.inject({ method: 'POST', url, headers: { authorization: admin, 'idempotency-key': randomUUID() }, payload })
  const team = async (name: string) => (await post('/v1/org/teams', { name })).json()
  const assign = (payload: object) => post('/v1/org/assignments', payload)
  const expectSchema = (ref: string, body: unknown) => expect(contract.validateSchema(ref, body)).toEqual([])

  it('nové přiřazení uzavře předchozí ke dni před začátkem a publikuje události', async () => {
    const a = await team('Prodej Praha')
    const b = await team('Prodej Brno')
    const user = randomUUID()
    const first = await assign({ user_id: user, team_id: a.id, valid_from: '2020-01-01', reason: 'nástup' })
    expect(first.statusCode).toBe(201)
    expectSchema('OrgAssignment', first.json())
    const second = await assign({ user_id: user, team_id: b.id, valid_from: '2030-03-01' })
    expect(second.statusCode).toBe(201)
    const closed = (await t.app.inject({ method: 'GET', url: `/v1/org/assignments/${first.json().id}`, headers: { authorization: admin } })).json()
    expect(closed.valid_to).toBe('2030-02-28')
    expect(closed.version).toBe(2)
    const events = await t.db.selectFrom('platform.outbox').select(['type', 'data']).where('type', '=', 'org.assignment_changed').execute()
    expect(events.filter((e) => (e.data as { user_id: string }).user_id === user).length).toBe(3)
  })

  it('zpětné přiřazení bez důvodu vrací 422 a přiřazení před existujícím vrací 409', async () => {
    const user = randomUUID()
    expect((await assign({ user_id: user, valid_from: '2021-01-01' })).statusCode).toBe(422)
    await assign({ user_id: user, valid_from: '2030-01-01' })
    expect((await assign({ user_id: user, valid_from: '2029-06-01' })).statusCode).toBe(409)
  })

  it('cyklus v hierarchii k jakémukoli datu vrací 409', async () => {
    const x = randomUUID()
    const y = randomUUID()
    const z = randomUUID()
    expect((await assign({ user_id: x, manager_id: y, valid_from: '2030-01-01' })).statusCode).toBe(201)
    expect((await assign({ user_id: y, manager_id: z, valid_from: '2030-01-01' })).statusCode).toBe(201)
    expect((await assign({ user_id: z, manager_id: x, valid_from: '2030-06-01' })).statusCode).toBe(409)
    expect((await assign({ user_id: z, manager_id: z, valid_from: '2030-06-01' })).statusCode).toBe(409)
  })

  it('úprava s překryvem vrací 409 a ukončení nastaví valid_to', async () => {
    const user = randomUUID()
    const first = (await assign({ user_id: user, valid_from: '2030-01-01' })).json()
    await assign({ user_id: user, valid_from: '2030-05-01' })
    const patch = (payload: object, ifMatch: string) =>
      t.app.inject({ method: 'PATCH', url: `/v1/org/assignments/${first.id}`, headers: { authorization: admin, 'if-match': ifMatch }, payload })
    expect((await patch({ valid_to: '2030-06-30', reason: 'oprava' }, '"2"')).statusCode).toBe(409)
    const ended = await patch({ valid_to: '2030-03-31', reason: 'odchod z týmu' }, '"2"')
    expect(ended.statusCode).toBe(200)
    expect(ended.json().valid_to).toBe('2030-03-31')
    expect((await patch({ reason: 'bez změny pole' }, '"3"')).statusCode).toBe(422)
  })

  it('tým s platnými členy nelze archivovat, prázdný ano a znovu aktivovat ne', async () => {
    const busy = await team('Plný tým')
    await assign({ user_id: randomUUID(), team_id: busy.id, valid_from: '2030-01-01' })
    const put = (id: string, payload: object, ifMatch = '"1"') =>
      t.app.inject({ method: 'PUT', url: `/v1/org/teams/${id}`, headers: { authorization: admin, 'if-match': ifMatch }, payload })
    expect((await put(busy.id, { name: 'Plný tým', status: 'archived' })).statusCode).toBe(409)
    const empty = await team('Prázdný tým')
    const archived = await put(empty.id, { name: 'Prázdný tým', status: 'archived' })
    expect(archived.statusCode).toBe(200)
    expectSchema('Team', archived.json())
    expect((await put(empty.id, { name: 'Prázdný tým', status: 'active' }, '"2"')).statusCode).toBe(409)
    expect((await assign({ user_id: randomUUID(), team_id: empty.id, valid_from: '2030-01-01' })).statusCode).toBe(422)
    const list = (await t.app.inject({ method: 'GET', url: '/v1/org/teams', headers: { authorization: admin } })).json()
    expect(list.items.some((x: { id: string }) => x.id === empty.id)).toBe(false)
  })

  it('obchodník nesmí spravovat organizaci', async () => {
    const sales = `Bearer ${await t.token(randomUUID(), ['sales'])}`
    const res = await t.app.inject({ method: 'POST', url: '/v1/org/teams', headers: { authorization: sales, 'idempotency-key': randomUUID() }, payload: { name: 'X' } })
    expect(res.statusCode).toBe(403)
  })

  it('/users/me vrací role, oprávnění, nadřízeného a tým platné dnes', async () => {
    const boss = randomUUID()
    const tm = await team('Tým šéfa')
    await assign({ user_id: ADMIN, manager_id: boss, team_id: tm.id, valid_from: '2020-01-01', reason: 'nástup' })
    const res = await t.app.inject({ method: 'GET', url: '/v1/users/me', headers: { authorization: admin } })
    expect(res.statusCode).toBe(200)
    const me = res.json()
    expectSchema('User', me)
    expect(me).toMatchObject({ id: ADMIN, display_name: 'Josef Admin', manager_id: boss, team_id: tm.id, roles: ['admin'], effective_locale: 'cs-CZ' })
    expect(me.permissions).toContain('crm:settings:admin')
    expect(me.permissions).not.toContain('crm:mail:body')
  })
})
