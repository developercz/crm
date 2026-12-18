import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const SALES = randomUUID()

describe.skipIf(!DATABASE_URL)('řazení seznamů podle sloupce (ADR-125)', () => {
  let t: TestApp
  let sales: string
  let admin: string
  let pipeline: { id: string; stages: { id: string; name: string }[] }
  let accountId: string

  const req = (method: string, url: string, who: string, payload?: object) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: who, ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}) },
      ...(payload ? { payload } : {}),
    })

  // Projde všechny stránky po dvou záznamech, aby se ověřil i kurzor.
  const all = async (url: string) => {
    const out: Record<string, unknown>[] = []
    let cursor: string | null = null
    do {
      const res = await req('GET', `${url}&limit=2${cursor ? `&cursor=${cursor}` : ''}`, sales)
      expect(res.statusCode).toBe(200)
      const body = res.json()
      out.push(...body.items)
      cursor = body.next_cursor
    } while (cursor)
    return out
  }

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    sales = `Bearer ${await t.token(SALES, ['sales'])}`
    admin = `Bearer ${await t.token(randomUUID(), ['admin'])}`
    for (const name of ['Dvořák', 'Chalupa', 'Čáp', 'Adam', 'Ivan', 'Cibulka', 'Hora']) await req('POST', '/v1/accounts', sales, { name, owner_id: SALES })
    accountId = (await req('GET', '/v1/accounts?q=Adam', sales)).json().items[0].id
    pipeline = (
      await req('POST', '/v1/pipelines', admin, {
        name: 'Řazení',
        stages: [
          { name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10 },
          { name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 20, is_won: true },
          { name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 30, is_lost: true },
        ],
      })
    ).json()
    const deals: [string, string, string | null][] = [
      ['A', '500.00', '2027-03-01'],
      ['B', '90.00', null],
      ['C', '1000.00', '2027-01-15'],
      ['D', '500.00', null],
      ['E', '20.00', '2027-02-01'],
    ]
    for (const [name, amount, close] of deals) {
      const res = await req('POST', '/v1/deals', sales, {
        name,
        account_id: accountId,
        pipeline_id: pipeline.id,
        stage_id: pipeline.stages.find((s) => s.name === 'Kvalifikace')!.id,
        amount: { amount, currency: 'CZK' },
        owner_id: SALES,
        ...(close ? { expected_close_date: close } : {}),
      })
      expect(res.statusCode).toBe(201)
    }
  })
  afterAll(async () => {
    await t?.close()
  })

  it('řadí text podle jazyka firmy, takže Č je za C a Ch za H', async () => {
    const names = (await all('/v1/accounts?sort=name')).map((a) => a.name)
    expect(names).toEqual(['Adam', 'Cibulka', 'Čáp', 'Dvořák', 'Hora', 'Chalupa', 'Ivan'])
    const desc = (await all('/v1/accounts?sort=-name')).map((a) => a.name)
    expect(desc).toEqual(['Ivan', 'Chalupa', 'Hora', 'Dvořák', 'Čáp', 'Cibulka', 'Adam'])
  })

  it('shodné částky rozhoduje id a prázdné datum je na konci v obou směrech', async () => {
    const byAmount = (await all('/v1/deals?sort=-amount')).map((d) => d.name)
    expect(byAmount[0]).toBe('C')
    expect(byAmount.slice(1, 3).sort()).toEqual(['A', 'D'])
    expect(byAmount.slice(3)).toEqual(['B', 'E'])
    const asc = (await all('/v1/deals?sort=expected_close_date')).map((d) => d.name)
    expect(asc.slice(0, 3)).toEqual(['C', 'E', 'A'])
    expect(asc.slice(3).sort()).toEqual(['B', 'D'])
    const desc = (await all('/v1/deals?sort=-expected_close_date')).map((d) => d.name)
    expect(desc.slice(0, 3)).toEqual(['A', 'E', 'C'])
    expect(desc.slice(3).sort()).toEqual(['B', 'D'])
  })

  it('výchozí řazení je od nejnovějšího a přijme kurzor z doby před řazením', async () => {
    const first = (await req('GET', '/v1/accounts?limit=3', sales)).json()
    expect(first.items.map((a: { name: string }) => a.name)).toEqual(['Hora', 'Cibulka', 'Ivan'])
    const last = first.items[2]
    const legacy = Buffer.from(JSON.stringify({ t: last.created_at, id: last.id })).toString('base64url')
    const next = (await req('GET', `/v1/accounts?limit=2&cursor=${legacy}`, sales)).json()
    expect(next.items.map((a: { name: string }) => a.name)).toEqual(['Adam', 'Čáp'])
  })

  it('kurzor jiného řazení a neznámý sloupec vrací 422', async () => {
    const cursor = (await req('GET', '/v1/accounts?limit=2&sort=name', sales)).json().next_cursor
    expect((await req('GET', `/v1/accounts?limit=2&sort=-name&cursor=${cursor}`, sales)).statusCode).toBe(422)
    expect((await req('GET', '/v1/accounts?sort=owner_id', sales)).statusCode).toBe(422)
  })

  it('řadí kontakty a leady podle příjmení', async () => {
    for (const last_name of ['Šimek', 'Svoboda', 'Řehoř', 'Rybář']) {
      await req('POST', '/v1/contacts', sales, { last_name, owner_id: SALES })
      await req('POST', '/v1/leads', sales, { last_name, source: 'web', owner_id: SALES })
    }
    expect((await all('/v1/contacts?sort=last_name')).map((c) => c.last_name)).toEqual(['Rybář', 'Řehoř', 'Svoboda', 'Šimek'])
    expect((await all('/v1/leads?sort=last_name')).map((c) => c.last_name)).toEqual(['Rybář', 'Řehoř', 'Svoboda', 'Šimek'])
  })

  it('kurzor s prázdnou hodnotou u sloupce NOT NULL vrací 422', async () => {
    const forged = Buffer.from(JSON.stringify({ s: 'name', v: null, id: accountId })).toString('base64url')
    expect((await req('GET', `/v1/accounts?sort=name&cursor=${forged}`, sales)).statusCode).toBe(422)
  })

  it('leady podle názvu firmy mají prázdné hodnoty na konci v obou směrech a shodné rozhoduje id', async () => {
    const names: [string, string | null][] = [['L1', 'Čech'], ['L2', null], ['L3', 'Adam s.r.o.'], ['L4', 'Čech'], ['L5', null]]
    for (const [last_name, company_name] of names) {
      const res = await req('POST', '/v1/leads', sales, { last_name, source: 'web', owner_id: SALES, ...(company_name ? { company_name } : {}) })
      expect(res.statusCode).toBe(201)
    }
    const mine = (items: Record<string, unknown>[]) => items.filter((l) => /^L[1-5]$/.test(String(l.last_name)))
    const asc = mine(await all('/v1/leads?sort=company_name'))
    expect(asc.map((l) => l.company_name)).toEqual(['Adam s.r.o.', 'Čech', 'Čech', undefined, undefined])
    const desc = mine(await all('/v1/leads?sort=-company_name'))
    expect(desc.map((l) => l.company_name)).toEqual(['Čech', 'Čech', 'Adam s.r.o.', undefined, undefined])
    const ids = asc.map((l) => l.id as string)
    expect(ids.slice(1, 3)).toEqual([...ids.slice(1, 3)].sort())
    expect(new Set(ids).size).toBe(5)
  })

  it('uložený pohled nese řazení jako ostatní parametry seznamu (ADR-121)', async () => {
    const res = await req('POST', '/v1/views', sales, {
      entity_type: 'deal',
      name: 'Podle částky',
      visibility: 'private',
      filters: { sort: '-amount', status: 'open' },
      columns: [],
    })
    expect(res.statusCode).toBe(201)
    expect(res.json().filters).toEqual({ sort: '-amount', status: 'open' })
    const bad = await req('POST', '/v1/views', sales, {
      entity_type: 'deal',
      name: 'Špatně',
      visibility: 'private',
      filters: { sort: 'owner_id' },
      columns: [],
    })
    expect(bad.statusCode).toBe(422)
  })
})
