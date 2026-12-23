import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { contract, createTestApp, type TestApp } from './helpers.js'
import type { DirectoryStatus, UserDirectory } from '../src/platform/keycloak.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const czk = (amount: string) => ({ amount, currency: 'CZK' })

class FakeDirectory implements UserDirectory {
  readonly states = new Map<string, DirectoryStatus>()
  async status(id: string): Promise<DirectoryStatus> {
    return this.states.get(id) ?? 'enabled'
  }
}

// Přidělené kroky neaktivního uživatele se přeřadí eskalací podle ADR-76 s auditem (ADR-138, ADR-150).
// Hierarchie OWNER → M1 → M2 → M3, schvaluje přímý nadřízený vlastníka.
describe.skipIf(!DATABASE_URL)('přeřazení kroků neaktivního uživatele (ADR-150)', () => {
  let t: TestApp
  const directory = new FakeDirectory()
  const ids = { OWNER: randomUUID(), M1: randomUUID(), M2: randomUUID(), M3: randomUUID(), ADMIN: randomUUID() }
  const auth: Record<string, string> = {}
  let accountId: string
  let pipelineId: string
  let firstStage: string

  const req = (method: string, url: string, who: string, payload?: object, ifMatch?: string) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: auth[who]!, ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) },
      ...(payload ? { payload } : {}),
    })
  // Deaktivace v Keycloaku, běh úlohy a doručení události odběratelům.
  const deactivate = async (id: string) => {
    directory.states.set(id, 'disabled')
    await t.scheduler.run('platform.user_status_sync')
    await t.deliver()
  }
  const reactivate = async (id: string) => {
    directory.states.set(id, 'enabled')
    await t.scheduler.run('platform.user_status_sync')
    await t.deliver()
  }
  const newDiscountDeal = async () =>
    (await req('POST', '/v1/deals', 'owner', { name: `D ${randomUUID()}`, account_id: accountId, pipeline_id: pipelineId, stage_id: firstStage, amount: czk('85000.00'), list_amount: czk('100000.00'), owner_id: ids.OWNER })).json()
  const startApproval = async () => {
    const deal = await newDiscountDeal()
    const res = await req('POST', '/v1/processes', 'owner', { type: 'discount_approval', parent_type: 'deal', parent_id: deal.id })
    expect(res.statusCode).toBe(201)
    return res.json()
  }
  const getProcess = async (id: string) => (await req('GET', `/v1/processes/${id}`, 'admin')).json()
  const outbox = (type: string, processId: string) =>
    t.db.selectFrom('platform.outbox').select(['data', 'actor', 'causation_id']).where('type', '=', type).where('aggregate_id', '=', processId).orderBy('occurred_at').execute()
  const audits = (processId: string) =>
    t.db.selectFrom('platform.audit_events').select(['action', 'actor_type', 'reason']).where('entity_type', '=', 'process').where('entity_id', '=', processId).orderBy('id').execute()

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!, { userDirectory: directory })
    auth.owner = await t.signIn(ids.OWNER, ['sales'])
    auth.m1 = await t.signIn(ids.M1, ['manager'])
    auth.m2 = await t.signIn(ids.M2, ['manager'])
    auth.m3 = await t.signIn(ids.M3, ['manager'])
    auth.admin = await t.signIn(ids.ADMIN, ['admin'])
    const team = (await req('POST', '/v1/org/teams', 'admin', { name: `T ${randomUUID()}` })).json()
    for (const [user, manager] of [[ids.OWNER, ids.M1], [ids.M1, ids.M2], [ids.M2, ids.M3], [ids.M3, null]] as const) {
      expect((await req('POST', '/v1/org/assignments', 'admin', { user_id: user, ...(manager ? { manager_id: manager } : {}), team_id: team.id, valid_from: '2020-01-01', reason: 'nástup' })).statusCode).toBe(201)
    }
    const pipeline = (
      await req('POST', '/v1/pipelines', 'admin', {
        name: `Neaktivní ${randomUUID()}`,
        stages: [
          { name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10 },
          { name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 30, is_won: true },
          { name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 40, is_lost: true },
        ],
      })
    ).json()
    pipelineId = pipeline.id
    firstStage = pipeline.stages.find((s: { name: string }) => s.name === 'Kvalifikace').id
    accountId = (await req('POST', '/v1/accounts', 'owner', { name: 'Neaktivní s.r.o.', owner_id: ids.OWNER })).json().id
    expect((await req('POST', '/v1/settings/discount-rules', 'admin', { level: 1, active: true, min_discount_percent: 10, approver: { kind: 'manager_level', manager_level: 1 } })).statusCode).toBe(201)
    // Ostatní testy začínají s kontrolovanými uživateli, aby dávka úlohy zahrnula všechny.
    await t.scheduler.run('platform.user_status_sync')
  })
  afterAll(async () => {
    await t?.close()
  })

  it('escalate: úroveň neaktivního schvalovatele přejde na dalšího nadřízeného s příčinou assignee_inactive a auditem', async () => {
    const inst = await startApproval()
    expect(inst.approval.steps[0]).toMatchObject({ approver_id: ids.M1, assignment_cause: 'rule' })
    await deactivate(ids.M1)
    try {
      const after = await getProcess(inst.id)
      expect(contract.validateSchema('ProcessInstance', after)).toEqual([])
      expect(after.approval.steps[0]).toMatchObject({ approver_id: ids.M2, assignment_cause: 'assignee_inactive', unassigned: false, decision: 'pending' })
      expect(after.assignee_id).toBe(ids.M2)
      const events = await outbox('discount_approval.step_assigned', inst.id)
      expect(events.at(-1)).toMatchObject({ data: { approver_id: ids.M2, cause: 'assignee_inactive', unassigned: false }, actor: { type: 'system', id: null } })
      expect(events.at(-1)!.causation_id).not.toBeNull()
      expect((await audits(inst.id)).at(-1)).toEqual({ action: 'discount_approval.reassigned', actor_type: 'system', reason: 'assignee_inactive escalated' })
      const history = (await req('GET', `/v1/processes/${inst.id}/history`, 'admin')).json().items
      expect(history.at(-1)).toMatchObject({ change_type: 'assigned', assignee_id: ids.M2, assignment_cause: 'assignee_inactive', actor_id: null })
      // Nový schvalovatel rozhodne, neaktivní už ne.
      expect((await req('POST', `/v1/processes/${inst.id}/decision`, 'm1', { decision: 'approve' }, `"${after.version}"`)).statusCode).toBe(403)
      expect((await req('POST', `/v1/processes/${inst.id}/decision`, 'm2', { decision: 'approve' }, `"${after.version}"`)).json().status).toBe('approved')
      // Nová schválení neaktivního uživatele nevyberou.
      const next = await startApproval()
      expect(next.approval.steps[0]).toMatchObject({ approver_id: ids.M2, assignment_cause: 'escalated' })
      // Opakované doručení nic nezdvojí.
      const count = (await outbox('discount_approval.step_assigned', inst.id)).length
      await t.deliver()
      expect((await outbox('discount_approval.step_assigned', inst.id)).length).toBe(count)
    } finally {
      await reactivate(ids.M1)
    }
  })

  it('reject_start: úroveň neaktivního schvalovatele zůstane unassigned bez eskalace (ADR-86)', async () => {
    const inst = await startApproval()
    await t.db.updateTable('processes.instances').set({ policy_snapshot: JSON.stringify({ ...inst.policy_snapshot, approver_unavailable_action: 'reject_start' }) }).where('id', '=', inst.id).execute()
    await deactivate(ids.M1)
    try {
      const after = await getProcess(inst.id)
      expect(after.approval.steps[0]).toMatchObject({ approver_id: null, unassigned: true, assignment_cause: 'assignee_inactive' })
      expect(after.unassigned).toBe(true)
      expect((await audits(inst.id)).at(-1)).toMatchObject({ action: 'discount_approval.reassigned', reason: 'assignee_inactive unassigned' })
      // Fronta unassigned pro držitele crm:processes:manage úroveň ukáže.
      const queue = (await req('GET', '/v1/processes?queue=unassigned', 'admin')).json().items.map((i: { id: string }) => i.id)
      expect(queue).toContain(inst.id)
    } finally {
      await reactivate(ids.M1)
    }
  })

  it('předprodej neaktivního řešitele bez řešitele z definice přejde do unassigned a upozornění dostanou správci', async () => {
    const engineer = randomUUID()
    auth.engineer = await t.signIn(engineer, ['sales'])
    await t.scheduler.run('platform.user_status_sync')
    const deal = await newDiscountDeal()
    const inst = (await req('POST', '/v1/processes', 'owner', { type: 'presales', parent_type: 'deal', parent_id: deal.id, assignee_id: engineer })).json()
    expect(inst.assignee_id).toBe(engineer)
    await deactivate(engineer)
    const after = await getProcess(inst.id)
    expect(after).toMatchObject({ assignee_id: null, assignee_role: null, unassigned: true })
    expect((await outbox('process.assignee_changed', inst.id)).at(-1)).toMatchObject({
      data: { process_id: inst.id, process_type: 'presales', from_assignee_id: engineer, to_assignee_id: null, unassigned: true, cause: 'assignee_inactive' },
      actor: { type: 'system', id: null },
    })
    expect((await audits(inst.id)).at(-1)).toMatchObject({ action: 'process.reassigned', actor_type: 'system', reason: 'assignee_inactive unassigned' })
    // Neaktivního uživatele nejde přidělit ručně.
    expect((await req('POST', `/v1/processes/${inst.id}/assignee`, 'admin', { assignee_id: engineer, reason: 'zpět' }, `"${after.version}"`)).statusCode).toBe(422)
  })

  it('fronta role se mění, jen když v ní nezbude oprávněný držitel', async () => {
    // Fronta role legal, jejíž členové mají crm:processes:write i crm:processes:queue (ADR-175).
    const only = randomUUID()
    await t.signIn(only, ['legal'])
    await t.scheduler.run('platform.user_status_sync')
    const deal = await newDiscountDeal()
    const inst = (await req('POST', '/v1/processes', 'owner', { type: 'presales', parent_type: 'deal', parent_id: deal.id, assignee_id: ids.M2 })).json()
    await t.db.updateTable('processes.instances').set({ assignee_id: null, assignee_role: 'legal' }).where('id', '=', inst.id).execute()
    const before = await getProcess(inst.id)
    const second = randomUUID()
    await t.signIn(second, ['legal'])
    await t.scheduler.run('platform.user_status_sync')
    // Druhý držitel role zůstává, fronta se nemění.
    await deactivate(only)
    expect(await getProcess(inst.id)).toMatchObject({ assignee_role: 'legal', unassigned: false, version: before.version })
    // Poslední držitel role vypadne, fronta je nedostupná a fáze přejde do unassigned.
    await deactivate(second)
    expect(await getProcess(inst.id)).toMatchObject({ assignee_id: null, unassigned: true })
  })

  it('znovu povolený uživatel se před doručením události nepřeřazuje', async () => {
    const inst = await startApproval()
    directory.states.set(ids.M1, 'disabled')
    await t.scheduler.run('platform.user_status_sync')
    directory.states.set(ids.M1, 'enabled')
    await t.scheduler.run('platform.user_status_sync')
    await t.deliver()
    expect((await getProcess(inst.id)).approval.steps[0]).toMatchObject({ approver_id: ids.M1, assignment_cause: 'rule' })
  })
})
