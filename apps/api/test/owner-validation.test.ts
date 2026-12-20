import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const ADMIN = randomUUID()
const ACTIVE = randomUUID()
const INACTIVE = randomUUID()
const czk = (amount: string) => ({ amount, currency: 'CZK' })

// Zápis owner_id a assignee_id ověřuje známého aktivního uživatele, jinak 422 (ADR-138).
// Threat model T09, plán testů bod 16: owner_id neexistujícího uživatele.
describe.skipIf(!DATABASE_URL)('ověření vlastníka a řešitele (ADR-138, ADR-150)', () => {
  let t: TestApp
  let admin: string
  let accountId: string
  let pipeline: { id: string; stages: { id: string; name: string }[] }

  const req = (method: string, url: string, payload?: object, ifMatch?: string) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: admin, ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) },
      ...(payload ? { payload } : {}),
    })
  const expect422 = (res: { statusCode: number; json(): any }, field: string) => {
    expect(res.statusCode).toBe(422)
    expect(res.json().errors).toEqual([{ field, message: 'uživatel neexistuje nebo není aktivní (ADR-138)' }])
  }
  const deactivate = (id: string) => t.db.updateTable('platform.users').set({ active: false, deactivated_at: new Date(), deactivation_cause: 'disabled' }).where('id', '=', id).execute()
  const firstStage = () => pipeline.stages.find((s) => s.name === 'Kvalifikace')!.id
  const dealBody = (owner: string) => ({ name: `Obchod ${randomUUID()}`, account_id: accountId, pipeline_id: pipeline.id, stage_id: firstStage(), amount: czk('10.00'), owner_id: owner })

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    admin = await t.signIn(ADMIN, ['admin'])
    await t.signIn(ACTIVE, ['sales'])
    await t.signIn(INACTIVE, ['sales'])
    await deactivate(INACTIVE)
    accountId = (await req('POST', '/v1/accounts', { name: 'Alfa', owner_id: ACTIVE })).json().id
    pipeline = (
      await req('POST', '/v1/pipelines', {
        name: 'Ověření vlastníka',
        stages: [
          { name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10 },
          { name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 40, is_won: true },
          { name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 50, is_lost: true },
        ],
      })
    ).json()
  })
  afterAll(async () => {
    await t?.close()
  })

  it('založení s neznámým vlastníkem nebo řešitelem vrací 422 u pole ve všech operacích', async () => {
    const unknown = randomUUID()
    expect422(await req('POST', '/v1/accounts', { name: 'Beta', owner_id: unknown }), 'owner_id')
    expect422(await req('POST', '/v1/contacts', { last_name: 'Nový', owner_id: unknown }), 'owner_id')
    expect422(await req('POST', '/v1/leads', { last_name: 'Nový', source: 'web', owner_id: unknown }), 'owner_id')
    expect422(await req('POST', '/v1/deals', dealBody(unknown)), 'owner_id')
    expect422(await req('POST', '/v1/tasks', { title: 'Zavolat', due_at: '2030-01-01T10:00:00Z', assignee_id: unknown }), 'assignee_id')
  })

  it('úprava na neznámého vlastníka nebo řešitele vrací 422 u pole', async () => {
    const unknown = randomUUID()
    const account = (await req('POST', '/v1/accounts', { name: 'Gama', owner_id: ACTIVE })).json()
    expect422(await req('PATCH', `/v1/accounts/${account.id}`, { owner_id: unknown }, '"1"'), 'owner_id')
    const contact = (await req('POST', '/v1/contacts', { last_name: 'Dvořák', owner_id: ACTIVE })).json()
    expect422(await req('PATCH', `/v1/contacts/${contact.id}`, { owner_id: unknown }, '"1"'), 'owner_id')
    const lead = (await req('POST', '/v1/leads', { last_name: 'Malý', source: 'web', owner_id: ACTIVE })).json().lead
    expect422(await req('PATCH', `/v1/leads/${lead.id}`, { owner_id: unknown }, '"1"'), 'owner_id')
    const deal = (await req('POST', '/v1/deals', dealBody(ACTIVE))).json()
    expect422(await req('PATCH', `/v1/deals/${deal.id}`, { owner_id: unknown }, '"1"'), 'owner_id')
    const task = (await req('POST', '/v1/tasks', { title: 'Poslat nabídku', due_at: '2030-01-01T10:00:00Z' })).json()
    expect422(await req('PATCH', `/v1/tasks/${task.id}`, { assignee_id: unknown }, '"1"'), 'assignee_id')
  })

  it('neaktivní uživatel nemůže být nový vlastník ani řešitel, úprava jiného pole záznamu s neaktivním vlastníkem projde', async () => {
    const owner = randomUUID()
    await t.signIn(owner, ['sales'])
    const account = (await req('POST', '/v1/accounts', { name: 'Delta', owner_id: owner })).json()
    const contact = (await req('POST', '/v1/contacts', { last_name: 'Černý', owner_id: owner })).json()
    const lead = (await req('POST', '/v1/leads', { last_name: 'Bílý', source: 'web', owner_id: owner })).json().lead
    const deal = (await req('POST', '/v1/deals', dealBody(owner))).json()
    const task = (await req('POST', '/v1/tasks', { title: 'Schůzka', due_at: '2030-01-01T10:00:00Z', assignee_id: owner })).json()
    await deactivate(owner)

    expect422(await req('POST', '/v1/accounts', { name: 'Epsilon', owner_id: owner }), 'owner_id')
    expect422(await req('POST', '/v1/deals', dealBody(owner)), 'owner_id')
    expect422(await req('POST', '/v1/tasks', { title: 'Další', due_at: '2030-01-01T10:00:00Z', assignee_id: owner }), 'assignee_id')
    expect422(await req('PATCH', `/v1/accounts/${account.id}`, { owner_id: INACTIVE }, '"1"'), 'owner_id')

    // Neaktivní vlastník zůstává vlastníkem a úprava jiného pole projde (ADR-150).
    expect((await req('PATCH', `/v1/accounts/${account.id}`, { name: 'Delta 2' }, '"1"')).statusCode).toBe(200)
    expect((await req('PATCH', `/v1/contacts/${contact.id}`, { last_name: 'Černá' }, '"1"')).statusCode).toBe(200)
    expect((await req('PATCH', `/v1/leads/${lead.id}`, { last_name: 'Bílá' }, '"1"')).statusCode).toBe(200)
    expect((await req('PATCH', `/v1/deals/${deal.id}`, { name: 'Obchod upravený' }, '"1"')).statusCode).toBe(200)
    expect((await req('PATCH', `/v1/tasks/${task.id}`, { title: 'Schůzka upravená' }, '"1"')).statusCode).toBe(200)
    // Stejná hodnota vlastníka se za změnu nepočítá, takže projde i s neaktivním vlastníkem.
    expect((await req('PATCH', `/v1/accounts/${account.id}`, { owner_id: owner }, '"2"')).statusCode).toBe(200)
    // Předání aktivnímu uživateli projde.
    expect((await req('PATCH', `/v1/deals/${deal.id}`, { owner_id: ACTIVE }, '"2"')).json().owner_id).toBe(ACTIVE)
  })

  it('lead bez vlastníka projde a úkol bez řešitele se přidělí autorovi', async () => {
    const lead = await req('POST', '/v1/leads', { last_name: 'Bez vlastníka', source: 'web' })
    expect(lead.statusCode).toBe(201)
    expect(lead.json().lead.owner_id).toBeNull()
    const task = await req('POST', '/v1/tasks', { title: 'Vlastní', due_at: '2030-01-01T10:00:00Z' })
    expect(task.statusCode).toBe(201)
    expect(task.json().assignee_id).toBe(ADMIN)
  })

  it('konverze leadu s neaktivním vlastníkem vrací 422 u owner_id a nic nezaloží (ADR-138)', async () => {
    const owner = randomUUID()
    await t.signIn(owner, ['sales'])
    const lead = (await req('POST', '/v1/leads', { first_name: 'Eva', last_name: 'Konverzní', source: 'web', owner_id: owner, company_name: `Firma ${randomUUID()}` })).json().lead
    expect((await req('POST', `/v1/leads/${lead.id}/status`, { status: 'qualified' }, '"1"')).statusCode).toBe(200)
    await deactivate(owner)
    const accountsBefore = await t.db.selectFrom('core.accounts').select('id').where('owner_id', '=', owner).execute()
    expect422(await req('POST', `/v1/leads/${lead.id}/convert`, { deal_amount: czk('100.00'), pipeline_id: pipeline.id }, '"2"'), 'owner_id')
    expect(await t.db.selectFrom('core.accounts').select('id').where('owner_id', '=', owner).execute()).toEqual(accountsBefore)
    expect(await t.db.selectFrom('core.contacts').select('id').where('owner_id', '=', owner).execute()).toEqual([])
    expect(await t.db.selectFrom('deals.deals').select('id').where('owner_id', '=', owner).execute()).toEqual([])
    const after = (await req('GET', `/v1/leads/${lead.id}`)).json()
    expect(after).toMatchObject({ status: 'qualified', version: 2 })
    // Po předání leadu aktivnímu vlastníkovi konverze projde.
    expect((await req('PATCH', `/v1/leads/${lead.id}`, { owner_id: ACTIVE }, '"2"')).statusCode).toBe(200)
    expect((await req('POST', `/v1/leads/${lead.id}/convert`, { deal_amount: czk('100.00'), pipeline_id: pipeline.id }, '"3"')).statusCode).toBe(200)
  })
  it('fronta záznamů neaktivních vlastníků: filtr owner_inactive v seznamech firem, kontaktů, leadů a obchodů (ADR-150)', async () => {
    const owner = randomUUID()
    await t.signIn(owner, ['sales'])
    const account = (await req('POST', '/v1/accounts', { name: `Fronta ${randomUUID()}`, owner_id: owner })).json()
    const contact = (await req('POST', '/v1/contacts', { last_name: 'Frontový', owner_id: owner })).json()
    const lead = (await req('POST', '/v1/leads', { last_name: 'Frontový', source: 'web', owner_id: owner })).json().lead
    const ownerless = (await req('POST', '/v1/leads', { last_name: 'Bez vlastníka', source: 'web' })).json().lead
    const deal = (await req('POST', '/v1/deals', dealBody(owner))).json()
    const active = (await req('POST', '/v1/accounts', { name: `Aktivní ${randomUUID()}`, owner_id: ACTIVE })).json()
    await deactivate(owner)
    const ids = async (url: string) => (await req('GET', url)).json().items.map((i: { id: string }) => i.id) as string[]

    const inactiveAccounts = await ids('/v1/accounts?owner_inactive=true&limit=200')
    expect(inactiveAccounts).toContain(account.id)
    expect(inactiveAccounts).not.toContain(active.id)
    expect(await ids('/v1/accounts?owner_inactive=false&limit=200')).not.toContain(account.id)
    expect(await ids('/v1/contacts?owner_inactive=true&limit=200')).toContain(contact.id)
    const inactiveLeads = await ids('/v1/leads?owner_inactive=true&limit=200')
    expect(inactiveLeads).toContain(lead.id)
    expect(inactiveLeads).not.toContain(ownerless.id)
    const otherLeads = await ids('/v1/leads?owner_inactive=false&limit=200')
    expect(otherLeads).toContain(ownerless.id)
    expect(otherLeads).not.toContain(lead.id)
    expect(await ids('/v1/deals?owner_inactive=true&limit=200')).toContain(deal.id)
    expect(await ids('/v1/deals?owner_inactive=false&limit=200')).not.toContain(deal.id)
    // Neplatná hodnota filtru vrací 422 jako u ostatních parametrů.
    expect((await req('GET', '/v1/accounts?owner_inactive=ano')).statusCode).toBe(422)
  })
})
