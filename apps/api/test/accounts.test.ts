import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DEFAULT_LEGAL_ENTITY, contract, createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL

const ADMIN = randomUUID()
const SALES = randomUUID()
const SALES2 = randomUUID()
const MANAGER = randomUUID()
const BI = randomUUID()
const TEAM = randomUUID()

describe.skipIf(!DATABASE_URL)('firmy (integrace s Postgresem)', () => {
  let t: TestApp
  const auth: Record<string, string> = {}

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    auth.admin = `Bearer ${await t.token(ADMIN, ['admin'])}`
    auth.sales = `Bearer ${await t.token(SALES, ['sales'])}`
    auth.sales2 = `Bearer ${await t.token(SALES2, ['sales'])}`
    auth.manager = `Bearer ${await t.token(MANAGER, ['manager'])}`
    auth.bi = `Bearer ${await t.token(BI, ['bi'])}`
    // Manažer a první obchodník jsou ve stejném týmu (ADR-104).
    await t.db.insertInto('org.teams').values({ id: TEAM, name: 'Tým', status: 'active', version: 1 } as never).execute()
    for (const user of [MANAGER, SALES]) {
      await t.db
        .insertInto('org.assignments')
        .values({ id: randomUUID(), user_id: user, manager_id: null, team_id: TEAM, valid_from: '2020-01-01', valid_to: null, created_by: ADMIN } as never)
        .execute()
    }
  })

  afterAll(async () => {
    await t?.close()
  })

  const create = (who: string, body: Record<string, unknown>, key = randomUUID()) =>
    t.app.inject({ method: 'POST', url: '/v1/accounts', headers: { authorization: auth[who]!, 'idempotency-key': key }, payload: body })

  const expectSchema = (ref: string, body: unknown) => expect(contract.validateSchema(ref, body)).toEqual([])

  it('bez tokenu vrací 401 ve formátu problem+json', async () => {
    const res = await t.app.inject({ method: 'GET', url: '/v1/accounts' })
    expect(res.statusCode).toBe(401)
    expect(res.headers['content-type']).toContain('application/problem+json')
    expectSchema('Problem', res.json())
  })

  it('založí firmu, vrátí ETag, zapíše událost a audit', async () => {
    const res = await create('sales', { name: 'Alfa s.r.o.', ico: '12345678', owner_id: SALES })
    expect(res.statusCode).toBe(201)
    expect(res.headers.etag).toBe('"1"')
    const body = res.json()
    expectSchema('Account', body)
    const event = await t.db.selectFrom('platform.outbox').selectAll().where('aggregate_id', '=', body.id).executeTakeFirstOrThrow()
    expect(event.type).toBe('account.created')
    expect(event.data).toEqual({ account_id: body.id, owner_id: SALES, legal_entity_id: DEFAULT_LEGAL_ENTITY })
    const audit = await t.db.selectFrom('platform.audit_events').selectAll().where('entity_id', '=', body.id).execute()
    expect(audit.map((a) => a.action)).toEqual(['account.created'])
  })

  it('opakovaný požadavek se stejným Idempotency-Key vrátí stejnou odpověď a nic nezdvojí', async () => {
    const key = randomUUID()
    const first = await create('sales', { name: 'Beta a.s.', owner_id: SALES }, key)
    const second = await create('sales', { name: 'Beta a.s.', owner_id: SALES }, key)
    expect(second.statusCode).toBe(201)
    expect(second.headers['idempotent-replayed']).toBe('true')
    expect(second.json().id).toBe(first.json().id)
    const other = await create('sales', { name: 'Jiná', owner_id: SALES }, key)
    expect(other.statusCode).toBe(422)
  })

  it('stejné IČO u aktivní firmy vrací 409', async () => {
    const res = await create('admin', { name: 'Kopie', ico: '12345678', owner_id: ADMIN })
    expect(res.statusCode).toBe(409)
  })

  it('neplatné tělo vrací 422 s chybami u polí', async () => {
    const res = await create('sales', { name: '', ico: '12', owner_id: 'x' })
    expect(res.statusCode).toBe(422)
    expect(res.json().errors.map((e: { field: string }) => e.field)).toEqual(expect.arrayContaining(['name', 'ico', 'owner_id']))
  })

  it('role bez crm:accounts:write dostane 403', async () => {
    const res = await create('bi', { name: 'Gama', owner_id: BI })
    expect(res.statusCode).toBe(403)
  })

  it('rozsah dat: obchodník nevidí cizí firmu, manažer vidí firmy týmu, admin vše', async () => {
    const own = (await create('sales2', { name: 'Delta', owner_id: SALES2 })).json()
    const get = (who: string) => t.app.inject({ method: 'GET', url: `/v1/accounts/${own.id}`, headers: { authorization: auth[who]! } })
    expect((await get('sales2')).statusCode).toBe(200)
    expect((await get('sales')).statusCode).toBe(404)
    expect((await get('manager')).statusCode).toBe(404)
    expect((await get('admin')).statusCode).toBe(200)

    const teamList = await t.app.inject({ method: 'GET', url: '/v1/accounts?limit=200', headers: { authorization: auth.manager! } })
    const owners = new Set(teamList.json().items.map((a: { owner_id: string }) => a.owner_id))
    expect([...owners].every((o) => o === SALES || o === MANAGER)).toBe(true)
    expect(owners.has(SALES)).toBe(true)
  })

  it('úprava vyžaduje If-Match, špatná verze vrací 412 a změna zvýší verzi', async () => {
    const created = (await create('sales', { name: 'Epsilon', owner_id: SALES })).json()
    const patch = (ifMatch: string | undefined, payload: unknown) =>
      t.app.inject({
        method: 'PATCH',
        url: `/v1/accounts/${created.id}`,
        headers: { authorization: auth.sales!, ...(ifMatch ? { 'if-match': ifMatch } : {}) },
        payload: payload as object,
      })
    expect((await patch(undefined, { name: 'X' })).statusCode).toBe(422)
    expect((await patch('"5"', { name: 'X' })).statusCode).toBe(412)
    const ok = await patch('"1"', { name: 'Epsilon 2' })
    expect(ok.statusCode).toBe(200)
    expect(ok.headers.etag).toBe('"2"')
    expectSchema('Account', ok.json())
    const event = await t.db.selectFrom('platform.outbox').selectAll().where('aggregate_id', '=', created.id).where('type', '=', 'account.updated').executeTakeFirstOrThrow()
    expect(event.aggregate_version).toBe(2)
    expect(event.data).toEqual({ account_id: created.id, changed_fields: ['name'] })
  })

  it('archivace mění stav, druhá archivace vrací 409 a archivovanou firmu nelze upravit', async () => {
    const created = (await create('sales', { name: 'Zeta', owner_id: SALES })).json()
    const archive = (ifMatch: string) =>
      t.app.inject({
        method: 'POST',
        url: `/v1/accounts/${created.id}/archive`,
        headers: { authorization: auth.sales!, 'if-match': ifMatch, 'idempotency-key': randomUUID() },
      })
    const res = await archive('"1"')
    expect(res.statusCode).toBe(200)
    expect(res.json().status).toBe('archived')
    expect((await archive('"2"')).statusCode).toBe(409)
    const patch = await t.app.inject({
      method: 'PATCH',
      url: `/v1/accounts/${created.id}`,
      headers: { authorization: auth.sales!, 'if-match': '"2"' },
      payload: { name: 'Nové' },
    })
    expect(patch.statusCode).toBe(409)
  })

  it('stránkování kurzorem vrátí každou firmu právě jednou', async () => {
    for (let i = 0; i < 5; i++) await create('admin', { name: `Stránka ${i}`, owner_id: ADMIN })
    const seen: string[] = []
    let cursor: string | null = null
    do {
      const url: string = `/v1/accounts?limit=2${cursor ? `&cursor=${cursor}` : ''}`
      const page = (await t.app.inject({ method: 'GET', url, headers: { authorization: auth.admin! } })).json()
      seen.push(...page.items.map((a: { id: string }) => a.id))
      cursor = page.next_cursor
    } while (cursor)
    expect(new Set(seen).size).toBe(seen.length)
    const total = await t.db.selectFrom('core.accounts').select((eb) => eb.fn.countAll().as('n')).executeTakeFirstOrThrow()
    expect(seen.length).toBe(Number(total.n))
  })

  it('trasa mimo kontrakt vrací 404', async () => {
    const res = await t.app.inject({ method: 'GET', url: '/v1/nic', headers: { authorization: auth.admin! } })
    expect(res.statusCode).toBe(404)
  })
})
