import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { contract, createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const SALES = randomUUID()
const OTHER = randomUUID()

describe.skipIf(!DATABASE_URL)('kontakty (integrace s Postgresem)', () => {
  let t: TestApp
  let sales: string
  let other: string
  let accountId: string

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    sales = `Bearer ${await t.token(SALES, ['sales'])}`
    other = `Bearer ${await t.token(OTHER, ['sales'])}`
    accountId = (await post('/v1/accounts', { name: 'Alfa', owner_id: SALES })).json().id
  })
  afterAll(async () => {
    await t?.close()
  })

  const post = (url: string, payload: object, who = () => sales) =>
    t.app.inject({ method: 'POST', url, headers: { authorization: who(), 'idempotency-key': randomUUID() }, payload })
  const expectSchema = (body: unknown) => expect(contract.validateSchema('Contact', body)).toEqual([])

  it('založí kontakt u firmy a událost nenese osobní údaje', async () => {
    const res = await post('/v1/contacts', { account_id: accountId, first_name: 'Jana', last_name: 'Nováková', email: 'jana@alfa.cz', phone: '+420601123456', owner_id: SALES })
    expect(res.statusCode).toBe(201)
    const c = res.json()
    expectSchema(c)
    expect(c).toMatchObject({ master_source: 'crm', status: 'active', erasure_pending: false })
    // Název firmy jen pro čtení, aby seznam nemusel číst každou firmu (ADR-120).
    expect(c.account_name).toBe('Alfa')
    const bare = (await post('/v1/contacts', { last_name: 'Bez firmy', owner_id: SALES })).json()
    expect(bare.account_name).toBeNull()
    const listed = (await t.app.inject({ method: 'GET', url: `/v1/contacts?account_id=${accountId}`, headers: { authorization: sales } })).json().items
    expect(listed.every((x: { account_name: string }) => x.account_name === 'Alfa')).toBe(true)
    const event = await t.db.selectFrom('platform.outbox').select('data').where('aggregate_id', '=', c.id).executeTakeFirstOrThrow()
    expect(JSON.stringify(event.data)).not.toMatch(/Nováková|jana@alfa\.cz|601123456/)
  })

  it('neexistující firma vrací 422 a neplatný telefon také', async () => {
    expect((await post('/v1/contacts', { account_id: randomUUID(), last_name: 'X', owner_id: SALES })).statusCode).toBe(422)
    expect((await post('/v1/contacts', { last_name: 'X', phone: '601123', owner_id: SALES })).statusCode).toBe(422)
  })

  it('filtruje kontakty firmy pro související seznam (ADR-111)', async () => {
    const other = (await post('/v1/accounts', { name: 'Beta', owner_id: SALES })).json().id
    await post('/v1/contacts', { account_id: other, last_name: 'Jinde', owner_id: SALES })
    const items = (await t.app.inject({ method: 'GET', url: `/v1/contacts?account_id=${accountId}`, headers: { authorization: sales } })).json().items
    expect(items.length).toBeGreaterThan(0)
    expect(items.every((c: { account_id: string }) => c.account_id === accountId)).toBe(true)
  })

  it('hledá podle příjmení, e-mailu a telefonu jen v rozsahu dat', async () => {
    await post('/v1/contacts', { last_name: 'Hledaný', email: 'Hledany@Beta.cz', phone: '+420777000111', owner_id: SALES })
    const find = async (q: string, who = sales) =>
      (await t.app.inject({ method: 'GET', url: `/v1/contacts?q=${encodeURIComponent(q)}`, headers: { authorization: who } })).json().items.length
    expect(await find('hled')).toBe(1)
    expect(await find('hledany@beta.cz')).toBe(1)
    expect(await find('+420777000111')).toBe(1)
    expect(await find('hled', other)).toBe(0)
  })

  it('null pole vymaže, úprava vyžaduje verzi a archivovaný kontakt nelze měnit', async () => {
    const c = (await post('/v1/contacts', { last_name: 'Upravovaný', email: 'u@x.cz', owner_id: SALES })).json()
    const patch = (payload: object, ifMatch: string) =>
      t.app.inject({ method: 'PATCH', url: `/v1/contacts/${c.id}`, headers: { authorization: sales, 'if-match': ifMatch }, payload })
    const res = await patch({ email: null }, '"1"')
    expect(res.statusCode).toBe(200)
    expect(res.json().email).toBeNull()
    expect((await patch({ last_name: '' }, '"2"')).statusCode).toBe(422)
    const archived = await t.app.inject({
      method: 'POST',
      url: `/v1/contacts/${c.id}/archive`,
      headers: { authorization: sales, 'if-match': '"2"', 'idempotency-key': randomUUID() },
    })
    expect(archived.statusCode).toBe(200)
    expect((await patch({ last_name: 'Nové' }, '"3"')).statusCode).toBe(409)
  })

  it('kontakt se zámkem výmazu nelze upravit (ADR-83)', async () => {
    const c = (await post('/v1/contacts', { last_name: 'Zamčený', owner_id: SALES })).json()
    await t.db.updateTable('core.contacts').set({ erasure_pending: true }).where('id', '=', c.id).execute()
    const res = await t.app.inject({ method: 'PATCH', url: `/v1/contacts/${c.id}`, headers: { authorization: sales, 'if-match': '"1"' }, payload: { last_name: 'Jiný' } })
    expect(res.statusCode).toBe(409)
  })

  it('cizí kontakt je pro obchodníka 404', async () => {
    const c = (await post('/v1/contacts', { last_name: 'Cizí', owner_id: OTHER }, () => other)).json()
    const res = await t.app.inject({ method: 'GET', url: `/v1/contacts/${c.id}`, headers: { authorization: sales } })
    expect(res.statusCode).toBe(404)
  })
})
