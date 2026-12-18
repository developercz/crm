import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const ADMIN = randomUUID()
const RO = randomUUID()

describe.skipIf(!DATABASE_URL)('čtení auditu listAuditEvents s filtry a kurzorem (ADR-139)', () => {
  let t: TestApp
  const auth: Record<string, string> = {}
  const get = (url: string, who = 'admin') => t.app.inject({ method: 'GET', url, headers: { authorization: auth[who]! } })

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    auth.admin = `Bearer ${await t.token(ADMIN, ['admin'])}`
    auth.ro = `Bearer ${await t.token(RO, ['readonly'])}`
    await get('/v1/users/me')
    await get('/v1/users/me', 'ro')
    // Tři odmítnutí uživatele RO vytvoří tři auditní záznamy s outcome denied.
    for (let i = 0; i < 3; i++) await t.app.inject({ method: 'POST', url: '/v1/accounts', headers: { authorization: auth.ro!, 'idempotency-key': randomUUID() }, payload: { name: `Firma ${i}`, owner_id: RO } })
  })
  afterAll(async () => {
    await t?.close()
  })

  it('filtruje podle actor_id, outcome a action', async () => {
    const res = await get(`/v1/audit?limit=50&actor_id=${RO}&outcome=denied&action=permission.denied`)
    expect(res.statusCode).toBe(200)
    const items = res.json().items
    expect(items).toHaveLength(3)
    for (const i of items) expect(i).toMatchObject({ actor_id: RO, outcome: 'denied', action: 'permission.denied', entity_type: 'operation', entity_id: 'createAccount' })
    expect((await get(`/v1/audit?limit=50&actor_id=${RO}&outcome=success`)).json().items).toEqual([])
  })

  it('stránkuje kurzorem od nejnovějších bez duplicit a bez mezer', async () => {
    const all = (await get(`/v1/audit?limit=50&actor_id=${RO}`)).json().items as { id: number; occurred_at: string }[]
    const p1 = (await get(`/v1/audit?limit=2&actor_id=${RO}`)).json()
    expect(p1.items.map((i: { id: number }) => i.id)).toEqual(all.slice(0, 2).map((i) => i.id))
    expect(p1.next_cursor).toBeTruthy()
    const p2 = (await get(`/v1/audit?limit=2&actor_id=${RO}&cursor=${p1.next_cursor}`)).json()
    expect(p2.items.map((i: { id: number }) => i.id)).toEqual(all.slice(2, 4).map((i) => i.id))
    const ids = all.map((i) => i.id)
    expect(ids).toEqual([...ids].sort((a, b) => b - a))
  })

  it('filtruje podle časového rozsahu from a to a čtení auditu se zapíše', async () => {
    const future = new Date(Date.now() + 3_600_000).toISOString()
    expect((await get(`/v1/audit?limit=50&actor_id=${RO}&from=${future}`)).json().items).toEqual([])
    expect((await get(`/v1/audit?limit=50&actor_id=${RO}&to=${future}`)).json().items.length).toBeGreaterThan(0)
    const past = new Date(Date.now() - 3_600_000).toISOString()
    expect((await get(`/v1/audit?limit=50&actor_id=${RO}&to=${past}`)).json().items).toEqual([])
    const reads = await t.db.selectFrom('platform.audit_events').select('changed_fields').where('action', '=', 'audit.read').where('actor_id', '=', ADMIN).execute()
    expect(reads.some((r) => r.changed_fields.includes('actor_id') && r.changed_fields.includes('from'))).toBe(true)
  })

  it('čtení auditu bez oprávnění je odmítnuto', async () => {
    expect((await get('/v1/audit?limit=5', 'ro')).statusCode).toBe(403)
  })
})
