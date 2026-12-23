import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ROOT, contract, createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const OWNER = randomUUID()
const ENGINEER = randomUUID()
const MANAGER = randomUUID()
const LAWYER = randomUUID()
// Pilotní definice předprodeje s rolemi řešitelů bez posuzovatelů smluv (ADR-175, docs/provoz/docusign-pilot.md).
const PRESALES_PILOT = JSON.parse(readFileSync(resolve(ROOT, 'docs/provoz/definice/predprodej-pilot.json'), 'utf8'))
const czk = (amount: string) => ({ amount, currency: 'CZK' })

describe.skipIf(!DATABASE_URL)('podprocesy D8 (ADR-49, ADR-54, ADR-63, ADR-73, ADR-76, ADR-97, ADR-99)', () => {
  let t: TestApp
  const auth: Record<string, string> = {}
  let accountId: string
  let pipeline: { id: string; stages: { id: string; name: string }[] }
  const stage = (name: string) => pipeline.stages.find((s) => s.name === name)!.id

  const req = (method: string, url: string, who: string, payload?: object, ifMatch?: string) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: auth[who]!, ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) },
      ...(payload ? { payload } : {}),
    })
  const expectSchema = (ref: string, body: unknown) => expect(contract.validateSchema(ref, body)).toEqual([])

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    auth.owner = `Bearer ${await t.token(OWNER, ['sales'])}`
    auth.engineer = `Bearer ${await t.token(ENGINEER, ['sales'])}`
    auth.manager = `Bearer ${await t.token(MANAGER, ['manager'])}`
    auth.lawyer = `Bearer ${await t.token(LAWYER, ['legal'])}`
    auth.admin = `Bearer ${await t.token(randomUUID(), ['admin'])}`
    // Manažer a vlastník obchodů jsou ve stejném týmu, aby manažer obchody viděl (ADR-104).
    const team = (await req('POST', '/v1/org/teams', 'admin', { name: 'Prodej' })).json()
    for (const user of [OWNER, MANAGER]) await req('POST', '/v1/org/assignments', 'admin', { user_id: user, team_id: team.id, valid_from: '2020-01-01', reason: 'nástup' })
    // Uživatele CRM zná z prvního přihlášení (ADR-90).
    for (const who of ['owner', 'engineer', 'manager', 'admin', 'lawyer']) await req('GET', '/v1/users/me', who)
    accountId = (await req('POST', '/v1/accounts', 'owner', { name: 'Delta', owner_id: OWNER })).json().id
    pipeline = (
      await req('POST', '/v1/pipelines', 'admin', {
        name: 'S předprodejem',
        stages: [
          { name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10 },
          { name: 'Jednání', probability: 0.6, forecast_category: 'commit', order: 20, gates: [{ process_type: 'presales', required_outcome: 'completed' }] },
          { name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 30, is_won: true },
          { name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 40, is_lost: true },
        ],
      })
    ).json()
  })
  afterAll(async () => {
    await t?.close()
  })

  const newDeal = async () =>
    (await req('POST', '/v1/deals', 'owner', { name: `D ${randomUUID()}`, account_id: accountId, pipeline_id: pipeline.id, stage_id: stage('Kvalifikace'), amount: czk('1000.00'), owner_id: OWNER })).json()
  const start = (parentType: string, parentId: string, extra: object = {}, who = 'owner') => req('POST', '/v1/processes', who, { type: 'presales', parent_type: parentType, parent_id: parentId, ...extra })

  it('výchozí definice existují a odpovídají kontraktu', async () => {
    const defs = (await req('GET', '/v1/process-definitions', 'owner')).json().items
    expect(defs.map((d: { type: string }) => d.type)).toEqual(['discount_approval', 'legal_review', 'presales'])
    defs.forEach((d: unknown) => expectSchema('ProcessDefinition', d))
  })

  it('vlastník nikdy není řešitelem, neznámý uživatel také ne (ADR-76, ADR-97)', async () => {
    const deal = await newDeal()
    expect((await start('deal', deal.id, { assignee_id: OWNER })).statusCode).toBe(422)
    expect((await start('deal', deal.id, { assignee_id: randomUUID() })).statusCode).toBe(422)
    const res = await start('deal', deal.id)
    expect(res.statusCode).toBe(201)
    const inst = res.json()
    expectSchema('ProcessInstance', inst)
    expect(inst).toMatchObject({ unassigned: true, assignee_id: null, requested_by: OWNER, policy_snapshot: { process_sla_breach_action: 'notify' } })
    expect((await start('deal', deal.id, { assignee_id: ENGINEER })).statusCode).toBe(409)
  })

  it('přeřazení jen s crm:processes:manage, posun jen řešitel, dokončení splní bránu', async () => {
    const deal = await newDeal()
    const inst = (await start('deal', deal.id)).json()
    expect((await req('POST', `/v1/processes/${inst.id}/assignee`, 'owner', { assignee_id: ENGINEER, reason: 'x' }, '"1"')).statusCode).toBe(403)
    expect((await req('POST', `/v1/processes/${inst.id}/assignee`, 'manager', { assignee_id: OWNER, reason: 'x' }, '"1"')).statusCode).toBe(422)
    const re = await req('POST', `/v1/processes/${inst.id}/assignee`, 'manager', { assignee_id: ENGINEER, reason: 'předprodejce' }, '"1"')
    expect(re.statusCode).toBe(200)
    expect(re.json()).toMatchObject({ assignee_id: ENGINEER, unassigned: false })
    expect((await req('POST', `/v1/deals/${deal.id}/stage`, 'owner', { stage_id: stage('Jednání') }, '"1"')).statusCode).toBe(409)
    const done = pipelineDone()
    expect((await req('POST', `/v1/processes/${inst.id}/transition`, 'owner', { stage_id: done }, '"2"')).statusCode).toBe(403)
    const fin = await req('POST', `/v1/processes/${inst.id}/transition`, 'engineer', { stage_id: done }, '"2"')
    expect(fin.statusCode).toBe(200)
    expect(fin.json().status).toBe('completed')
    expect((await req('POST', `/v1/deals/${deal.id}/stage`, 'owner', { stage_id: stage('Jednání') }, '"1"')).statusCode).toBe(200)
    const hist = (await req('GET', `/v1/processes/${inst.id}/history`, 'owner')).json().items
    expect(hist.map((h: { change_type: string }) => h.change_type)).toEqual(['started', 'assigned', 'assigned', 'stage_changed', 'completed'])
    hist.forEach((h: unknown) => expectSchema('ProcessHistoryEntry', h))
  })

  it('řešitel vidí cizí obchod jen po dobu přidělení a přístup se audituje (ADR-99)', async () => {
    const deal = await newDeal()
    const inst = (await start('deal', deal.id, { assignee_id: ENGINEER })).json()
    const seen = await req('GET', `/v1/deals/${deal.id}`, 'engineer')
    expect(seen.statusCode).toBe(200)
    const audit = await t.db.selectFrom('platform.audit_events').select('actor_id').where('action', '=', 'scope_exception.access').where('entity_id', '=', deal.id).execute()
    expect(audit.map((a) => a.actor_id)).toContain(ENGINEER)
    expect((await req('GET', `/v1/deals?limit=200`, 'engineer')).json().items.some((d: { id: string }) => d.id === deal.id)).toBe(false)
    await req('POST', `/v1/processes/${inst.id}/transition`, 'engineer', { outcome: 'rejected', comment: 'nevhodné řešení' }, '"1"')
    expect((await req('GET', `/v1/deals/${deal.id}`, 'engineer')).statusCode).toBe(404)
    expect((await req('GET', `/v1/processes/${inst.id}`, 'owner')).json().status).toBe('rejected')
  })

  // parent_owner_id nese vlastníka rodiče, aby klient v přeřazení vlastníka nenabízel (ADR-97). Řešitel mimo rozsah dat
  // tím nezíská nic navíc: stejné id vidí v detailu obchodu přes výjimku řešitele a po skončení přidělení nevidí ani jedno (ADR-99).
  it('detail podprocesu nese vlastníka rodiče, kterého řešitel vidí i u obchodu (ADR-97, ADR-99)', async () => {
    const deal = await newDeal()
    const inst = (await start('deal', deal.id, { assignee_id: ENGINEER })).json()
    expectSchema('ProcessInstance', inst)
    expect(inst.parent_owner_id).toBe(OWNER)
    const detail = (await req('GET', `/v1/processes/${inst.id}`, 'engineer')).json()
    expect(detail.parent_owner_id).toBe(OWNER)
    expect((await req('GET', `/v1/deals/${deal.id}`, 'engineer')).json().owner_id).toBe(detail.parent_owner_id)
    const mine = (await req('GET', '/v1/processes?queue=mine&limit=200', 'engineer')).json().items.find((p: { id: string }) => p.id === inst.id)
    expect(mine.parent_owner_id).toBe(OWNER)
    // Vlastník řešitelem být nesmí ani přeřazením (422).
    const own = await req('POST', `/v1/processes/${inst.id}/assignee`, 'admin', { assignee_id: detail.parent_owner_id, reason: 'zkouška' }, '"1"')
    expect([own.statusCode, own.json().errors[0].field]).toEqual([422, 'assignee_id'])
    await req('POST', `/v1/processes/${inst.id}/transition`, 'engineer', { outcome: 'rejected', comment: 'nevhodné řešení' }, '"1"')
    expect((await req('GET', `/v1/processes/${inst.id}`, 'engineer')).statusCode).toBe(404)
    expect((await req('GET', `/v1/deals/${deal.id}`, 'engineer')).statusCode).toBe(404)
  })

  it('fronta Ke zpracování: řešitel vidí úkol i u cizího obchodu, s názvem rodiče a fáze (ADR-115)', async () => {
    const deal = await newDeal()
    const inst = (await start('deal', deal.id, { assignee_id: ENGINEER })).json()
    expectSchema('ProcessInstance', inst)
    expect(inst).toMatchObject({ parent_name: deal.name, stage_name: expect.any(String) })
    const queue = async (name: string, who = 'engineer') => req('GET', `/v1/processes?queue=${name}&limit=200`, who)
    const mine = (await queue('mine')).json().items
    expect(mine.find((p: { id: string }) => p.id === inst.id)).toMatchObject({ parent_name: deal.name, status: 'active' })
    // Rodič je mimo rozsah dat řešitele, mimo frontu ho seznam nevrátí (ADR-99).
    expect((await req('GET', `/v1/processes?parent_type=deal&parent_id=${deal.id}`, 'engineer')).json().items).toEqual([])
    expect((await queue('mine', 'owner')).json().items.some((p: { id: string }) => p.id === inst.id)).toBe(false)
    expect((await queue('unassigned')).statusCode).toBe(403)
    expect((await queue('unassigned', 'admin')).statusCode).toBe(200)
    // Fronta role vyžaduje citlivé crm:processes:queue, role sales ho nemá (ADR-175).
    const forbidden = await queue('role')
    expect(forbidden.statusCode).toBe(403)
    expect((await queue('role', 'manager')).statusCode).toBe(200)
    expect((await req('GET', '/v1/processes?queue=all', 'engineer')).statusCode).toBe(422)
    // Fronta role: člen fronty ji vidí i u obchodu mimo svůj rozsah dat (ADR-115). Obchodník bez oprávnění fronty ne,
    // ani přes assignee=me, a obchod mu výjimka neotevře.
    await t.db.updateTable('processes.instances').set({ assignee_id: null, assignee_role: 'manager' }).where('id', '=', inst.id).execute()
    const roleItem = (await queue('role', 'manager')).json().items.find((p: { id: string }) => p.id === inst.id)
    expect(roleItem).toMatchObject({ access: 'scope' })
    await t.db.updateTable('processes.instances').set({ assignee_role: 'sales' }).where('id', '=', inst.id).execute()
    expect((await req('GET', '/v1/processes?assignee=me&limit=200', 'engineer')).json().items.some((p: { id: string }) => p.id === inst.id)).toBe(false)
    expect((await req('GET', `/v1/deals/${deal.id}`, 'engineer')).statusCode).toBe(404)
    await t.db.updateTable('processes.instances').set({ assignee_role: 'manager' }).where('id', '=', inst.id).execute()
    await req('POST', `/v1/processes/${inst.id}/cancel`, 'owner', { reason: 'nepotřebné' }, '"1"')
    expect((await queue('mine')).json().items.some((p: { id: string }) => p.id === inst.id)).toBe(false)
  })

  it('stav brány předprodeje: chybí, běží, splněno (ADR-119)', async () => {
    const deal = await newDeal()
    const gate = async () => (await req('GET', `/v1/deals/${deal.id}/gates`, 'owner')).json().stages.find((x: { stage_id: string }) => x.stage_id === stage('Jednání')).gates[0]
    expect(await gate()).toMatchObject({ process_type: 'presales', reason: 'missing', satisfied: false })
    const inst = (await start('deal', deal.id, { assignee_id: ENGINEER })).json()
    expect(await gate()).toMatchObject({ reason: 'in_progress', process_id: inst.id })
    await req('POST', `/v1/processes/${inst.id}/transition`, 'engineer', { stage_id: pipelineDone() }, '"1"')
    expect(await gate()).toMatchObject({ reason: 'satisfied', satisfied: true, process_id: inst.id })
    // Stav bran patří k obchodu, výjimka rozsahu dat pro řešitele se na něj nevztahuje (ADR-99).
    expect((await req('GET', `/v1/deals/${deal.id}/gates`, 'engineer')).statusCode).toBe(404)
  })

  it('vlastník může podproces zrušit, ukončený už ne', async () => {
    const deal = await newDeal()
    const inst = (await start('deal', deal.id, { assignee_id: ENGINEER })).json()
    const c = await req('POST', `/v1/processes/${inst.id}/cancel`, 'owner', { reason: 'zákazník odstoupil' }, '"1"')
    expect(c.json().status).toBe('cancelled')
    expect((await req('POST', `/v1/processes/${inst.id}/cancel`, 'owner', { reason: 'znovu' }, '"2"')).statusCode).toBe(409)
  })

  it('dokončený předprodej z leadu se při konverzi přenese a brána obchodu ho uzná (ADR-73)', async () => {
    const lead = (await req('POST', '/v1/leads', 'owner', { last_name: 'Lead', company_name: 'Epsilon', source: 'web', owner_id: OWNER })).json().lead
    const inst = (await start('lead', lead.id, { assignee_id: ENGINEER })).json()
    await req('POST', `/v1/processes/${inst.id}/transition`, 'engineer', { stage_id: pipelineDone() }, '"1"')
    await req('POST', `/v1/leads/${lead.id}/status`, 'owner', { status: 'qualified' }, '"1"')
    const conv = (await req('POST', `/v1/leads/${lead.id}/convert`, 'owner', { deal_amount: czk('5000.00'), pipeline_id: pipeline.id }, '"2"')).json()
    expect(conv.transferred_process_ids).toEqual([inst.id])
    const moved = (await req('GET', `/v1/processes/${inst.id}`, 'owner')).json()
    expect(moved).toMatchObject({ parent_type: 'deal', parent_id: conv.deal_id, status: 'completed' })
    expect((await req('POST', `/v1/deals/${conv.deal_id}/stage`, 'owner', { stage_id: stage('Jednání') }, '"1"')).statusCode).toBe(200)
    const ev = await t.db.selectFrom('platform.outbox').select('data').where('type', '=', 'process.transferred').where('aggregate_id', '=', inst.id).executeTakeFirstOrThrow()
    expect(ev.data).toMatchObject({ from_lead_id: lead.id, to_deal_id: conv.deal_id, status: 'completed' })
  })

  it('nová verze definice neovlivní běžící podproces a pravidla definice se kontrolují (ADR-54, ADR-63)', async () => {
    const deal = await newDeal()
    const running = (await start('deal', deal.id, { assignee_id: ENGINEER })).json()
    const def = (await req('GET', '/v1/process-definitions', 'owner')).json().items.find((d: { type: string }) => d.type === 'presales')
    const put = (stages: object[]) => req('PUT', `/v1/process-definitions/${def.id}`, 'admin', { name: 'Předprodej 2', attachable_to: ['lead', 'deal'], stages }, `"${def.version}"`)
    expect((await put([{ name: 'A', order: 10, terminal_outcome: 'approved' }])).statusCode).toBe(422)
    expect((await put([{ name: 'P', order: 10, completion: 'signature' }, { name: 'D', order: 20, terminal_outcome: 'completed' }])).statusCode).toBe(422)
    expect((await put([{ name: 'A', order: 10, assignee_role: 'readonly' }, { name: 'D', order: 20, terminal_outcome: 'completed' }])).statusCode).toBe(422)
    const ok = await put([{ name: 'Analýza', order: 10, can_reject: true }, { name: 'Technický návrh', order: 15 }, { name: 'Dokončeno', order: 20, terminal_outcome: 'completed' }])
    expect(ok.statusCode).toBe(200)
    expect(ok.json().version).toBe(def.version + 1)
    expect((await req('GET', `/v1/processes/${running.id}`, 'owner')).json().definition_version).toBe(def.version)
    // Běžící podproces zobrazí fáze své verze (ADR-115).
    const old = await req('GET', `/v1/process-definitions/${def.id}?version=${def.version}`, 'owner')
    expect(old.json().stages.map((x: { name: string }) => x.name)).toEqual(def.stages.map((x: { name: string }) => x.name))
    expect(old.headers.etag).toBe(`"${def.version + 1}"`)
    expect(old.json().name_translations).toEqual({})
    expect((await req('GET', `/v1/process-definitions/${def.id}`, 'owner')).json().stages.map((x: { name: string }) => x.name)).toEqual(['Analýza', 'Technický návrh', 'Dokončeno'])
    expect((await req('GET', `/v1/process-definitions/${def.id}?version=99`, 'owner')).statusCode).toBe(404)
    const fin = await req('POST', `/v1/processes/${running.id}/transition`, 'engineer', { stage_id: '7d1e0000-0000-4000-8000-000000000102' }, '"1"')
    expect(fin.json().status).toBe('completed')
  })

  // Role řešitelů v definici (ADR-175). Posuzovatel smluv má crm:processes:write kvůli právní kontrole, řešitelem
  // předprodeje ale podle pilotní definice být nesmí. Omezení platí od nové verze, běžící podproces se řídí svou verzí.
  it('role řešitelů definice omezí spuštění i přeřazení a nepůsobí zpětně', async () => {
    const before = (await start('deal', (await newDeal()).id, { assignee_id: ENGINEER })).json()
    const def = (await req('GET', '/v1/process-definitions', 'owner')).json().items.find((d: { type: string }) => d.type === 'presales')
    expect(def.resolver_roles).toEqual([])
    expect(contract.validateSchema('ProcessDefinitionWrite', PRESALES_PILOT)).toEqual([])
    const put = (body: object, version = def.version) => req('PUT', `/v1/process-definitions/${def.id}`, 'admin', body, `"${version}"`)
    // Fronta role mimo role řešitelů a role bez oprávnění fronty se odmítnou.
    const stages = PRESALES_PILOT.stages as { assignee_role: string | null }[]
    const withQueue = (role: string) => ({ ...PRESALES_PILOT, stages: stages.map((x, i) => (i === 0 ? { ...x, assignee_role: role } : x)) })
    const outside = await put({ ...withQueue('legal') })
    expect(outside.statusCode).toBe(422)
    expect(outside.json().errors.map((e: { field: string }) => e.field)).toContain('stages.0.assignee_role')
    const noQueue = await put({ ...withQueue('sales') })
    expect(noQueue.statusCode).toBe(422)
    expect(noQueue.json().errors[0].message).toContain('crm:processes:queue')
    const saved = await put(PRESALES_PILOT)
    expect(saved.statusCode).toBe(200)
    expectSchema('ProcessDefinition', saved.json())
    expect(saved.json().resolver_roles).toEqual(['admin', 'manager', 'sales'])

    const deal = await newDeal()
    const byLawyer = await start('deal', deal.id, { assignee_id: LAWYER })
    expect([byLawyer.statusCode, byLawyer.json().errors[0].field]).toEqual([422, 'assignee_id'])
    const inst = (await start('deal', deal.id, { assignee_id: ENGINEER })).json()
    expect((await req('POST', `/v1/processes/${inst.id}/assignee`, 'admin', { assignee_id: LAWYER, reason: 'kapacita' }, '"1"')).statusCode).toBe(422)
    expect((await req('POST', `/v1/processes/${inst.id}/assignee`, 'admin', { assignee_id: MANAGER, reason: 'kapacita' }, '"1"')).statusCode).toBe(200)
    // Podproces spuštěný podle starší verze bez omezení rolí se řídí svou verzí (ADR-54).
    expect((await req('POST', `/v1/processes/${before.id}/assignee`, 'admin', { assignee_id: LAWYER, reason: 'kapacita' }, '"1"')).statusCode).toBe(200)

    // Schválení slevy role řešitelů nemá, schvalovatele určují pravidla slev.
    const discount = (await req('GET', '/v1/process-definitions', 'owner')).json().items.find((d: { type: string }) => d.type === 'discount_approval')
    const bad = await req('PUT', `/v1/process-definitions/${discount.id}`, 'admin', { name: discount.name, attachable_to: ['deal'], resolver_roles: ['manager'], stages: discount.stages }, `"${discount.version}"`)
    expect(bad.statusCode).toBe(422)
    expect(bad.json().errors.map((e: { field: string }) => e.field)).toContain('resolver_roles')
  })

  // Koncová fáze výchozí definice předprodeje (seed v migraci).
  function pipelineDone() {
    return '7d1e0000-0000-4000-8000-000000000102'
  }
})
