import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const ALICE = randomUUID()
const BOB = randomUUID()

// Navázat záznam na jiný jde jen v rozsahu dat uživatele, cizí záznam se chová jako neexistující (ADR-127).
describe.skipIf(!DATABASE_URL)('vazby jen na záznamy v rozsahu dat (ADR-127)', () => {
  let t: TestApp
  const auth: Record<string, string> = {}
  let pipeline: { id: string; stages: { id: string; name: string }[] }
  const own: Record<string, string> = {}
  const foreign: Record<string, string> = {}

  const req = (method: string, url: string, who: string, payload?: object, ifMatch?: number) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: {
        authorization: auth[who]!,
        ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}),
        ...(ifMatch ? { 'if-match': `"${ifMatch}"` } : {}),
      },
      ...(payload ? { payload } : {}),
    })
  const deal = (who: string, accountId: string, extra: object = {}) =>
    req('POST', '/v1/deals', who, {
      name: 'Obchod',
      account_id: accountId,
      pipeline_id: pipeline.id,
      stage_id: pipeline.stages[0]!.id,
      amount: { amount: '100.00', currency: 'CZK' },
      owner_id: who === 'alice' ? ALICE : BOB,
      ...extra,
    })

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    auth.alice = `Bearer ${await t.token(ALICE, ['sales'])}`
    auth.bob = `Bearer ${await t.token(BOB, ['sales'])}`
    auth.admin = `Bearer ${await t.token(randomUUID(), ['admin'])}`
    pipeline = (
      await req('POST', '/v1/pipelines', 'admin', {
        name: 'Rozsah',
        stages: [
          { name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10 },
          { name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 20, is_won: true },
          { name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 30, is_lost: true },
        ],
      })
    ).json()
    for (const [who, owner, into] of [
      ['alice', ALICE, own],
      ['bob', BOB, foreign],
    ] as const) {
      into.account = (await req('POST', '/v1/accounts', who, { name: `Firma ${who}`, owner_id: owner })).json().id
      into.contact = (await req('POST', '/v1/contacts', who, { last_name: `Kontakt ${who}`, account_id: into.account, owner_id: owner })).json().id
      into.deal = (await deal(who, into.account!)).json().id
      into.lead = (await req('POST', '/v1/leads', who, { last_name: `Lead ${who}`, source: 'web', owner_id: owner })).json().lead.id
    }
  })
  afterAll(async () => {
    await t?.close()
  })

  it('kontakt jde založit jen u firmy v rozsahu dat', async () => {
    expect((await req('POST', '/v1/contacts', 'alice', { last_name: 'X', account_id: foreign.account, owner_id: ALICE })).statusCode).toBe(422)
    expect((await req('POST', '/v1/contacts', 'alice', { last_name: 'X', account_id: own.account, owner_id: ALICE })).statusCode).toBe(201)
  })

  it('obchod jen u firmy a s hlavním kontaktem v rozsahu dat, i při změně kontaktu', async () => {
    expect((await deal('alice', foreign.account!)).statusCode).toBe(422)
    expect((await deal('alice', own.account!, { primary_contact_id: foreign.contact })).statusCode).toBe(422)
    const created = await deal('alice', own.account!, { primary_contact_id: own.contact })
    expect(created.statusCode).toBe(201)
    const patch = await req('PATCH', `/v1/deals/${created.json().id}`, 'alice', { primary_contact_id: foreign.contact }, 1)
    expect(patch.statusCode).toBe(422)
    expect(patch.json().errors[0].field).toBe('primary_contact_id')
  })

  it('úkol jen u obchodu, firmy, leadu a kontaktu v rozsahu dat (ADR-316)', async () => {
    const task = (related: object) => req('POST', '/v1/tasks', 'alice', { title: 'Zavolat', due_at: '2027-01-10T09:00:00Z', related })
    for (const k of ['deal', 'account', 'lead', 'contact'] as const) {
      expect((await task({ [`${k}_id`]: foreign[k] })).statusCode).toBe(422)
      expect((await task({ [`${k}_id`]: own[k] })).statusCode).toBe(201)
    }
  })

  it('cizí a neexistující záznam vrací stejnou odpověď', async () => {
    const a = await req('POST', '/v1/tasks', 'alice', { title: 'X', due_at: '2027-01-10T09:00:00Z', related: { deal_id: foreign.deal } })
    const b = await req('POST', '/v1/tasks', 'alice', { title: 'X', due_at: '2027-01-10T09:00:00Z', related: { deal_id: randomUUID() } })
    expect(a.json().errors).toEqual(b.json().errors)
  })
})
