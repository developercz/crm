import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { contract, createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const SALES = randomUUID()
const LONER = randomUUID()
const TEAM = randomUUID()
const czk = (amount: string) => ({ amount, currency: 'CZK' })

describe.skipIf(!DATABASE_URL)('konverze leadu (ADR-31, ADR-66, ADR-72)', () => {
  let t: TestApp
  let sales: string
  let loner: string
  let admin: string
  let pipeline: { id: string; stages: { id: string; name: string }[] }

  const req = (method: string, url: string, who: string, payload?: object, ifMatch?: string) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: who, ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) },
      ...(payload ? { payload } : {}),
    })

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    sales = `Bearer ${await t.token(SALES, ['sales'])}`
    loner = `Bearer ${await t.token(LONER, ['sales'])}`
    admin = `Bearer ${await t.token(randomUUID(), ['admin'])}`
    await t.db.insertInto('org.teams').values({ id: TEAM, name: 'Prodej', status: 'active', version: 1 } as never).execute()
    await req('POST', '/v1/org/assignments', admin, { user_id: SALES, team_id: TEAM, valid_from: '2020-01-01', reason: 'nástup' })
    pipeline = (
      await req('POST', '/v1/pipelines', admin, {
        name: 'Týmová',
        team_id: TEAM,
        stages: [
          { name: 'Archivovaná', probability: 0.05, forecast_category: 'pipeline', order: 5, archived: true },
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

  const qualifiedLead = async (who = sales, owner = SALES, extra: object = { company_name: 'Gama s.r.o.' }) => {
    const lead = (await req('POST', '/v1/leads', who, { first_name: 'Eva', last_name: 'Malá', email: 'eva@gama.cz', source: 'web', owner_id: owner, ...extra })).json().lead
    await req('POST', `/v1/leads/${lead.id}/status`, who, { status: 'qualified' }, '"1"')
    return lead as { id: string }
  }
  const convert = (id: string, payload: object, who = sales, version = 2) => req('POST', `/v1/leads/${id}/convert`, who, payload, `"${version}"`)

  it('založí firmu, kontakt a obchod v první otevřené fázi pipeline týmu vlastníka', async () => {
    const lead = await qualifiedLead()
    const res = await convert(lead.id, { deal_amount: czk('50000.00') })
    expect(res.statusCode).toBe(200)
    expect(res.headers.etag).toBe('"3"')
    const body = res.json()
    expect(contract.validateSchema('Lead', body.lead)).toEqual([])
    expect(body.lead).toMatchObject({ status: 'converted', converted_account_id: body.account_id, converted_contact_id: body.contact_id, converted_deal_id: body.deal_id })
    expect(body.transferred_process_ids).toEqual([])
    const deal = (await req('GET', `/v1/deals/${body.deal_id}`, sales)).json()
    expect(deal).toMatchObject({ name: 'Gama s.r.o.', pipeline_id: pipeline.id, stage_id: pipeline.stages.find((s) => s.name === 'Kvalifikace')!.id, primary_contact_id: body.contact_id, owner_id: SALES })
    const contact = (await req('GET', `/v1/contacts/${body.contact_id}`, sales)).json()
    expect(contact).toMatchObject({ last_name: 'Malá', email: 'eva@gama.cz', account_id: body.account_id })
    // Leady z konverze pro stránku firmy (ADR-124).
    const fromAccount = (await req('GET', `/v1/leads?converted_account_id=${body.account_id}`, sales)).json().items
    expect(fromAccount.map((l: { id: string }) => l.id)).toEqual([lead.id])
    const events = (await t.db.selectFrom('platform.outbox').select(['type', 'aggregate_id']).where('aggregate_id', 'in', [lead.id, body.account_id, body.contact_id, body.deal_id]).execute()).map((e) => e.type)
    expect(events).toEqual(expect.arrayContaining(['lead.converted', 'account.created', 'contact.created', 'deal.created']))
    expect((await convert(lead.id, { deal_amount: czk('1.00') }, sales, 3)).statusCode).toBe(409)
  })

  it('použije existující firmu a kontakt a bez obchodu vrátí deal_id null', async () => {
    const account = (await req('POST', '/v1/accounts', sales, { name: 'Existující', owner_id: SALES })).json()
    const contact = (await req('POST', '/v1/contacts', sales, { last_name: 'Existující', owner_id: SALES, account_id: account.id })).json()
    const lead = await qualifiedLead(sales, SALES, {})
    const res = await convert(lead.id, { account_id: account.id, contact_id: contact.id, create_deal: false })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ account_id: account.id, contact_id: contact.id, deal_id: null })
  })

  it('odmítne nekvalifikovaný lead, chybějící částku, chybějící název firmy a neurčitelnou pipeline', async () => {
    const fresh = (await req('POST', '/v1/leads', sales, { last_name: 'Nový', source: 'web', owner_id: SALES, company_name: 'X' })).json().lead
    expect((await convert(fresh.id, { deal_amount: czk('1.00') }, sales, 1)).statusCode).toBe(409)
    expect((await convert((await qualifiedLead()).id, {})).statusCode).toBe(422)
    expect((await convert((await qualifiedLead(sales, SALES, {})).id, { deal_amount: czk('1.00') })).statusCode).toBe(422)
    const lonely = await qualifiedLead(loner, LONER)
    const res = await convert(lonely.id, { deal_amount: czk('1.00') }, loner)
    expect(res.statusCode).toBe(422)
    expect(res.json().errors[0].field).toBe('pipeline_id')
    expect((await convert(lonely.id, { deal_amount: czk('1.00'), pipeline_id: pipeline.id }, loner)).statusCode).toBe(200)
  })

  it('bez crm:accounts:write vyžaduje existující firmu (podmíněné oprávnění)', async () => {
    const perms = ['crm:leads:read', 'crm:leads:write', 'crm:contacts:read', 'crm:contacts:write', 'crm:accounts:read', 'crm:deals:read', 'crm:deals:write']
    await t.db.insertInto('platform.role_permissions').values({ role: 'sales', permissions: perms, version: 2, changed_by: null, changed_at: new Date() }).execute()
    try {
      const account = (await req('POST', '/v1/accounts', admin, { name: 'Pro konverzi', owner_id: SALES })).json()
      const lead = await qualifiedLead()
      const denied = await convert(lead.id, { deal_amount: czk('1.00') })
      expect(denied.statusCode).toBe(403)
      expect(denied.json().detail).toContain('crm:accounts:write')
      expect((await convert(lead.id, { deal_amount: czk('1.00'), account_id: account.id })).statusCode).toBe(200)
    } finally {
      await t.db.deleteFrom('platform.role_permissions').where('role', '=', 'sales').execute()
    }
  })

  it('zamčený kontakt nelze použít (ADR-98)', async () => {
    const contact = (await req('POST', '/v1/contacts', sales, { last_name: 'Zamčený', owner_id: SALES })).json()
    await t.db.updateTable('core.contacts').set({ erasure_pending: true }).where('id', '=', contact.id).execute()
    const lead = await qualifiedLead()
    expect((await convert(lead.id, { contact_id: contact.id, create_deal: false })).statusCode).toBe(409)
  })
})
