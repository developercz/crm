import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { contract, createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const SALES = randomUUID()
// Aktivní uživatel mimo rozsah dat obchodníka a manažera, vlastník cizích obchodů (ADR-138).
const FOREIGN = randomUUID()

type Stage = { id: string; name: string; order: number }
const czk = (amount: string) => ({ amount, currency: 'CZK' })

describe.skipIf(!DATABASE_URL)('pipeline a obchody (ADR-39 až ADR-48, ADR-72, ADR-87, ADR-91, ADR-100)', () => {
  let t: TestApp
  let admin: string
  let sales: string
  let manager: string
  let accountId: string
  let gated: { id: string; stages: Stage[] }
  let simple: { id: string; stages: Stage[] }
  const stage = (p: { stages: Stage[] }, name: string) => p.stages.find((s) => s.name === name)!.id

  const req = (method: string, url: string, who: string, payload?: object, ifMatch?: string) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: who, ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) },
      ...(payload ? { payload } : {}),
    })
  const expectSchema = (ref: string, body: unknown) => expect(contract.validateSchema(ref, body)).toEqual([])

  const stagesWith = (gates: Record<string, object[]> = {}) => [
    { name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10 },
    { name: 'Nabídka', probability: 0.4, forecast_category: 'best_case', order: 20, gates: gates.Nabídka ?? [] },
    { name: 'Jednání', probability: 0.7, forecast_category: 'commit', order: 30, gates: gates.Jednání ?? [] },
    { name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 40, is_won: true },
    { name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 50, is_lost: true },
  ]

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    admin = `Bearer ${await t.token(randomUUID(), ['admin'])}`
    sales = `Bearer ${await t.token(SALES, ['sales'])}`
    manager = `Bearer ${await t.token(randomUUID(), ['manager'])}`
    await t.signIn(FOREIGN, ['sales'])
    accountId = (await req('POST', '/v1/accounts', sales, { name: 'Alfa', owner_id: SALES })).json().id
    gated = (
      await req('POST', '/v1/pipelines', admin, {
        name: 'S branami',
        stages: stagesWith({
          Nabídka: [{ process_type: 'discount_approval', required_outcome: 'approved' }],
          Jednání: [{ process_type: 'presales', required_outcome: 'completed' }],
        }),
      })
    ).json()
    simple = (await req('POST', '/v1/pipelines', admin, { name: 'Bez bran', stages: stagesWith() })).json()
  })
  afterAll(async () => {
    await t?.close()
  })

  const newDeal = async (p = simple, amount = '100000.00', extra: object = {}) =>
    (await req('POST', '/v1/deals', sales, { name: `Obchod ${randomUUID()}`, account_id: accountId, pipeline_id: p.id, stage_id: stage(p, 'Kvalifikace'), amount: czk(amount), owner_id: SALES, ...extra })).json()
  const move = (deal: { id: string }, stageId: string, version: number, payload: object = {}, who = sales) =>
    req('POST', `/v1/deals/${deal.id}/stage`, who, { stage_id: stageId, ...payload }, `"${version}"`)

  it('pipeline odmítne bránu na první otevřené fázi, na prohře a neodpovídající výsledek', async () => {
    const bad = async (stages: object[]) => (await req('POST', '/v1/pipelines', admin, { name: 'Chybná', stages })).statusCode
    const base = stagesWith()
    expect(await bad([{ ...base[0], gates: [{ process_type: 'presales', required_outcome: 'completed' }] }, ...base.slice(1)])).toBe(422)
    expect(await bad([...base.slice(0, 4), { ...base[4], gates: [{ process_type: 'presales', required_outcome: 'completed' }] }])).toBe(422)
    expect(await bad([base[0]!, { ...base[1], gates: [{ process_type: 'presales', required_outcome: 'approved' }] }, ...base.slice(2)])).toBe(422)
    expect(await bad(base.filter((s) => !('is_won' in s)))).toBe(422)
    expectSchema('Pipeline', gated)
  })

  it('obchod vznikne jen v otevřené fázi bez bran (ADR-72)', async () => {
    const deal = await newDeal(gated)
    expectSchema('Deal', deal)
    expect(deal).toMatchObject({ status: 'open', probability: 0.1, forecast_category: 'pipeline', account_name: 'Alfa' })
    const listed = (await req('GET', `/v1/deals?account_id=${accountId}`, sales)).json().items
    expect(listed.every((d: { account_name: string }) => d.account_name === 'Alfa')).toBe(true)
    const create = (stageId: string) =>
      req('POST', '/v1/deals', sales, { name: 'X', account_id: accountId, pipeline_id: gated.id, stage_id: stageId, amount: czk('1.00'), owner_id: SALES })
    expect((await create(stage(gated, 'Nabídka'))).statusCode).toBe(409)
    expect((await create(stage(gated, 'Vyhráno'))).statusCode).toBe(409)
    expect((await create(stage(simple, 'Kvalifikace'))).statusCode).toBe(422)
  })

  it('brány nejde obejít přeskočením fáze ani skokem do výhry (ADR-72)', async () => {
    const deal = await newDeal(gated)
    const toOffer = await move(deal, stage(gated, 'Nabídka'), 1)
    expect(toOffer.statusCode).toBe(200)
    expect(toOffer.json().probability).toBe(0.4)
    const toTalks = await move(deal, stage(gated, 'Jednání'), 2)
    expect(toTalks.statusCode).toBe(409)
    expect(toTalks.json().errors).toEqual([{ field: 'gates', message: 'presales completed' }])
    expect((await move(deal, stage(gated, 'Vyhráno'), 2, { closed_at: '2026-12-01' })).statusCode).toBe(409)
    expect((await move(deal, stage(gated, 'Kvalifikace'), 2)).statusCode).toBe(200)
    expect((await move(deal, stage(gated, 'Prohráno'), 3, { closed_at: '2026-12-01', loss_reason_code: 'price' })).statusCode).toBe(200)
  })

  it('výhra převezme skutečnou částku z částky obchodu, jiná vrací 422 (ADR-91)', async () => {
    const deal = await newDeal(simple, '125000.00')
    expect((await move(deal, stage(simple, 'Vyhráno'), 1, {})).statusCode).toBe(422)
    expect((await move(deal, stage(simple, 'Vyhráno'), 1, { closed_at: '2026-12-01', actual_amount: czk('90000.00') })).statusCode).toBe(422)
    const won = await move(deal, stage(simple, 'Vyhráno'), 1, { closed_at: '2026-12-01' })
    expect(won.statusCode).toBe(200)
    expectSchema('Deal', won.json())
    expect(won.json()).toMatchObject({ status: 'won', actual_amount: czk('125000.00'), closed_at: '2026-12-01', forecast_category: 'closed' })
  })

  it('prohra vyžaduje aktivní důvod a datum', async () => {
    const deal = await newDeal()
    expect((await move(deal, stage(simple, 'Prohráno'), 1, { closed_at: '2026-12-01' })).statusCode).toBe(422)
    expect((await move(deal, stage(simple, 'Prohráno'), 1, { closed_at: '2026-12-01', loss_reason_code: 'nic' })).statusCode).toBe(422)
    expect((await move(deal, stage(simple, 'Prohráno'), 1, { closed_at: '2026-12-01', loss_reason_code: 'out_sold' })).statusCode).toBe(200)
  })

  it('znovuotevření vyžaduje crm:deals:reopen a důvod a vynuluje uzavírací údaje (ADR-41, ADR-84)', async () => {
    const deal = await newDeal()
    await t.db.updateTable('deals.deals').set({ owner_id: SALES }).where('id', '=', deal.id).execute()
    await move(deal, stage(simple, 'Vyhráno'), 1, { closed_at: '2026-12-01' })
    expect((await move(deal, stage(simple, 'Jednání'), 2, { reason: 'zákazník couvl' })).statusCode).toBe(403)
    expect((await move(deal, stage(simple, 'Jednání'), 2, {}, admin)).statusCode).toBe(422)
    const reopened = await move(deal, stage(simple, 'Jednání'), 2, { reason: 'zákazník couvl' }, admin)
    expect(reopened.statusCode).toBe(200)
    expect(reopened.json()).toMatchObject({ status: 'open', actual_amount: null, closed_at: null, reopened_count: 1 })
  })

  it('přechod mezi won a lost zapíše mezistav transient a dvě navazující události (ADR-100)', async () => {
    const deal = await newDeal()
    await move(deal, stage(simple, 'Vyhráno'), 1, { closed_at: '2026-12-01' })
    const lost = await move(deal, stage(simple, 'Prohráno'), 2, { closed_at: '2026-12-02', loss_reason_code: 'price', reason: 'storno' }, admin)
    expect(lost.statusCode).toBe(200)
    expect(lost.headers.etag).toBe('"4"')
    const hist = (await req('GET', `/v1/deals/${deal.id}/history`, admin)).json().items
    hist.forEach((h: unknown) => expectSchema('DealHistoryEntry', h))
    expect(hist.map((h: { change_type: string; transient: boolean }) => [h.change_type, h.transient])).toEqual([
      ['created', false],
      ['closed', false],
      ['reopened', true],
      ['closed', false],
    ])
    const events = await t.db.selectFrom('platform.outbox').selectAll().where('aggregate_id', '=', deal.id).where('type', '=', 'deal.stage_changed').orderBy('aggregate_version').execute()
    expect(events.map((e) => e.aggregate_version)).toEqual([2, 3, 4])
    expect(events[2]!.causation_id).toBe(events[1]!.event_id)
    expect((events[1]!.data as { to_stage_id: string | null }).to_stage_id).toBeNull()
  })

  it('pozastavení: jen otevřený obchod, budoucí datum, forecast omitted, prodloužení a obnovení (ADR-48, ADR-84)', async () => {
    const deal = await newDeal()
    const hold = (payload: object, v: number) => req('POST', `/v1/deals/${deal.id}/hold`, sales, payload, `"${v}"`)
    expect((await hold({ on_hold: true, on_hold_until: '2020-01-01', reason: 'x' }, 1)).statusCode).toBe(422)
    expect((await hold({ on_hold: true, on_hold_until: '2099-01-01' }, 1)).statusCode).toBe(422)
    const held = await hold({ on_hold: true, on_hold_until: '2099-01-01', reason: 'čeká na rozpočet' }, 1)
    expect(held.json()).toMatchObject({ on_hold: true, forecast_category: 'omitted' })
    expect((await move(deal, stage(simple, 'Nabídka'), 2)).statusCode).toBe(409)
    expect((await hold({ on_hold: true, on_hold_until: '2099-06-01', reason: 'prodlouženo' }, 2)).json().on_hold_until).toBe('2099-06-01')
    const resumed = await hold({ on_hold: false }, 3)
    expect(resumed.json()).toMatchObject({ on_hold: false, forecast_category: 'pipeline', on_hold_until: null })
    expect((await hold({ on_hold: false }, 4)).statusCode).toBe(409)
  })

  it('změna pipeline vede jen do fáze bez bran (ADR-87)', async () => {
    const deal = await newDeal(simple)
    const change = (stageId: string, v: number) => req('POST', `/v1/deals/${deal.id}/pipeline`, sales, { pipeline_id: gated.id, stage_id: stageId, reason: 'jiný proces' }, `"${v}"`)
    expect((await change(stage(gated, 'Nabídka'), 1)).statusCode).toBe(409)
    expect((await change(stage(simple, 'Kvalifikace'), 1)).statusCode).toBe(422)
    const ok = await change(stage(gated, 'Kvalifikace'), 1)
    expect(ok.statusCode).toBe(200)
    expect(ok.json().pipeline_id).toBe(gated.id)
    expect((await move(deal, stage(simple, 'Nabídka'), 2)).statusCode).toBe(422)
  })

  it('úprava částky publikuje událost, u uzavřeného obchodu jen oprava s oprávněním (ADR-69)', async () => {
    const deal = await newDeal(simple, '100000.00', { list_amount: czk('120000.00') })
    expect(deal).toMatchObject({ discount_amount: czk('20000.00'), discount_percent: 16.66 })
    const patch = (payload: object, v: number, who = sales) => req('PATCH', `/v1/deals/${deal.id}`, who, payload, `"${v}"`)
    const res = await patch({ amount: czk('110000.00') }, 1)
    expect(res.statusCode).toBe(200)
    const ev = await t.db.selectFrom('platform.outbox').select('data').where('aggregate_id', '=', deal.id).where('type', '=', 'deal.amount_changed').executeTakeFirstOrThrow()
    expect(ev.data).toMatchObject({ from_amount: czk('100000.00'), to_amount: czk('110000.00'), cause: 'user' })
    await move(deal, stage(simple, 'Vyhráno'), 2, { closed_at: '2026-12-01' })
    expect((await patch({ amount: czk('1.00') }, 3)).statusCode).toBe(409)
    expect((await patch({ actual_amount: czk('100000.00'), reason: 'dobropis' }, 3)).statusCode).toBe(403)
    expect((await patch({ actual_amount: czk('100000.00') }, 3, admin)).statusCode).toBe(422)
    const fixed = await patch({ actual_amount: czk('100000.00'), reason: 'dobropis' }, 3, admin)
    expect(fixed.statusCode).toBe(200)
    expect(fixed.json().actual_amount).toEqual(czk('100000.00'))
  })

  it('fázi s obchody nelze odebrat ani změnit její is_won (ADR-54)', async () => {
    const p = (await req('POST', '/v1/pipelines', admin, { name: 'Úpravy', stages: stagesWith() })).json()
    await newDeal(p)
    const stages = p.stages.map((s: Record<string, unknown>) => ({ ...s }))
    const put = (st: object[], v = 1) => req('PUT', `/v1/pipelines/${p.id}`, admin, { name: 'Úpravy', stages: st }, `"${v}"`)
    expect((await put(stages.filter((s: { name: string }) => s.name !== 'Kvalifikace'))).statusCode).toBe(409)
    expect((await put(stages.map((s: { name: string }) => (s.name === 'Kvalifikace' ? { ...s, is_won: true } : s)))).statusCode).toBe(409)
    const ok = await put(stages.map((s: { name: string }) => (s.name === 'Kvalifikace' ? { ...s, probability: 0.2 } : s)))
    expect(ok.statusCode).toBe(200)
    expect(ok.json().version).toBe(2)
  })

  it('obchodník nesmí spravovat pipeline a nevidí cizí obchody', async () => {
    expect((await req('POST', '/v1/pipelines', sales, { name: 'X', stages: stagesWith() })).statusCode).toBe(403)
    const foreign = (await req('POST', '/v1/deals', admin, { name: 'Cizí', account_id: accountId, pipeline_id: simple.id, stage_id: stage(simple, 'Kvalifikace'), amount: czk('1.00'), owner_id: FOREIGN })).json()
    expect(foreign.id).toBeDefined()
    expect((await req('GET', `/v1/deals/${foreign.id}`, sales)).statusCode).toBe(404)
    expect((await req('GET', `/v1/deals/${foreign.id}`, manager)).statusCode).toBe(404)
    const list = (await req('GET', '/v1/deals?status=open', sales)).json()
    expect(list.items.every((d: { owner_id: string; status: string }) => d.owner_id === SALES && d.status === 'open')).toBe(true)
    // Související obchody firmy jen v rozsahu dat (ADR-111).
    const ofAccount = (await req('GET', `/v1/deals?account_id=${accountId}`, sales)).json().items
    expect(ofAccount.length).toBeGreaterThan(0)
    expect(ofAccount.every((d: { account_id: string; owner_id: string }) => d.account_id === accountId && d.owner_id === SALES)).toBe(true)
    expect((await req('GET', `/v1/deals?account_id=${randomUUID()}`, sales)).json().items).toEqual([])
  })

  it('filtruje obchody podle hlavního kontaktu v rozsahu dat (ADR-120)', async () => {
    const contact = (await req('POST', '/v1/contacts', sales, { account_id: accountId, last_name: 'Kontaktní', owner_id: SALES })).json()
    const mine = await newDeal(simple, '5.00', { primary_contact_id: contact.id })
    await newDeal(simple, '6.00')
    const foreign = (await req('POST', '/v1/deals', admin, { name: 'Cizí s kontaktem', account_id: accountId, pipeline_id: simple.id, stage_id: stage(simple, 'Kvalifikace'), amount: czk('1.00'), owner_id: FOREIGN, primary_contact_id: contact.id })).json()
    expect(foreign.id).toBeDefined()
    const items = (await req('GET', `/v1/deals?contact_id=${contact.id}`, sales)).json().items
    expect(items.map((d: { id: string }) => d.id)).toEqual([mine.id])
    expect(items.some((d: { id: string }) => d.id === foreign.id)).toBe(false)
  })
})
