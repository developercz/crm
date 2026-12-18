import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const ADMIN = randomUUID()
const SALES = randomUUID()
const RO = randomUUID()

describe.skipIf(!DATABASE_URL)('audit odmítnutí 403 (ADR-149)', () => {
  let t: TestApp
  const auth: Record<string, string> = {}
  const req = (method: string, url: string, who: string, payload?: object) =>
    t.app.inject({ method: method as 'POST', url, headers: { authorization: auth[who]!, ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}) }, ...(payload ? { payload } : {}) })
  const denied = (where: Record<string, string>) => {
    let q = t.db.selectFrom('platform.audit_events').selectAll().where('outcome', '=', 'denied')
    for (const [k, v] of Object.entries(where)) q = q.where(k as 'action', '=', v)
    return q.execute()
  }

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    auth.admin = `Bearer ${await t.token(ADMIN, ['admin'])}`
    auth.ro = `Bearer ${await t.token(RO, ['readonly'])}`
    auth.sales = `Bearer ${await t.token(SALES, ['sales'])}`
    for (const who of ['admin', 'sales', 'ro']) await req('GET', '/v1/users/me', who)
  })
  afterAll(async () => {
    await t?.close()
  })

  it('403 u zápisu zapíše permission.denied s operací a chybějícím oprávněním, bez těla požadavku', async () => {
    const secret = 'Tajný-název-firmy-123'
    const res = await req('POST', '/v1/accounts', 'ro', { name: secret, owner_id: RO })
    expect(res.statusCode).toBe(403)
    const rows = await denied({ action: 'permission.denied', actor_id: RO })
    expect(rows).toHaveLength(1)
    const [row] = rows
    expect(row).toMatchObject({ actor_type: 'user', entity_type: 'operation', outcome: 'denied', reason: null })
    expect(row!.entity_id).toBe('createAccount')
    expect(row!.changed_fields).toEqual(['crm:accounts:write'])
    expect(row!.changed_fields.length).toBeGreaterThan(0)
    expect(row!.changed_fields.every((p) => /^crm:[a-z_]+:[a-z_]+$/.test(p))).toBe(true)
    expect(row!.correlation_id).toBeTruthy()
    expect(JSON.stringify(row)).not.toContain(secret)
  })

  it('401 se neaudituje', async () => {
    const before = (await t.db.selectFrom('platform.audit_events').select('id').execute()).length
    const res = await t.app.inject({ method: 'GET', url: '/v1/audit', headers: { authorization: 'Bearer neplatny' } })
    expect(res.statusCode).toBe(401)
    expect((await t.db.selectFrom('platform.audit_events').select('id').execute()).length).toBe(before)
  })

  it('tělo e-mailu bez oprávnění: mail.body_read denied s id aktivity, neplatné id dá entity_id null', async () => {
    const id = randomUUID()
    expect((await req('GET', `/v1/activities/${id}/body`, 'sales')).statusCode).toBe(403)
    expect(await denied({ action: 'mail.body_read', entity_id: id })).toHaveLength(1)
    expect((await req('GET', '/v1/activities/neni-uuid/body', 'sales')).statusCode).toBe(403)
    const bad = await denied({ action: 'mail.body_read' })
    expect(bad.filter((r) => r.entity_id === null)).toHaveLength(1)
    expect(bad.some((r) => r.entity_id === 'neni-uuid')).toBe(false)
  })

  it('filtr outcome vrátí jen odmítnutí a neplatná hodnota je 422', async () => {
    const res = await req('GET', '/v1/audit?outcome=denied&limit=100', 'admin')
    expect(res.statusCode).toBe(200)
    const items = res.json().items as { outcome: string }[]
    expect(items.length).toBeGreaterThan(0)
    expect(items.every((i) => i.outcome === 'denied')).toBe(true)
    const ok = (await req('GET', '/v1/audit?outcome=success&limit=100', 'admin')).json().items as { outcome: string }[]
    expect(ok.every((i) => i.outcome === 'success')).toBe(true)
    expect((await req('GET', '/v1/audit?outcome=nonsense', 'admin')).statusCode).toBe(422)
  })

  it('selhání zápisu auditu: u x-audit-denied 503, u ostatních operací zůstane 403', async () => {
    // Zápis odmítnutí rozbije omezení přidané vlastníkem schématu, role API na DDL nemá právo.
    const dbName = (await sql<{ n: string }>`select current_database() as n`.execute(t.db)).rows[0]!.n
    const owner = new pg.Client({ connectionString: DATABASE_URL!.replace(/\/[^/]*$/, `/${dbName}`) })
    await owner.connect()
    await owner.query("ALTER TABLE platform.audit_events ADD CONSTRAINT test_no_denied CHECK (outcome <> 'denied') NOT VALID")
    try {
      const id = randomUUID()
      const mail = await req('GET', `/v1/activities/${id}/body`, 'sales')
      expect(mail.statusCode).toBe(503)
      expect(mail.json().title).toBe('Odmítnutí se nepodařilo zapsat do auditu')
      expect((await req('POST', '/v1/accounts', 'ro', { name: 'x', owner_id: RO })).statusCode).toBe(403)
      expect(await denied({ entity_id: id })).toHaveLength(0)
    } finally {
      await owner.query('ALTER TABLE platform.audit_events DROP CONSTRAINT test_no_denied')
      await owner.end()
    }
  })
})
