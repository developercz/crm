import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { contract, createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const SALES = randomUUID()
const OTHER = randomUUID()

describe.skipIf(!DATABASE_URL)('leady a číselníky (ADR-31, ADR-44, ADR-47, ADR-69)', () => {
  let t: TestApp
  let sales: string
  let other: string
  let admin: string
  let readonly: string

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    sales = `Bearer ${await t.token(SALES, ['sales'])}`
    other = `Bearer ${await t.token(OTHER, ['sales'])}`
    admin = `Bearer ${await t.token(randomUUID(), ['admin'])}`
    readonly = `Bearer ${await t.token(randomUUID(), ['readonly'])}`
  })
  afterAll(async () => {
    await t?.close()
  })

  const createLead = (payload: object, who = sales) =>
    t.app.inject({ method: 'POST', url: '/v1/leads', headers: { authorization: who, 'idempotency-key': randomUUID() }, payload })
  const status = (id: string, payload: object, ifMatch: string, who = sales) =>
    t.app.inject({ method: 'POST', url: `/v1/leads/${id}/status`, headers: { authorization: who, 'if-match': ifMatch, 'idempotency-key': randomUUID() }, payload })

  it('založí lead se lhůtou první reakce podle politiky', async () => {
    const before = Date.now()
    const res = await createLead({ last_name: 'Novák', source: 'web', owner_id: SALES })
    expect(res.statusCode).toBe(201)
    const { lead, duplicate_candidate_ids } = res.json()
    expect(contract.validateSchema('Lead', lead)).toEqual([])
    expect(duplicate_candidate_ids).toEqual([])
    const due = new Date(lead.first_response_due_at).getTime()
    expect(due - before).toBeGreaterThanOrEqual(24 * 3_600_000 - 1000)
    expect(due - before).toBeLessThan(24 * 3_600_000 + 60_000)
  })

  it('zdroj marketing: lead z předání Marketingu nese zdroj v odpovědi, detailu i události (ADR-317)', async () => {
    const res = await createLead({ last_name: 'Předaný', email: 'predany@example.cz', source: 'marketing' })
    expect(res.statusCode).toBe(201)
    const lead = res.json().lead
    expect(contract.validateSchema('Lead', lead)).toEqual([])
    expect(lead.source).toBe('marketing')
    const ev = await t.db.selectFrom('platform.outbox').select('data').where('aggregate_id', '=', lead.id).where('type', '=', 'lead.created').executeTakeFirstOrThrow()
    expect(ev.data).toMatchObject({ lead_id: lead.id, source: 'marketing' })
    expect((await t.app.inject({ method: 'GET', url: `/v1/leads/${lead.id}`, headers: { authorization: sales } })).json().source).toBe('marketing')
    expect((await createLead({ last_name: 'Neznámý', source: 'newsletter' })).statusCode).toBe(422)
  })

  it('projde stavovým modelem, diskvalifikace vyžaduje aktivní kód a znovuotevření oprávnění', async () => {
    const lead = (await createLead({ last_name: 'Stavy', source: 'manual', owner_id: SALES })).json().lead
    expect((await status(lead.id, { status: 'contacted' }, '"1"')).statusCode).toBe(200)
    expect((await status(lead.id, { status: 'new' }, '"2"')).statusCode).toBe(409)
    expect((await status(lead.id, { status: 'disqualified' }, '"2"')).statusCode).toBe(422)
    expect((await status(lead.id, { status: 'disqualified', reason_code: 'neexistuje' }, '"2"')).statusCode).toBe(422)
    const dq = await status(lead.id, { status: 'disqualified', reason_code: 'cannot_contact', reason: 'nebere telefon' }, '"2"')
    expect(dq.statusCode).toBe(200)
    expect(dq.json()).toMatchObject({ status: 'disqualified', disqualification_reason_code: 'cannot_contact' })
    expect((await status(lead.id, { status: 'new' }, '"3"')).statusCode).toBe(200)
    const events = await t.db.selectFrom('platform.outbox').select('data').where('aggregate_id', '=', lead.id).where('type', '=', 'lead.status_changed').execute()
    expect(events.map((e) => (e.data as { to_status: string }).to_status)).toEqual(['contacted', 'disqualified', 'new'])
  })

  it('bez crm:leads:reopen nelze diskvalifikovaný lead znovu otevřít (ADR-69)', async () => {
    await t.db.insertInto('platform.role_permissions').values({ role: 'sales', permissions: ['crm:leads:read', 'crm:leads:write'], version: 2, changed_by: null, changed_at: new Date() }).execute()
    try {
      const lead = (await createLead({ last_name: 'Reopen', source: 'web', owner_id: SALES })).json().lead
      await status(lead.id, { status: 'disqualified', reason_code: 'lost' }, '"1"')
      expect((await status(lead.id, { status: 'new' }, '"2"')).statusCode).toBe(403)
    } finally {
      await t.db.deleteFrom('platform.role_permissions').where('role', '=', 'sales').execute()
    }
  })

  it('kvalifikace vyžaduje vlastníka a lead bez vlastníka vidí všichni', async () => {
    const lead = (await createLead({ last_name: 'Bez vlastníka', source: 'import' })).json().lead
    expect((await status(lead.id, { status: 'qualified' }, '"1"', other)).statusCode).toBe(409)
    const seen = await t.app.inject({ method: 'GET', url: `/v1/leads/${lead.id}`, headers: { authorization: other } })
    expect(seen.statusCode).toBe(200)
    const owned = (await createLead({ last_name: 'Cizí', source: 'web', owner_id: SALES })).json().lead
    expect((await t.app.inject({ method: 'GET', url: `/v1/leads/${owned.id}`, headers: { authorization: other } })).statusCode).toBe(404)
  })

  it('seznam filtruje podle stavu a otevřenosti (ADR-114)', async () => {
    const owner = randomUUID()
    const who = `Bearer ${await t.token(owner, ['sales'])}`
    const open = (await createLead({ last_name: 'Otevřený', source: 'web', owner_id: owner }, who)).json().lead
    const closed = (await createLead({ last_name: 'Uzavřený', source: 'web', owner_id: owner }, who)).json().lead
    expect((await status(closed.id, { status: 'disqualified', reason_code: 'lost' }, '"1"', who)).statusCode).toBe(200)
    const list = async (query: string) =>
      (await t.app.inject({ method: 'GET', url: `/v1/leads?${query}`, headers: { authorization: who } })).json().items.filter((l: { owner_id: string }) => l.owner_id === owner).map((l: { id: string }) => l.id)
    expect(await list('active=true')).toEqual([open.id])
    expect(await list('active=false')).toEqual([closed.id])
    expect(await list('status=disqualified')).toEqual([closed.id])
    expect(await list('status=new')).toEqual([open.id])
    expect((await t.app.inject({ method: 'GET', url: '/v1/leads?status=lost', headers: { authorization: who } })).statusCode).toBe(422)
  })

  it('číselník: výchozí položky, nový kód, duplicita 409, deaktivace a neznámý jazyk překladu', async () => {
    const list = (await t.app.inject({ method: 'GET', url: '/v1/settings/reason-codes?list=lead_disqualification', headers: { authorization: readonly } })).json()
    expect(list.items.map((i: { code: string }) => i.code)).toEqual(['lost', 'cannot_contact', 'no_longer_interested', 'cancelled'])
    const create = (payload: object) =>
      t.app.inject({ method: 'POST', url: '/v1/settings/reason-codes', headers: { authorization: admin, 'idempotency-key': randomUUID() }, payload })
    expect((await create({ list: 'deal_loss', code: 'timing', label: 'Načasování' })).statusCode).toBe(201)
    expect((await create({ list: 'deal_loss', code: 'timing', label: 'Znovu' })).statusCode).toBe(409)
    expect((await create({ list: 'deal_loss', code: 'budget', label: 'Rozpočet', label_translations: { en: 'Budget' } })).statusCode).toBe(422)
    const off = await t.app.inject({ method: 'PATCH', url: '/v1/settings/reason-codes/lead_disqualification/lost', headers: { authorization: admin, 'if-match': '"1"' }, payload: { active: false } })
    expect(off.statusCode).toBe(200)
    expect(contract.validateSchema('ReasonCode', off.json())).toEqual([])
    const lead = (await createLead({ last_name: 'Deaktivace', source: 'web', owner_id: SALES })).json().lead
    expect((await status(lead.id, { status: 'disqualified', reason_code: 'lost' }, '"1"')).statusCode).toBe(422)
    expect((await create({ list: 'deal_loss', code: 'x1', label: 'Bez oprávnění' })).statusCode).toBe(201)
    const denied = await t.app.inject({ method: 'POST', url: '/v1/settings/reason-codes', headers: { authorization: sales, 'idempotency-key': randomUUID() }, payload: { list: 'deal_loss', code: 'x2', label: 'X' } })
    expect(denied.statusCode).toBe(403)
    // Čtení mimo nastavení vidí každý přihlášený, bez neaktivních kódů a bez údajů o změnách (ADR-220).
    const read = async (query: string) => (await t.app.inject({ method: 'GET', url: `/v1/reason-codes?${query}`, headers: { authorization: readonly } })).json()
    const active = await read('list=lead_disqualification')
    expect(contract.validateSchema('ReasonCodeOptionList', active)).toEqual([])
    expect(active.items.map((i: { code: string }) => i.code)).toEqual(['cannot_contact', 'no_longer_interested', 'cancelled'])
    const all = await read('list=lead_disqualification&include_inactive=true')
    expect(all.items.find((i: { code: string }) => i.code === 'lost')).toMatchObject({ active: false })
    expect(all.items[0]).not.toHaveProperty('changed_by')
    expect(all.items[0]).not.toHaveProperty('version')
    expect((await read('')).items.map((i: { list: string }) => i.list)).toEqual(expect.arrayContaining(['deal_loss', 'lead_disqualification']))
  })
})
