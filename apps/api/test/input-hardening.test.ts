import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const SALES = randomUUID()
const cursor = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')

// Vstupy od klienta se ověří dřív, než se dostanou do SQL, auditu nebo idempotence (revize před pilotem).
describe.skipIf(!DATABASE_URL)('ověření vstupů', () => {
  let t: TestApp
  let auth: string

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    auth = `Bearer ${await t.token(SALES, ['sales'])}`
  })
  afterAll(async () => {
    await t?.close()
  })

  const get = (url: string) => t.app.inject({ method: 'GET', url, headers: { authorization: auth } })

  it('kurzor s hodnotou jiného typu nebo neplatným id vrací 422, ne chybu databáze', async () => {
    for (const c of [
      { s: '-created_at', v: 'x', id: randomUUID() },
      { s: '-created_at', v: new Date().toISOString(), id: 'y' },
      { s: 'name', v: 'Alfa', id: "1' OR '1'='1" },
    ]) {
      const sort = c.s === 'name' ? '&sort=name' : ''
      expect((await get(`/v1/accounts?cursor=${cursor(c)}${sort}`)).statusCode).toBe(422)
    }
    expect((await get(`/v1/deals?sort=amount&cursor=${cursor({ s: 'amount', v: '12abc', id: randomUUID() })}`)).statusCode).toBe(422)
    expect((await get(`/v1/tasks?cursor=${cursor({ t: 'zítra', id: randomUUID() })}`)).statusCode).toBe(422)
    expect((await get(`/v1/tasks?cursor=${cursor({ t: new Date().toISOString(), id: '12' })}`)).statusCode).toBe(422)
  })

  it('hlavička se ověří schématem z kontraktu', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/v1/accounts',
      headers: { authorization: auth, 'idempotency-key': 'k'.repeat(129) },
      payload: { name: 'Dlouhý klíč', owner_id: SALES },
    })
    expect(res.statusCode).toBe(422)
    expect(res.json().errors[0].field).toContain('Idempotency-Key')
  })

  it('correlation_id v auditu volí server, id od klienta se nepřevezme', async () => {
    const given = randomUUID()
    const res = await t.app.inject({
      method: 'POST',
      url: '/v1/accounts',
      headers: { authorization: auth, 'idempotency-key': randomUUID(), 'x-request-id': given },
      payload: { name: 'Korelace', owner_id: SALES },
    })
    expect(res.statusCode).toBe(201)
    const audit = await t.db.selectFrom('platform.audit_events').select('correlation_id').where('entity_id', '=', res.json().id).executeTakeFirstOrThrow()
    expect(audit.correlation_id).not.toBe(given)
  })
})
