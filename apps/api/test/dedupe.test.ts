import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { contract, createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const SALES = randomUUID()
const OTHER = randomUUID()
const ENGINEER = randomUUID()
const czk = (amount: string) => ({ amount, currency: 'CZK' })

describe.skipIf(!DATABASE_URL)('deduplikace, sloučení a vazby (ADR-68, ADR-79, ADR-82, ADR-83)', () => {
  let t: TestApp
  const auth: Record<string, string> = {}
  let pipeline: { id: string; stages: { id: string }[] }

  const req = (method: string, url: string, who: string, payload?: object, ifMatch?: string) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: auth[who]!, ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) },
      ...(payload ? { payload } : {}),
    })
  const candidatesFor = async (recordId: string) => {
    await t.deliver()
    return (await req('GET', '/v1/dedupe/candidates?limit=200', 'admin')).json().items.filter((c: { record_id: string }) => c.record_id === recordId)
  }
  const decide = (c: { id: number; version: number }, payload: object) => req('POST', `/v1/dedupe/candidates/${c.id}/decision`, 'admin', payload, `"${c.version}"`)

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    auth.sales = `Bearer ${await t.token(SALES, ['sales'])}`
    auth.other = `Bearer ${await t.token(OTHER, ['sales'])}`
    auth.engineer = `Bearer ${await t.token(ENGINEER, ['sales'])}`
    auth.admin = `Bearer ${await t.token(randomUUID(), ['admin'])}`
    for (const who of ['sales', 'other', 'engineer', 'admin']) await req('GET', '/v1/users/me', who)
    pipeline = (
      await req('POST', '/v1/pipelines', 'admin', {
        name: 'Dedupe',
        stages: [
          { name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10 },
          { name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 20, is_won: true },
          { name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 30, is_lost: true },
        ],
      })
    ).json()
  })
  afterAll(async () => {
    await t?.close()
  })

  it('kontakty se stejným e-mailem: shoda, sloučení s doplněním polí a přesunem odkazů', async () => {
    const account = (await req('POST', '/v1/accounts', 'sales', { name: `Firma ${randomUUID()}`, owner_id: SALES })).json()
    const a = (await req('POST', '/v1/contacts', 'sales', { last_name: 'Nová', email: 'jana@x.cz', owner_id: SALES })).json()
    const b = (await req('POST', '/v1/contacts', 'sales', { last_name: 'Nová', email: 'JANA@x.cz', phone: '+420601000111', owner_id: SALES, account_id: account.id })).json()
    await req('POST', '/v1/activities', 'sales', { kind: 'call', occurred_at: '2026-12-01T10:00:00Z', contact_id: b.id })
    const task = (await req('POST', '/v1/tasks', 'sales', { title: 'Zavolat', due_at: '2027-01-10T09:00:00Z', related: { contact_id: b.id } })).json()
    const deal = (await req('POST', '/v1/deals', 'sales', { name: 'D', account_id: account.id, primary_contact_id: b.id, pipeline_id: pipeline.id, stage_id: pipeline.stages[0]!.id, amount: czk('1.00'), owner_id: SALES })).json()
    const [c] = await candidatesFor(b.id)
    expect(contract.validateSchema('DedupeCandidate', c)).toEqual([])
    expect(c).toMatchObject({ entity_type: 'contact', candidate_id: a.id, score: 1, status: 'open' })
    expect((await decide({ ...c, version: 9 }, { decision: 'accept' })).statusCode).toBe(412)
    const res = await decide(c, { decision: 'accept' })
    expect(res.statusCode).toBe(200)
    expect(res.json().resolution).toEqual({ action: 'merged', survivor_id: a.id, merged_id: b.id, link_id: null })
    const survivor = (await req('GET', `/v1/contacts/${a.id}`, 'sales')).json()
    expect(survivor).toMatchObject({ phone: '+420601000111', account_id: account.id })
    expect((await req('GET', `/v1/contacts/${b.id}`, 'sales')).json()).toMatchObject({ status: 'archived', merged_into_id: a.id })
    expect((await req('GET', `/v1/activities?contact_id=${a.id}`, 'sales')).json().items).toHaveLength(1)
    expect((await req('GET', `/v1/deals/${deal.id}`, 'sales')).json().primary_contact_id).toBe(a.id)
    // Úkol kontaktu přejde na přeživší kontakt (ADR-316) a seznam úkolů kontaktu ho najde.
    expect((await req('GET', `/v1/tasks/${task.id}`, 'sales')).json().related).toEqual({ contact_id: a.id })
    expect((await req('GET', `/v1/tasks?contact_id=${a.id}`, 'sales')).json().items.map((x: { id: string }) => x.id)).toEqual([task.id])
    expect((await req('GET', `/v1/tasks?contact_id=${b.id}`, 'sales')).json().items).toEqual([])
    // Ke sloučenému kontaktu úkol nevznikne (ADR-172).
    expect((await req('POST', '/v1/tasks', 'sales', { title: 'X', due_at: '2027-01-10T09:00:00Z', related: { contact_id: b.id } })).statusCode).toBe(409)
    expect((await decide(res.json(), { decision: 'reject' })).statusCode).toBe(409)
  })

  it('firmy se stejným názvem: obchody přejdou s historií a deal.account_changed, různé erp_id nebo jen sloučená spárovaná nejdou', async () => {
    const a = (await req('POST', '/v1/accounts', 'sales', { name: 'Omega Trade s.r.o.', owner_id: SALES })).json()
    const b = (await req('POST', '/v1/accounts', 'sales', { name: 'OMEGA trade, s. r. o.', owner_id: SALES })).json()
    const deal = (await req('POST', '/v1/deals', 'sales', { name: 'D', account_id: b.id, pipeline_id: pipeline.id, stage_id: pipeline.stages[0]!.id, amount: czk('1.00'), owner_id: SALES })).json()
    const [c] = await candidatesFor(b.id)
    expect(c).toMatchObject({ candidate_id: a.id, score: 0.8 })
    await t.db.updateTable('core.accounts').set({ erp_id: 'ERP-1' }).where('id', '=', b.id).execute()
    expect((await decide(c, { decision: 'accept' })).statusCode).toBe(422)
    const ok = await decide(c, { decision: 'accept', survivor: 'record' })
    expect(ok.statusCode).toBe(200)
    const moved = (await req('GET', `/v1/deals/${deal.id}`, 'sales')).json()
    expect(moved.account_id).toBe(b.id)
    const dealDb = await t.db.selectFrom('deals.deals').select('account_id').where('id', '=', deal.id).executeTakeFirstOrThrow()
    expect(dealDb.account_id).toBe(b.id)
    expect((await req('GET', `/v1/accounts/${a.id}`, 'sales')).json()).toMatchObject({ status: 'archived', merged_into_id: b.id })
  })

  it('obchody sloučené firmy dostanou záznam historie a událost', async () => {
    const a = (await req('POST', '/v1/accounts', 'sales', { name: 'Sigma a.s.', owner_id: SALES })).json()
    const b = (await req('POST', '/v1/accounts', 'sales', { name: 'Sigma, a. s.', owner_id: SALES })).json()
    const deal = (await req('POST', '/v1/deals', 'sales', { name: 'D', account_id: b.id, pipeline_id: pipeline.id, stage_id: pipeline.stages[0]!.id, amount: czk('1.00'), owner_id: SALES })).json()
    const [c] = await candidatesFor(b.id)
    expect((await decide(c, { decision: 'accept' })).statusCode).toBe(200)
    const d = (await req('GET', `/v1/deals/${deal.id}`, 'sales')).json()
    expect(d).toMatchObject({ account_id: a.id, version: 2 })
    const hist = (await req('GET', `/v1/deals/${deal.id}/history`, 'sales')).json().items.at(-1)
    expect(hist).toMatchObject({ change_type: 'merged_account', cause: 'account_merged', from_account_id: b.id })
    const ev = await t.db.selectFrom('platform.outbox').select('data').where('aggregate_id', '=', deal.id).where('type', '=', 'deal.account_changed').executeTakeFirstOrThrow()
    expect(ev.data).toEqual({ deal_id: deal.id, from_account_id: b.id, to_account_id: a.id, cause: 'account_merged' })
  })

  it('duplicity při založení leadu jen v rozsahu dat, sloučení leadů zruší souběžný podproces (ADR-82, ADR-83)', async () => {
    const first = (await req('POST', '/v1/leads', 'sales', { last_name: 'Dvojník', email: 'dvojnik@x.cz', source: 'web', owner_id: SALES })).json().lead
    const mine = (await req('POST', '/v1/leads', 'sales', { last_name: 'Dvojník', email: 'dvojnik@x.cz', source: 'web', owner_id: SALES })).json()
    expect(mine.duplicate_candidate_ids).toEqual([first.id])
    const theirs = (await req('POST', '/v1/leads', 'other', { last_name: 'Dvojník', email: 'dvojnik@x.cz', source: 'web', owner_id: OTHER })).json()
    expect(theirs.duplicate_candidate_ids).toEqual([])
    const p1 = (await req('POST', '/v1/processes', 'sales', { type: 'presales', parent_type: 'lead', parent_id: first.id, assignee_id: ENGINEER })).json()
    const p2 = (await req('POST', '/v1/processes', 'sales', { type: 'presales', parent_type: 'lead', parent_id: mine.lead.id, assignee_id: ENGINEER })).json()
    const c = (await candidatesFor(mine.lead.id)).find((x: { candidate_id: string }) => x.candidate_id === first.id)
    expect((await decide(c, { decision: 'accept' })).statusCode).toBe(200)
    const moved = (await req('GET', `/v1/processes/${p2.id}`, 'sales')).json()
    expect(moved).toMatchObject({ parent_id: first.id, status: 'cancelled' })
    expect((await req('GET', `/v1/processes/${p1.id}`, 'sales')).json().status).toBe('active')
    expect((await req('GET', `/v1/leads/${mine.lead.id}`, 'sales')).json().merged_into_id).toBe(first.id)
  })

  it('politika link vytvoří vazbu, ruční duplicita 409, vazba se při sloučení přesune (ADR-79, ADR-102)', async () => {
    const current = await req('GET', '/v1/settings/policies', 'admin')
    await req('PATCH', '/v1/settings/policies', 'admin', { values: { dedupe_accept_action: 'link' }, reason: 'pobočky' }, current.headers.etag as string)
    const a = (await req('POST', '/v1/contacts', 'sales', { last_name: 'Pobočka', email: 'pobocka@x.cz', owner_id: SALES })).json()
    const b = (await req('POST', '/v1/contacts', 'sales', { last_name: 'Pobočka', email: 'pobocka@x.cz', owner_id: SALES })).json()
    const [c] = await candidatesFor(b.id)
    const res = await decide(c, { decision: 'accept' })
    expect(res.json().resolution.action).toBe('linked')
    const links = (await req('GET', `/v1/record-links?entity_type=contact&record_id=${a.id}`, 'sales')).json().items
    expect(links).toHaveLength(1)
    expect(contract.validateSchema('RecordLink', links[0])).toEqual([])
    expect((await req('POST', '/v1/record-links', 'admin', { entity_type: 'contact', record_ids: [b.id, a.id] })).statusCode).toBe(409)
    expect((await req('GET', `/v1/record-links?entity_type=contact&record_id=${a.id}`, 'other')).statusCode).toBe(404)

    const after = await req('GET', '/v1/settings/policies', 'admin')
    await req('PATCH', '/v1/settings/policies', 'admin', { values: { dedupe_accept_action: 'merge' }, reason: 'zpět' }, after.headers.etag as string)
    const cDup = (await req('POST', '/v1/contacts', 'sales', { last_name: 'Pobočka', phone: '+420777888999', owner_id: SALES })).json()
    const dDup = (await req('POST', '/v1/contacts', 'sales', { last_name: 'Pobočka', phone: '+420777888999', owner_id: SALES })).json()
    await req('POST', '/v1/record-links', 'admin', { entity_type: 'contact', record_ids: [a.id, dDup.id] })
    const [m] = await candidatesFor(dDup.id)
    expect((await decide(m, { decision: 'accept' })).statusCode).toBe(200)
    const moved = (await req('GET', `/v1/record-links?entity_type=contact&record_id=${a.id}`, 'sales')).json().items
    expect(moved.map((l: { record_ids: string[] }) => l.record_ids.sort()).sort()).toEqual([[a.id, b.id].sort(), [a.id, cDup.id].sort()].sort())
    const removed = (await req('POST', `/v1/record-links/${links[0].id}/remove`, 'admin', { reason: 'omyl' }, '"1"')).json()
    expect(removed).toMatchObject({ status: 'removed', removal_cause: 'manual' })
  })

  it('zamčený kontakt sloučit nelze (ADR-83)', async () => {
    const a = (await req('POST', '/v1/contacts', 'sales', { last_name: 'Zámek', email: 'zamek@x.cz', owner_id: SALES })).json()
    const b = (await req('POST', '/v1/contacts', 'sales', { last_name: 'Zámek', email: 'zamek@x.cz', owner_id: SALES })).json()
    const [c] = await candidatesFor(b.id)
    await t.db.updateTable('core.contacts').set({ erasure_pending: true }).where('id', '=', a.id).execute()
    expect((await decide(c, { decision: 'accept' })).statusCode).toBe(409)
    expect((await req('GET', '/v1/dedupe/candidates', 'sales')).statusCode).toBe(403)
  })
})
