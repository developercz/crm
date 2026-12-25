import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { contract, createTestApp, type TestApp } from './helpers.js'
import type { ModuleDefinition } from '../src/platform/modules.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const czk = (amount: string) => ({ amount, currency: 'CZK' })

// Hierarchie: OWNER → M1 → M2. Schvalovatelé se určují podle ní (ADR-58, ADR-76).
async function setup(t: TestApp) {
  const ids = { OWNER: randomUUID(), M1: randomUUID(), M2: randomUUID(), ADMIN: randomUUID(), RO: randomUUID() }
  const auth: Record<string, string> = {
    owner: `Bearer ${await t.token(ids.OWNER, ['sales'])}`,
    m1: `Bearer ${await t.token(ids.M1, ['manager'])}`,
    m2: `Bearer ${await t.token(ids.M2, ['manager'])}`,
    admin: `Bearer ${await t.token(ids.ADMIN, ['admin'])}`,
    ro: `Bearer ${await t.token(ids.RO, ['readonly'])}`,
  }
  const req = (method: string, url: string, who: string, payload?: object, ifMatch?: string) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: auth[who]!, ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) },
      ...(payload ? { payload } : {}),
    })
  for (const who of Object.keys(auth)) await req('GET', '/v1/users/me', who)
  const team = (await req('POST', '/v1/org/teams', 'admin', { name: `T ${randomUUID()}` })).json()
  await req('POST', '/v1/org/assignments', 'admin', { user_id: ids.OWNER, manager_id: ids.M1, team_id: team.id, valid_from: '2020-01-01', reason: 'nástup' })
  await req('POST', '/v1/org/assignments', 'admin', { user_id: ids.M1, manager_id: ids.M2, team_id: team.id, valid_from: '2020-01-01', reason: 'nástup' })
  await req('POST', '/v1/org/assignments', 'admin', { user_id: ids.M2, team_id: team.id, valid_from: '2020-01-01', reason: 'nástup' })
  const pipeline = (
    await req('POST', '/v1/pipelines', 'admin', {
      name: `Slevy ${randomUUID()}`,
      stages: [
        { name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10 },
        { name: 'Nabídka', probability: 0.5, forecast_category: 'best_case', order: 20, gates: [{ process_type: 'discount_approval', required_outcome: 'approved' }] },
        { name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 30, is_won: true },
        { name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 40, is_lost: true },
      ],
    })
  ).json()
  const stage = (name: string) => pipeline.stages.find((s: { name: string }) => s.name === name).id
  const account = (await req('POST', '/v1/accounts', 'owner', { name: 'Zeta', owner_id: ids.OWNER })).json()
  const newDeal = async (list: string | null, amount: string) =>
    (
      await req('POST', '/v1/deals', 'owner', {
        name: `D ${randomUUID()}`,
        account_id: account.id,
        pipeline_id: pipeline.id,
        stage_id: stage('Kvalifikace'),
        amount: czk(amount),
        ...(list ? { list_amount: czk(list) } : {}),
        owner_id: ids.OWNER,
      })
    ).json()
  const startApproval = (dealId: string, who = 'owner') => req('POST', '/v1/processes', who, { type: 'discount_approval', parent_type: 'deal', parent_id: dealId })
  return { ids, req, stage, newDeal, startApproval }
}

describe.skipIf(!DATABASE_URL)('schvalování slev (ADR-50, ADR-65, ADR-72, ADR-76, ADR-77, ADR-81, ADR-86, ADR-97)', () => {
  let t: TestApp
  let s: Awaited<ReturnType<typeof setup>>

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    s = await setup(t)
    const rule = (payload: object) => s.req('POST', '/v1/settings/discount-rules', 'admin', { active: true, ...payload })
    expect((await rule({ level: 1, min_discount_percent: 10, approver: { kind: 'manager_level', manager_level: 1 } })).statusCode).toBe(201)
    expect((await rule({ level: 2, min_discount_percent: 20, approver: { kind: 'manager_level', manager_level: 1 } })).statusCode).toBe(201)
    // Maržové pravidlo je bez feature flagu margin_rules neaktivní (ADR-50).
    expect((await rule({ level: 3, max_margin_percent: 5, approver: { kind: 'manager_level', manager_level: 2 } })).statusCode).toBe(201)
  })
  afterAll(async () => {
    await t?.close()
  })

  it('validace pravidel: podmínka, prahy po měnách, role bez oprávnění, marže jen s crm:products:cost', async () => {
    const rule = (payload: object, who = 'admin') => s.req('POST', '/v1/settings/discount-rules', who, { level: 4, active: true, approver: { kind: 'manager_level', manager_level: 1 }, ...payload })
    expect((await rule({})).statusCode).toBe(422)
    expect((await rule({ min_discount_amounts: [czk('50000.00')] })).statusCode).toBe(422)
    expect((await rule({ min_discount_percent: 5, approver: { kind: 'role', role: 'readonly' } })).statusCode).toBe(422)
    // Prahy musí pokrýt všechny měny politiky allowed_currencies, výchozí CZK a EUR, a smí mít i měny mimo ni (ADR-181).
    expect((await rule({ min_discount_amounts: [czk('50000.00'), { amount: '2000.00', currency: 'PLN' }] })).statusCode).toBe(422)
    const more = ['EUR', 'PLN'].map((currency) => ({ amount: '2000.00', currency }))
    expect((await rule({ min_discount_amounts: [czk('50000.00'), ...more] })).statusCode).toBe(201)
    const hidden = (await s.req('GET', '/v1/settings/discount-rules', 'ro')).json().items.find((r: { level: number }) => r.level === 3)
    expect(hidden).toMatchObject({ margin_condition_hidden: true })
    expect('max_margin_percent' in hidden).toBe(false)
    expect(contract.validateSchema('DiscountRule', hidden)).toEqual([])
  })

  it('obchod bez slevy branou projde a schválení nevyžaduje (ADR-72)', async () => {
    const deal = await s.newDeal(null, '100000.00')
    const res = await s.startApproval(deal.id)
    expect(res.statusCode).toBe(422)
    expect(res.headers['content-type']).toContain('application/problem+json')
    expect(res.json()).toMatchObject({ status: 422, title: expect.any(String) })
    expect(res.json().type).toContain('approval-not-required')
    // Odpověď approval-not-required audit vyhodnocení nevrátí rollbackem (ADR-93).
    const audit = await t.db.selectFrom('platform.audit_events').select(['reason', 'actor_id']).where('action', '=', 'discount_rules.evaluated').where('entity_id', '=', deal.id).execute()
    expect(audit).toEqual([{ reason: 'required_level=0', actor_id: s.ids.OWNER }])
    expect(await t.db.selectFrom('processes.instances').select('id').where('parent_id', '=', deal.id).execute()).toEqual([])
    expect((await s.req('POST', `/v1/deals/${deal.id}/stage`, 'owner', { stage_id: s.stage('Nabídka') }, '"1"')).statusCode).toBe(200)
  })

  it('sleva 15 %: brána drží, schvaluje přímý nadřízený, vlastník rozhodnout nesmí', async () => {
    const deal = await s.newDeal('100000.00', '85000.00')
    expect((await s.req('POST', `/v1/deals/${deal.id}/stage`, 'owner', { stage_id: s.stage('Nabídka') }, '"1"')).statusCode).toBe(409)
    const started = await s.startApproval(deal.id)
    expect(started.statusCode).toBe(201)
    const inst = started.json()
    expect(contract.validateSchema('ProcessInstance', inst)).toEqual([])
    expect(inst.approval).toMatchObject({ required_level: 1, snapshot: { discount_percent: 15, discount_amount: czk('15000.00') } })
    expect(inst.approval.steps[0]).toMatchObject({ level: 1, approver_id: s.ids.M1, decision: 'pending', triggered_by: null })
    expect((await s.req('POST', `/v1/processes/${inst.id}/decision`, 'owner', { decision: 'approve' }, `"${inst.version}"`)).statusCode).toBe(403)
    const ok = await s.req('POST', `/v1/processes/${inst.id}/decision`, 'm1', { decision: 'approve' }, `"${inst.version}"`)
    expect(ok.statusCode).toBe(200)
    expect(ok.json().status).toBe('approved')
    expect((await s.req('GET', `/v1/processes/${inst.id}`, 'm1')).json().approval.steps[0].triggered_by).toEqual(['discount_percent'])
    expect((await s.req('POST', `/v1/deals/${deal.id}/stage`, 'owner', { stage_id: s.stage('Nabídka') }, '"1"')).statusCode).toBe(200)
  })

  it('stav bran čtením bez vedlejších účinků, přechod pak neshodu zneplatní (ADR-65, ADR-119)', async () => {
    const gates = async (dealId: string) => {
      const res = await s.req('GET', `/v1/deals/${dealId}/gates`, 'owner')
      expect(res.statusCode).toBe(200)
      expect(contract.validateSchema('DealGates', res.json())).toEqual([])
      return res.json().stages as { stage_id: string; gates: { process_type: string; reason: string; satisfied: boolean; process_id: string | null }[] }[]
    }
    const nabidka = (stages: Awaited<ReturnType<typeof gates>>) => stages.find((x) => x.stage_id === s.stage('Nabídka'))!.gates[0]!
    const plain = await s.newDeal(null, '1000.00')
    expect(nabidka(await gates(plain.id))).toMatchObject({ reason: 'not_required', satisfied: true })

    const deal = await s.newDeal('100000.00', '85000.00')
    const stages = await gates(deal.id)
    expect(stages.map((x) => x.stage_id)).toEqual([s.stage('Nabídka'), s.stage('Vyhráno')])
    expect(nabidka(stages)).toMatchObject({ process_type: 'discount_approval', reason: 'missing', satisfied: false, process_id: null })
    const inst = (await s.startApproval(deal.id)).json()
    expect(nabidka(await gates(deal.id))).toMatchObject({ reason: 'in_progress', process_id: inst.id })
    await s.req('POST', `/v1/processes/${inst.id}/decision`, 'm1', { decision: 'approve' }, `"${inst.version}"`)
    expect(nabidka(await gates(deal.id))).toMatchObject({ reason: 'satisfied', satisfied: true, process_id: inst.id })

    // Částka se změní mimo API, takže schválení přestane odpovídat. Čtení ho nesmí zneplatnit.
    await t.db.updateTable('deals.deals').set({ amount: '80000.00' }).where('id', '=', deal.id).execute()
    expect(nabidka(await gates(deal.id))).toMatchObject({ reason: 'approval_mismatch', satisfied: false, process_id: inst.id })
    expect((await s.req('GET', `/v1/processes/${inst.id}`, 'owner')).json().status).toBe('approved')
    expect((await s.req('POST', `/v1/deals/${deal.id}/stage`, 'owner', { stage_id: s.stage('Nabídka') }, '"1"')).statusCode).toBe(409)
    expect((await s.req('GET', `/v1/processes/${inst.id}`, 'owner')).json().status).toBe('invalidated')
  })

  it('dvě úrovně: stejný nadřízený nesmí schválit obě, druhá eskaluje výš (ADR-86)', async () => {
    const deal = await s.newDeal('100000.00', '75000.00')
    let inst = (await s.startApproval(deal.id)).json()
    expect(inst.approval.required_level).toBe(2)
    inst = (await s.req('POST', `/v1/processes/${inst.id}/decision`, 'm1', { decision: 'approve' }, `"${inst.version}"`)).json()
    expect(inst.status).toBe('active')
    expect(inst.approval.steps[1]).toMatchObject({ level: 2, approver_id: s.ids.M2, assignment_cause: 'escalated', decision: 'pending' })
    expect((await s.req('POST', `/v1/processes/${inst.id}/decision`, 'm1', { decision: 'approve' }, `"${inst.version}"`)).statusCode).toBe(403)
    const fin = await s.req('POST', `/v1/processes/${inst.id}/decision`, 'm2', { decision: 'approve' }, `"${inst.version}"`)
    expect(fin.json().status).toBe('approved')
    const events = await t.db.selectFrom('platform.outbox').select('type').where('aggregate_id', '=', inst.id).execute()
    expect(events.map((e) => e.type).filter((x) => x.startsWith('discount_approval'))).toEqual([
      'discount_approval.step_assigned',
      'discount_approval.step_decided',
      'discount_approval.step_assigned',
      'discount_approval.step_decided',
    ])
  })

  it('zamítnutí vyžaduje komentář a ukončí schválení', async () => {
    const deal = await s.newDeal('100000.00', '88000.00')
    const inst = (await s.startApproval(deal.id)).json()
    expect((await s.req('POST', `/v1/processes/${inst.id}/decision`, 'm1', { decision: 'reject' }, `"${inst.version}"`)).statusCode).toBe(422)
    const rej = await s.req('POST', `/v1/processes/${inst.id}/decision`, 'm1', { decision: 'reject', comment: 'příliš vysoká sleva' }, `"${inst.version}"`)
    expect(rej.json().status).toBe('rejected')
  })

  it('změna částky schválení synchronně zneplatní a brána znovu drží (ADR-65, ADR-72)', async () => {
    const deal = await s.newDeal('100000.00', '85000.00')
    const inst = (await s.startApproval(deal.id)).json()
    await s.req('POST', `/v1/processes/${inst.id}/decision`, 'm1', { decision: 'approve' }, `"${inst.version}"`)
    expect((await s.req('PATCH', `/v1/deals/${deal.id}`, 'owner', { amount: czk('80000.00') }, '"1"')).statusCode).toBe(200)
    expect((await s.req('GET', `/v1/processes/${inst.id}`, 'owner')).json().status).toBe('invalidated')
    const ev = await t.db.selectFrom('platform.outbox').select('data').where('type', '=', 'discount_approval.invalidated').where('aggregate_id', '=', inst.id).executeTakeFirstOrThrow()
    expect(ev.data).toMatchObject({ cause: 'amount_changed', deal_id: deal.id })
    expect((await s.req('POST', `/v1/deals/${deal.id}/stage`, 'owner', { stage_id: s.stage('Nabídka') }, '"2"')).statusCode).toBe(409)
  })

  it('změna vlastníka s aktivním schválením: jen crm:processes:manage a přepočet schvalovatele (ADR-86, ADR-97)', async () => {
    const deal = await s.newDeal('100000.00', '85000.00')
    const inst = (await s.startApproval(deal.id)).json()
    expect((await s.req('PATCH', `/v1/deals/${deal.id}`, 'owner', { owner_id: s.ids.M1 }, '"1"')).statusCode).toBe(403)
    expect((await s.req('PATCH', `/v1/deals/${deal.id}`, 'm2', { owner_id: s.ids.M1 }, '"1"')).statusCode).toBe(200)
    const after = (await s.req('GET', `/v1/processes/${inst.id}`, 'm2')).json()
    expect(after.approval.steps[0]).toMatchObject({ approver_id: s.ids.M2, assignment_cause: 'owner_changed', decision: 'pending' })
  })
})

describe.skipIf(!DATABASE_URL)('politika revert_to_gate_stage (ADR-65, ADR-72, ADR-84)', () => {
  let t: TestApp
  let s: Awaited<ReturnType<typeof setup>>

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!, { policies: { approval_invalidation_effect: 'revert_to_gate_stage' } })
    s = await setup(t)
    await s.req('POST', '/v1/settings/discount-rules', 'admin', { level: 1, active: true, min_discount_percent: 10, approver: { kind: 'manager_level', manager_level: 1 } })
  })
  afterAll(async () => {
    await t?.close()
  })

  it('zneplatnění vrátí obchod systémovou změnou před bránu', async () => {
    const deal = await s.newDeal('100000.00', '85000.00')
    const inst = (await s.startApproval(deal.id)).json()
    await s.req('POST', `/v1/processes/${inst.id}/decision`, 'm1', { decision: 'approve' }, `"${inst.version}"`)
    expect((await s.req('POST', `/v1/deals/${deal.id}/stage`, 'owner', { stage_id: s.stage('Nabídka') }, '"1"')).statusCode).toBe(200)
    const res = await s.req('PATCH', `/v1/deals/${deal.id}`, 'owner', { amount: czk('70000.00') }, '"2"')
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ stage_id: s.stage('Kvalifikace'), version: 4 })
    const hist = (await s.req('GET', `/v1/deals/${deal.id}/history`, 'owner')).json().items.at(-1)
    expect(hist).toMatchObject({ change_type: 'stage_changed', cause: 'approval_invalidated', actor_id: null })
  })
})

describe.skipIf(!DATABASE_URL)('funkční flag margin_rules řídí maržová pravidla (ADR-50, ADR-81, ADR-93, ADR-137)', () => {
  let t: TestApp
  let s: Awaited<ReturnType<typeof setup>>
  const audits = async (dealId: string) =>
    (await t.db.selectFrom('platform.audit_events').select('reason').where('action', '=', 'discount_rules.evaluated').where('entity_id', '=', dealId).execute()).map((a) => a.reason)
  const nabidka = async (dealId: string) => {
    const res = await s.req('GET', `/v1/deals/${dealId}/gates`, 'owner')
    expect(res.statusCode).toBe(200)
    return res.json().stages.find((x: { stage_id: string }) => x.stage_id === s.stage('Nabídka')).gates[0]
  }

  beforeAll(async () => {
    // Funkci margin_rules lze zapnout, jen když zapnutý modul dodává nákupní ceny (ADR-155). Testovací modul zastupuje adaptér ERP.
    const erp: ModuleDefinition = { id: 'erpstub', category: 'connector', dependsOn: ['platform'], migrations: null, personalData: false, erasurePhase: null, operations: {}, provides: ['product_cost_prices'] }
    t = await createTestApp(DATABASE_URL!, { extraModules: [erp] })
    s = await setup(t)
    // Jediné pravidlo je maržové. Nákupní ceny zatím nejsou, marži nelze spočítat (ADR-81).
    expect((await s.req('POST', '/v1/settings/discount-rules', 'admin', { level: 1, active: true, max_margin_percent: 5, approver: { kind: 'manager_level', manager_level: 1 } })).statusCode).toBe(201)
  })
  afterAll(async () => {
    await t?.close()
  })

  it('s vypnutým flagem se maržové pravidlo neuplatní a průchod branou se neaudituje', async () => {
    const deal = await s.newDeal('100000.00', '85000.00')
    expect(await nabidka(deal.id)).toMatchObject({ reason: 'not_required', satisfied: true })
    const res = await s.startApproval(deal.id)
    expect(res.statusCode).toBe(422)
    expect(res.json().type).toContain('approval-not-required')
    expect((await s.req('POST', `/v1/deals/${deal.id}/stage`, 'owner', { stage_id: s.stage('Nabídka') }, '"1"')).statusCode).toBe(200)
    // Vyhodnocení při spuštění se audituje i s odpovědí approval-not-required, průchod branou bez aktivního maržového pravidla ne (ADR-93).
    expect(await audits(deal.id)).toEqual(['required_level=0'])
  })

  it('se zapnutým flagem chybějící marže podmínku splní, úroveň se vyžaduje a brána i čtení se shodují', async () => {
    expect((await s.req('PUT', '/v1/settings/features/feature.margin_rules', 'admin', { enabled: true, reason: 'test marže' })).statusCode).toBe(200)
    const deal = await s.newDeal('100000.00', '85000.00')
    expect(await nabidka(deal.id)).toMatchObject({ reason: 'missing', satisfied: false })
    expect((await s.req('POST', `/v1/deals/${deal.id}/stage`, 'owner', { stage_id: s.stage('Nabídka') }, '"1"')).statusCode).toBe(409)
    // Průchod branou s aktivním maržovým pravidlem bez crm:products:cost se audituje (ADR-93).
    expect(await audits(deal.id)).toEqual(['required_level=1'])

    const started = await s.startApproval(deal.id)
    expect(started.statusCode).toBe(201)
    const inst = started.json()
    expect(inst.approval.required_level).toBe(1)
    expect(inst.approval.snapshot.margin_percent).toBeNull()
    // Bez crm:products:cost se nepozná, že úroveň vyvolala marže (ADR-81).
    expect(inst.approval.steps[0]).toMatchObject({ level: 1, approver_id: s.ids.M1, triggered_by: null })
    expect((await s.req('GET', `/v1/processes/${inst.id}`, 'm1')).json().approval.steps[0].triggered_by).toEqual(['margin'])
    await s.req('POST', `/v1/processes/${inst.id}/decision`, 'm1', { decision: 'approve' }, `"${inst.version}"`)
    expect(await nabidka(deal.id)).toMatchObject({ reason: 'satisfied', satisfied: true })
    expect((await s.req('POST', `/v1/deals/${deal.id}/stage`, 'owner', { stage_id: s.stage('Nabídka') }, '"1"')).statusCode).toBe(200)

    // Obchod bez slevy schválení nevyžaduje ani se zapnutým flagem (ADR-72).
    const plain = await s.newDeal(null, '1000.00')
    expect(await nabidka(plain.id)).toMatchObject({ reason: 'not_required', satisfied: true })
  })
})
