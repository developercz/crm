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
})
