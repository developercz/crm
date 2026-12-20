import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp } from './helpers.js'
import type { ModuleDefinition } from '../src/platform/modules.js'
import type { Handler } from '../src/platform/events.js'
import { CORE_ERASURE_PHASE } from '../src/modules/core/index.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const SALES = randomUUID()
const REQUESTER = randomUUID()
const APPROVER = randomUUID()
const TEAM = randomUUID()
const czk = (amount: string) => ({ amount, currency: 'CZK' })

describe.skipIf(!DATABASE_URL)('audit jako samostatná fáze výmazu před vlastníkem subjektu (ADR-89, ADR-107)', () => {
  let t: TestApp
  const auth: Record<string, string> = {}
  // Důvody v auditu u sledovaných záznamů v okamžiku, kdy začíná fáze vlastníků subjektu.
  const watched: string[] = []
  let atOwnerPhase: { entity_id: string | null; reason: string | null }[] | null = null
  const probe: Handler = {
    name: 'probe.owner_phase',
    types: ['privacy.erasure_phase_started'],
    async handle(event, { db }) {
      if ((event.data as { phase: number }).phase !== CORE_ERASURE_PHASE || !watched.length) return
      atOwnerPhase = await db.selectFrom('platform.audit_events').select(['entity_id', 'reason']).where('entity_id', 'in', watched).execute()
    },
  }
  // Testovací rozšíření jen s odběrem začátku fáze, aby test viděl stav mezi fázemi.
  const probeModule: ModuleDefinition = { id: 'probe', category: 'extension', dependsOn: ['platform'], migrations: null, personalData: false, erasurePhase: null, operations: {}, eventHandlers: [probe] }

  const req = (method: string, url: string, who: string, payload?: object, ifMatch?: string) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: auth[who]!, ...(method === 'POST' || method === 'PATCH' ? { 'idempotency-key': randomUUID() } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) },
      ...(payload ? { payload } : {}),
    })
  const audit = (entityType: string, entityId: string, reason: string) =>
    t.db.insertInto('platform.audit_events').values({ actor_type: 'user', actor_id: SALES, action: `${entityType}.updated`, outcome: 'success', entity_type: entityType, entity_id: entityId, changed_fields: [], reason, correlation_id: null }).execute()
  const reasons = async (ids: string[]) => (await t.db.selectFrom('platform.audit_events').select('reason').where('entity_id', 'in', ids).where('reason', 'is not', null).execute()).map((r) => r.reason)

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!, { extraModules: [probeModule] })
    auth.sales = `Bearer ${await t.token(SALES, ['sales'])}`
    auth.requester = `Bearer ${await t.token(REQUESTER, ['admin'])}`
    auth.approver = `Bearer ${await t.token(APPROVER, ['admin'])}`
    for (const who of ['sales', 'requester', 'approver']) await req('GET', '/v1/users/me', who)
    await t.db.insertInto('org.teams').values({ id: TEAM, name: 'Prodej', status: 'active', version: 1 } as never).execute()
    await req('POST', '/v1/org/assignments', 'approver', { user_id: SALES, team_id: TEAM, valid_from: '2020-01-01', reason: 'nástup' })
    await req('POST', '/v1/pipelines', 'approver', {
      name: 'Výmaz auditu',
      team_id: TEAM,
      stages: [
        { name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10 },
        { name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 20, is_won: true },
        { name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 30, is_lost: true },
      ],
    })
  })
  afterAll(async () => {
    await t?.close()
  })

  it('důvody u kontaktu a leadu smaže fáze auditu dřív, než začne fáze vlastníků, důvody obchodu a podprocesu smažou jejich moduly', async () => {
    const lead = (await req('POST', '/v1/leads', 'sales', { first_name: 'Eva', last_name: 'Auditní', email: `${randomUUID()}@gama.cz`, company_name: `Gama ${randomUUID()}`, source: 'web', owner_id: SALES })).json().lead
    await req('POST', `/v1/leads/${lead.id}/status`, 'sales', { status: 'qualified' }, '"1"')
    const conv = await req('POST', `/v1/leads/${lead.id}/convert`, 'sales', { deal_amount: czk('1000.00') }, '"2"')
    expect(conv.statusCode).toBe(200)
    const { contact_id: contactId, deal_id: dealId } = conv.json() as { contact_id: string; deal_id: string }
    const process = await req('POST', '/v1/processes', 'sales', { type: 'presales', parent_type: 'deal', parent_id: dealId })
    expect(process.statusCode).toBe(201)
    const processId = process.json().id as string
    const unrelated = (await req('POST', '/v1/contacts', 'sales', { last_name: 'Jiná', email: `${randomUUID()}@x.cz`, owner_id: SALES })).json().id as string

    await audit('contact', contactId, 'Paní Auditní volala z 601 123 456')
    await audit('lead', lead.id, 'Eva Auditní nechce newsletter')
    await audit('deal', dealId, 'Sleva pro paní Auditní')
    await audit('process', processId, 'Paní Auditní chce demo')
    await audit('contact', unrelated, 'Jiný důvod')
    watched.push(contactId, lead.id)

    const r = (await req('POST', '/v1/privacy/erasure-requests', 'requester', { subject_type: 'contact', subject_id: contactId, reason_code: 'subject_request' })).json()
    expect((await req('POST', `/v1/privacy/erasure-requests/${r.id}/decision`, 'approver', { decision: 'approve' }, `"${r.version}"`)).statusCode).toBe(200)
    await t.deliver()

    const done = (await req('GET', `/v1/privacy/erasure-requests/${r.id}`, 'approver')).json()
    expect(done.status).toBe('completed')
    const auditRun = done.modules.find((m: { module_id: string }) => m.module_id === 'audit')
    expect(auditRun).toMatchObject({ status: 'completed', counts: { audit_reasons: 2 } })
    expect(auditRun.phase).toBeLessThan(CORE_ERASURE_PHASE)

    // Fáze vlastníků začala, až když v auditu u kontaktu a leadu subjektu nezůstal důvod.
    expect(atOwnerPhase).not.toBeNull()
    expect(atOwnerPhase!.length).toBeGreaterThanOrEqual(2)
    expect(atOwnerPhase!.filter((a) => a.reason !== null)).toEqual([])

    // Obchod z konverze a jeho podproces jsou zasažené výmazem, jejich důvody smažou obchody a podprocesy (ADR-128, T25).
    expect(await reasons([contactId, lead.id, dealId, processId])).toEqual([])
    expect(await reasons([unrelated])).toEqual(['Jiný důvod'])
  })

  // Žádost schválená před nasazením B9 má uložený plán bez auditu a s core a leads ve fázi 4.
  const oldPlanCase = async () => {
    const contactId = (await req('POST', '/v1/contacts', 'sales', { last_name: 'Stará', email: `${randomUUID()}@x.cz`, owner_id: SALES })).json().id as string
    await audit('contact', contactId, 'Paní Stará volala')
    watched.length = 0
    watched.push(contactId)
    atOwnerPhase = null
    const r = (await req('POST', '/v1/privacy/erasure-requests', 'requester', { subject_type: 'contact', subject_id: contactId, reason_code: 'subject_request' })).json()
    expect((await req('POST', `/v1/privacy/erasure-requests/${r.id}/decision`, 'approver', { decision: 'approve' }, `"${r.version}"`)).statusCode).toBe(200)
    await t.db.deleteFrom('privacy.module_runs').where('request_id', '=', r.id).where('module_id', '=', 'audit').execute()
    await t.db.updateTable('privacy.module_runs').set({ phase: 4 }).where('request_id', '=', r.id).where('module_id', 'in', ['core', 'leads']).execute()
    return { requestId: r.id as string, contactId }
  }
  const finish = async (requestId: string, contactId: string) => {
    const done = (await req('GET', `/v1/privacy/erasure-requests/${requestId}`, 'approver')).json()
    expect(done.status).toBe('completed')
    const phases = Object.fromEntries(done.modules.map((m: { module_id: string; phase: number; status: string }) => [m.module_id, m.phase]))
    expect(phases).toMatchObject({ audit: 4, core: CORE_ERASURE_PHASE, leads: CORE_ERASURE_PHASE })
    expect(done.modules.find((m: { module_id: string }) => m.module_id === 'audit')).toMatchObject({ status: 'completed', counts: { audit_reasons: 1 } })
    expect(atOwnerPhase).not.toBeNull()
    expect(atOwnerPhase!.filter((e) => e.entity_id === contactId && e.reason !== null)).toEqual([])
    const synced = await t.db.selectFrom('platform.audit_events').select(['action', 'changed_fields']).where('entity_id', '=', requestId).where('action', '=', 'privacy.erasure_plan_synced').execute()
    expect(synced).toHaveLength(1)
    expect(synced[0]!.changed_fields).toEqual(['audit', 'core', 'leads'])
  }

  it('žádost se starým plánem uprostřed výmazu doběhne podle aktuálního registru a audit proběhne před vlastníky', async () => {
    const { requestId, contactId } = await oldPlanCase()
    // Fáze 1 až 3 doběhnou, další fáze se vybere až podle plánu srovnaného s registrem.
    await t.deliver()
    await finish(requestId, contactId)
  })

  it('žádost se starým plánem, která při nasazení běží ve fázi vlastníků, srovná úloha a fáze začne znovu', async () => {
    const { requestId, contactId } = await oldPlanCase()
    // Fáze 1 až 3 dokončené před nasazením, žádost čeká ve fázi 4 na core a leads, kteří na fázi 4 už nezareagují.
    await t.db.updateTable('privacy.module_runs').set({ status: 'completed', finished_at: new Date() }).where('request_id', '=', requestId).where('phase', '<', 4).execute()
    await t.db.updateTable('privacy.module_runs').set({ status: 'processing', deadline_at: new Date(Date.now() + 3_600_000) }).where('request_id', '=', requestId).where('module_id', 'in', ['core', 'leads']).execute()
    await t.db.updateTable('privacy.erasure_requests').set({ current_phase: 4 }).where('id', '=', requestId).execute()
    await t.deliver()
    expect((await req('GET', `/v1/privacy/erasure-requests/${requestId}`, 'approver')).json().status).toBe('processing')

    expect(await t.scheduler.run('privacy.plan_sync')).toBe(1)
    expect(await t.scheduler.run('privacy.plan_sync')).toBe(0)
    await t.deliver()
    await finish(requestId, contactId)
  })

  it('žádost se starým plánem ve stavu approved spustí úloha od první fáze a selhaná žádost se srovná při opakování', async () => {
    const approved = await oldPlanCase()
    await t.db.updateTable('privacy.module_runs').set({ status: 'waiting', deadline_at: null }).where('request_id', '=', approved.requestId).execute()
    await t.db.updateTable('privacy.erasure_requests').set({ status: 'approved', current_phase: null }).where('id', '=', approved.requestId).execute()
    await t.db.deleteFrom('platform.outbox').where('aggregate_id', '=', approved.requestId).where('type', '=', 'privacy.erasure_phase_started').execute()
    expect(await t.scheduler.run('privacy.plan_sync')).toBe(1)
    await t.deliver()
    await finish(approved.requestId, approved.contactId)

    // Selhaná žádost se starým plánem: úloha ji srovná a opakování pokračuje podle registru.
    const failed = await oldPlanCase()
    await t.db.updateTable('privacy.module_runs').set({ status: 'completed', finished_at: new Date() }).where('request_id', '=', failed.requestId).where('phase', '<', 4).execute()
    await t.db.updateTable('privacy.module_runs').set({ status: 'failed', error_code: 'timeout' }).where('request_id', '=', failed.requestId).where('module_id', 'in', ['core', 'leads']).execute()
    const row = await t.db.updateTable('privacy.erasure_requests').set({ status: 'failed', current_phase: 4 }).where('id', '=', failed.requestId).returning('version').executeTakeFirstOrThrow()
    await t.deliver()
    const retry = await req('POST', `/v1/privacy/erasure-requests/${failed.requestId}/retry`, 'approver', undefined, `"${row.version}"`)
    expect(retry.statusCode).toBe(202)
    await t.deliver()
    await finish(failed.requestId, failed.contactId)
  })
})
