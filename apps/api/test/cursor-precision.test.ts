import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const SALES = randomUUID()

// Postgres drží čas na mikrosekundy, objekt Date jen na milisekundy (B15).
// Řádky se shodují na milisekundě a liší se v mikrosekundách, takže kurzor s milisekundami by je přeskočil nebo zopakoval.
describe.skipIf(!DATABASE_URL)('kurzor nese čas v plné přesnosti (B15)', () => {
  let t: TestApp
  let sales: string
  const leadIds: string[] = []
  const taskIds: string[] = []

  const req = (method: string, url: string, who: string, payload?: object) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: who, ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}) },
      ...(payload ? { payload } : {}),
    })

  // Prochází po jednom záznamu a vrací id v pořadí, v jakém přišla.
  const walk = async (url: string) => {
    const out: string[] = []
    let cursor: string | null = null
    do {
      const res = await req('GET', `${url}${url.includes('?') ? '&' : '?'}limit=1${cursor ? `&cursor=${cursor}` : ''}`, sales)
      expect(res.statusCode).toBe(200)
      const body = res.json()
      out.push(...body.items.map((i: { id: string }) => i.id))
      cursor = body.next_cursor
    } while (cursor)
    return out
  }

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    sales = `Bearer ${await t.token(SALES, ['sales'])}`
    for (const last_name of ['A', 'B', 'C', 'D']) {
      const res = await req('POST', '/v1/leads', sales, { last_name, source: 'web', owner_id: SALES })
      expect(res.statusCode).toBe(201)
      leadIds.push(res.json().lead.id)
      const task = await req('POST', '/v1/tasks', sales, { title: `Úkol ${last_name}`, due_at: '2027-01-10T09:00:00Z' })
      expect(task.statusCode).toBe(201)
      taskIds.push(task.json().id)
    }
    // Stejná milisekunda 2027-01-10 09:00:00.123, mikrosekundy 123001 až 123004 (pořadí opačné než id).
    for (const [i, id] of leadIds.entries()) {
      const ts = `2027-01-10 09:00:00.12300${4 - i}+00`
      await sql`UPDATE leads.leads SET created_at = ${ts}::timestamptz WHERE id = ${id}::uuid`.execute(t.db)
    }
    for (const [i, id] of taskIds.entries()) {
      const ts = `2027-01-10 09:00:00.12300${4 - i}+00`
      await sql`UPDATE tasks.tasks SET due_at = ${ts}::timestamptz WHERE id = ${id}::uuid`.execute(t.db)
    }
  })
  afterAll(async () => {
    await t?.close()
  })

  it('řazení podle created_at (sortedPage) vrátí každý řádek právě jednou v obou směrech', async () => {
    const asc = await walk('/v1/leads?sort=created_at')
    expect(asc.filter((id) => leadIds.includes(id))).toEqual([...leadIds].reverse())
    expect(new Set(asc).size).toBe(asc.length)
    const desc = await walk('/v1/leads?sort=-created_at')
    expect(desc.filter((id) => leadIds.includes(id))).toEqual(leadIds)
    expect(new Set(desc).size).toBe(desc.length)
  })

  it('vlastní kurzor seznamu úkolů (due_at) vrátí každý řádek právě jednou', async () => {
    const ids = await walk('/v1/tasks')
    expect(ids.filter((id) => taskIds.includes(id))).toEqual([...taskIds].reverse())
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('starý kurzor jen s milisekundami projde validací', async () => {
    const old = Buffer.from(JSON.stringify({ s: '-created_at', v: '2027-01-10T09:00:00.123Z', id: leadIds[0] })).toString('base64url')
    expect((await req('GET', `/v1/leads?sort=-created_at&limit=1&cursor=${old}`, sales)).statusCode).toBe(200)
    const oldTask = Buffer.from(JSON.stringify({ t: '2027-01-10T09:00:00.123Z', id: taskIds[0] })).toString('base64url')
    expect((await req('GET', `/v1/tasks?limit=1&cursor=${oldTask}`, sales)).statusCode).toBe(200)
    const bad = Buffer.from(JSON.stringify({ s: '-created_at', v: '2027-02-30T09:00:00.123456+00', id: leadIds[0] })).toString('base64url')
    expect((await req('GET', `/v1/leads?sort=-created_at&limit=1&cursor=${bad}`, sales)).statusCode).toBe(422)
  })
})
