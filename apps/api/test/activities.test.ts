import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { recordSourceActivity } from '../src/modules/activities/index.js'
import { contract, createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const SALES = randomUUID()
const OTHER = randomUUID()

describe.skipIf(!DATABASE_URL)('aktivity (ADR-27, ADR-44, ADR-61, ADR-89)', () => {
  let t: TestApp
  const auth: Record<string, string> = {}

  const req = (method: string, url: string, who: string, payload?: object) =>
    t.app.inject({ method: method as 'POST', url, headers: { authorization: auth[who]!, ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}) }, ...(payload ? { payload } : {}) })

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    auth.sales = `Bearer ${await t.token(SALES, ['sales'])}`
    auth.other = `Bearer ${await t.token(OTHER, ['sales'])}`
    auth.admin = `Bearer ${await t.token(randomUUID(), ['admin'])}`
  })
  afterAll(async () => {
    await t?.close()
  })

  const newLead = async (who = 'sales', owner = SALES) => (await req('POST', '/v1/leads', who, { last_name: 'Kontakt', source: 'web', owner_id: owner })).json().lead

  it('aktivita musí mít vazbu, událost nenese předmět ani úryvek', async () => {
    const lead = await newLead()
    expect((await req('POST', '/v1/activities', 'sales', { kind: 'note', occurred_at: '2026-12-01T10:00:00Z' })).statusCode).toBe(422)
    const res = await req('POST', '/v1/activities', 'sales', { kind: 'call', occurred_at: '2026-12-01T10:00:00Z', subject: 'Hovor s paní Novou', body_snippet: 'tel. 601 123 456', lead_id: lead.id })
    expect(res.statusCode).toBe(201)
    expect(contract.validateSchema('Activity', res.json())).toEqual([])
    const ev = await t.db.selectFrom('platform.outbox').select('data').where('aggregate_id', '=', res.json().id).executeTakeFirstOrThrow()
    // Kontroluje se celý předmět a úryvek a názvy polí. Regulární výraz na část čísla by náhodně trefil hexadecimální
    // číslice v UUID (asi 1 % běhů), proto test dřív občas padal.
    const data = ev.data as Record<string, unknown>
    expect(Object.keys(data)).not.toContain('subject')
    expect(Object.keys(data)).not.toContain('body_snippet')
    expect(JSON.stringify(data)).not.toContain('Hovor s paní Novou')
    expect(JSON.stringify(data)).not.toContain('601 123 456')
  })

  it('první hovor přepne nový lead do contacted, poznámka ne a podruhé už nic (ADR-44)', async () => {
    const noted = await newLead()
    await req('POST', '/v1/activities', 'sales', { kind: 'note', occurred_at: '2026-12-01T10:00:00Z', lead_id: noted.id })
    const called = await newLead()
    await req('POST', '/v1/activities', 'sales', { kind: 'call', occurred_at: '2026-12-01T10:00:00Z', lead_id: called.id })
    await t.deliver()
    expect((await req('GET', `/v1/leads/${noted.id}`, 'sales')).json().status).toBe('new')
    const after = (await req('GET', `/v1/leads/${called.id}`, 'sales')).json()
    expect(after).toMatchObject({ status: 'contacted', version: 2 })
    await req('POST', '/v1/activities', 'sales', { kind: 'meeting', occurred_at: '2026-12-02T10:00:00Z', lead_id: called.id })
    await t.deliver()
    expect((await req('GET', `/v1/leads/${called.id}`, 'sales')).json().version).toBe(2)
    const ev = await t.db.selectFrom('platform.outbox').select(['actor', 'causation_id']).where('aggregate_id', '=', called.id).where('type', '=', 'lead.status_changed').executeTakeFirstOrThrow()
    expect(ev.actor).toEqual({ type: 'system', id: null })
    expect(ev.causation_id).not.toBeNull()
  })

  it('zamčený záznam a cizí záznam nelze navázat, průběh cizího záznamu je prázdný', async () => {
    const locked = await newLead()
    await t.db.updateTable('leads.leads').set({ erasure_pending: true }).where('id', '=', locked.id).execute()
    expect((await req('POST', '/v1/activities', 'sales', { kind: 'call', occurred_at: '2026-12-01T10:00:00Z', lead_id: locked.id })).statusCode).toBe(409)
    const foreign = await newLead('other', OTHER)
    expect((await req('POST', '/v1/activities', 'sales', { kind: 'call', occurred_at: '2026-12-01T10:00:00Z', lead_id: foreign.id })).statusCode).toBe(422)
    await req('POST', '/v1/activities', 'other', { kind: 'call', occurred_at: '2026-12-01T10:00:00Z', lead_id: foreign.id })
    expect((await req('GET', `/v1/activities?lead_id=${foreign.id}`, 'sales')).json().items).toEqual([])
    expect((await req('GET', `/v1/activities?lead_id=${foreign.id}`, 'other')).json().items).toHaveLength(1)
  })

  it('plné tělo e-mailu bez crm:mail:body 403, bez konektoru 503 a každý pokus v auditu (ADR-27)', async () => {
    const lead = await newLead()
    const written = await t.db.transaction().execute((tx) =>
      recordSourceActivity(tx, { kind: 'email', occurredAt: new Date(), subject: 'x', leadId: lead.id, actorId: SALES, sourceSystem: 'mail_m365', externalId: 'm1' }, { events: t.events, actor: { type: 'integration', id: null }, correlationId: 'test' }),
    )
    if (written.result !== 'created') throw new Error('aktivita nevznikla')
    const id = written.id
    expect((await req('GET', `/v1/activities/${id}/body`, 'admin')).statusCode).toBe(403)
    await t.db.insertInto('platform.role_permissions').values({ role: 'sales', permissions: ['crm:activities:read', 'crm:mail:body', 'crm:leads:read', 'crm:leads:write'], version: 2, changed_by: null, changed_at: new Date() }).execute()
    try {
      const res = await req('GET', `/v1/activities/${id}/body`, 'sales')
      expect(res.statusCode).toBe(503)
      const audit = await t.db.selectFrom('platform.audit_events').select(['outcome', 'actor_id']).where('action', '=', 'mail.body_read').where('entity_id', '=', id).execute()
      // Odmítnutí admina bez crm:mail:body zapsala platforma (ADR-149), pokus sales skončil na konektoru.
      expect(audit.map((r) => r.outcome).sort()).toEqual(['denied', 'failed'])
      expect(audit.find((r) => r.outcome === 'failed')?.actor_id).toBe(SALES)
    } finally {
      await t.db.deleteFrom('platform.role_permissions').where('role', '=', 'sales').execute()
    }
  })
})
