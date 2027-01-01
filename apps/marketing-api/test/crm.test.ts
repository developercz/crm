import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { recordFromApi, httpCrmClient } from '../src/modules/crm_connector/client.js'
import { RetryableError } from '../src/platform/problem.js'
import { createTestEnv, seedForm, TENANT, type TestEnv } from './helpers.js'

const C1 = 'c1000000-0000-4000-8000-000000000001'
const C2 = 'c1000000-0000-4000-8000-000000000002'
const L1 = 'd1000000-0000-4000-8000-000000000001'
const REQ = 'e1000000-0000-4000-8000-000000000001'

// Synchronizace kontaktů z CRM přes port klienta, webhooky se Standard Webhooks, výmaz a potvrzení (ADR-224, ADR-225).
describe('konektor CRM', () => {
  let env: TestEnv
  let inbound: FastifyInstance
  const envs: TestEnv[] = []

  beforeEach(async () => {
    env = await createTestEnv()
    envs.push(env)
    inbound = await env.app('inbound')
  })
  afterAll(async () => {
    for (const e of envs) await e.dispose()
  })

  const deliver = (body: unknown, opts: Parameters<TestEnv['crmWebhook']>[1] = {}) => {
    const w = env.crmWebhook(body, opts)
    return inbound.inject({ method: 'POST', url: `/v1/inbound/crm/${TENANT}/webhooks`, headers: w.headers, payload: w.payload })
  }
  const event = (type: string, data: Record<string, unknown>) => ({ id: `d_${Math.random()}`, type, version: 1, timestamp: new Date().toISOString(), data: { event_id: 'x', ...data } })
  const subs = () => env.tx((tx) => tx.selectFrom('audience.subscribers').select(['email', 'crm_contact_id', 'crm_lead_id', 'source', 'status']).orderBy('created_at').execute())

  it('webhook s platným podpisem se uloží do inboxu, duplicitní webhook-id se zahodí, jiný podpis a staré razítko 401', async () => {
    const body = event('contact.updated', { record_type: 'contact', record_id: C1, record_version: 1 })
    const first = await deliver(body, { id: 'msg_1' })
    expect(first.statusCode).toBe(202)
    expect(first.json()).toEqual({ accepted: true, duplicate: false })
    expect((await deliver(body, { id: 'msg_1' })).json()).toEqual({ accepted: true, duplicate: true })
    expect((await deliver(body, { secret: `whsec_${Buffer.alloc(32, 7).toString('base64')}` })).statusCode).toBe(401)
    expect((await deliver(body, { timestamp: Math.floor(Date.now() / 1000) - 600 })).statusCode).toBe(401)
    expect((await inbound.inject({ method: 'POST', url: `/v1/inbound/crm/7e000000-0000-4000-8000-000000000099/webhooks`, headers: env.crmWebhook(body).headers, payload: JSON.stringify(body) })).statusCode).toBe(404)
    expect((await deliver({ ...body, version: 'x' })).statusCode).toBe(422)
    expect(await env.tx((tx) => tx.selectFrom('platform.inbox').select(['type', 'sender_event_id']).execute())).toEqual([{ type: 'contact.updated', sender_event_id: 'msg_1' }])
  })

  it('kontakt se dočte přes API, založí odběratele bez souhlasu a starší verze se zahodí', async () => {
    env.crm.put({ type: 'contact', id: C1, version: 2, email: 'Kontakt@Example.com', firstName: 'Karel' })
    await deliver(event('contact.created', { record_type: 'contact', record_id: C1, record_version: 2 }))
    await env.drain()
    expect(await subs()).toEqual([{ email: 'kontakt@example.com', crm_contact_id: C1, crm_lead_id: null, source: 'crm', status: 'active' }])
    expect(await env.tx((tx) => tx.selectFrom('consent.states').selectAll().execute())).toEqual([])
    env.crm.put({ type: 'contact', id: C1, version: 1, email: 'stara@example.com' })
    await deliver(event('contact.updated', { record_type: 'contact', record_id: C1, record_version: 1 }))
    await env.drain()
    expect((await env.tx((tx) => tx.selectFrom('crm_connector.records').select(['email', 'record_version']).executeTakeFirstOrThrow()))).toEqual({ email: 'kontakt@example.com', record_version: 2 })
  })

  it('změna adresy kontaktu je nový odběratel, sloučení přesune odkaz na přeživší záznam', async () => {
    env.crm.put({ type: 'contact', id: C1, version: 1, email: 'prvni@example.com' })
    await deliver(event('contact.created', { record_type: 'contact', record_id: C1, record_version: 1 }))
    await env.drain()
    env.crm.put({ type: 'contact', id: C1, version: 2, email: 'druha@example.com' })
    await deliver(event('contact.updated', { record_type: 'contact', record_id: C1, record_version: 2 }))
    await env.drain()
    expect((await subs()).map((s) => [s.email, s.crm_contact_id])).toEqual([
      ['prvni@example.com', null],
      ['druha@example.com', C1],
    ])
    env.crm.put({ type: 'contact', id: C2, version: 1, email: 'druha@example.com' })
    env.crm.put({ type: 'contact', id: C1, version: 3, email: 'druha@example.com', mergedIntoId: C2, status: 'archived' })
    await deliver(event('contact.merged', { record_type: 'contact', record_id: C1, record_version: 3 }))
    await env.drain()
    expect((await subs()).find((s) => s.email === 'druha@example.com')!.crm_contact_id).toBe(C2)
  })

  it('výpadek CRM položku inboxu zopakuje a odběratel se po obnově založí', async () => {
    env.crm.put({ type: 'lead', id: L1, version: 1, email: 'lead@example.com' })
    env.crm.down = true
    await deliver(event('lead.created', { record_type: 'lead', record_id: L1, record_version: 1 }))
    await env.drain()
    expect(await env.tx((tx) => tx.selectFrom('platform.inbox').select(['status', 'last_error_code']).executeTakeFirstOrThrow())).toEqual({ status: 'pending', last_error_code: 'crm_unavailable' })
    env.crm.down = false
    await env.tx((tx) => tx.updateTable('platform.inbox').set({ available_at: new Date(Date.now() - 1000) }).execute())
    await env.drain()
    expect((await subs())[0]).toMatchObject({ email: 'lead@example.com', crm_lead_id: L1 })
  })

  it('rekonciliace čte změny od posledního běhu po stránkách a výpadek zaznamená jen kód', async () => {
    for (let i = 1; i <= 3; i++) env.crm.put({ type: 'contact', id: `c1000000-0000-4000-8000-00000000001${i}`, version: 1, email: `r${i}@example.com` }, new Date(Date.now() - (10 - i) * 1000))
    await env.scheduler().runDue()
    expect((await subs()).map((s) => s.email).sort()).toEqual(['r1@example.com', 'r2@example.com', 'r3@example.com'])
    const contactCalls = env.crm.listCalls.filter((c) => c.type === 'contact')
    expect(contactCalls.map((c) => [c.updatedSince, c.cursor])).toEqual([
      [null, null],
      [null, '2'],
    ])
    const state = await env.tx((tx) => tx.selectFrom('crm_connector.sync_state').select(['crm_type', 'updated_since', 'last_error_code']).orderBy('crm_type').execute())
    expect(state.map((s) => s.crm_type)).toEqual(['contact', 'erasure_notice', 'lead'])
    expect(state.map((s) => s.last_error_code)).toEqual([null, null, null])
    const since = state[0]!.updated_since!
    // Další běh naváže od času posledního úspěšného běhu s překryvem.
    env.crm.down = true
    await env.tx((tx) => tx.updateTable('platform.job_runs').set({ next_run_at: new Date(Date.now() - 1000) }).execute())
    await env.scheduler().runDue()
    const failed = await env.tx((tx) => tx.selectFrom('crm_connector.sync_state').select(['updated_since', 'last_error_code']).where('crm_type', '=', 'contact').executeTakeFirstOrThrow())
    expect(failed).toEqual({ updated_since: since, last_error_code: 'crm_unavailable' })
    const run = await env.tx((tx) => tx.selectFrom('platform.job_runs').select(['last_error_code', 'next_run_at']).where('job', '=', 'crm_connector.reconcile').executeTakeFirstOrThrow())
    expect(run.last_error_code).toBe('crm_unavailable')
    expect(run.next_run_at.getTime() - Date.now()).toBeLessThanOrEqual(300_000)
    env.crm.down = false
    await env.tx((tx) => tx.updateTable('platform.job_runs').set({ next_run_at: new Date(Date.now() - 1000) }).execute())
    await env.scheduler().runDue()
    expect(env.crm.listCalls.filter((c) => c.type === 'contact').at(-1)!.updatedSince).toEqual(since)
  })

  it('zámek výmazu zastaví potvrzovací zprávu, uvolnění zámek zruší', async () => {
    const form = await seedForm(env)
    env.crm.put({ type: 'contact', id: C1, version: 1, email: 'zamek@example.com' })
    await deliver(event('contact.created', { record_type: 'contact', record_id: C1, record_version: 1 }))
    await env.drain()
    env.crm.notice(REQ, 'locked', [{ record_type: 'contact', record_id: C1 }])
    await deliver(event('privacy.erasure_lock_acquired', { record_type: 'erasure_notice', record_id: REQ, record_version: 1 }))
    await env.drain()
    const api = await env.app('api')
    const auth = { authorization: `Bearer ${await env.token()}` }
    const listed = (await api.inject({ method: 'GET', url: '/v1/subscribers', headers: auth })).json().items
    expect(listed[0]).toMatchObject({ email: 'zamek@example.com', locked: true })
    // Zamčený odběratel přes formulář nic nedostane, odpověď je stejná.
    await env.tx((tx) => tx.insertInto('settings.policies').values([{ tenant_id: TENANT, key: 'form_min_fill_seconds', value: '0', changed_by: null }]).execute())
    const pub = await env.app('public')
    const r = await pub.inject({ method: 'POST', url: `/v1/public/forms/${form.formKey}/submissions`, headers: { origin: 'https://www.example.com', 'content-type': 'application/x-www-form-urlencoded' }, payload: 'email=zamek%40example.com&purposes=newsletter' })
    expect(r.statusCode).toBe(200)
    await env.drain()
    expect(env.transport.sent).toEqual([])
    env.crm.notice(REQ, 'released', [{ record_type: 'contact', record_id: C1 }], { releaseCause: 'withdrawn' })
    await deliver(event('privacy.erasure_lock_released', { record_type: 'erasure_notice', record_id: REQ, record_version: 2 }))
    await env.drain()
    expect((await api.inject({ method: 'GET', url: '/v1/subscribers', headers: auth })).json().items[0].locked).toBe(false)
  })

  it('dokončený výmaz vymaže odběratele, ponechá otisk v potlačovacím seznamu, zapíše deník a potvrdí CRM s počty', async () => {
    await seedForm(env)
    env.crm.put({ type: 'contact', id: C1, version: 1, email: 'vymaz@example.com' })
    await deliver(event('contact.created', { record_type: 'contact', record_id: C1, record_version: 1 }))
    await env.drain()
    const sub = (await env.tx((tx) => tx.selectFrom('audience.subscribers').select('id').executeTakeFirstOrThrow())).id
    const purpose = (await env.tx((tx) => tx.selectFrom('consent.purposes').select('id').where('key', '=', 'newsletter').executeTakeFirstOrThrow())).id
    await env.tx((tx) => tx.insertInto('consent.states').values({ tenant_id: TENANT, subscriber_id: sub, purpose_id: purpose, state: 'granted', purpose_version: 1, changed_at: new Date() }).execute())
    // Oznámení je už dokončené, když worker první událost zpracuje. Rozhoduje stav oznámení, ne pořadí událostí.
    env.crm.notice(REQ, 'completed', [{ record_type: 'contact', record_id: C1 }])
    await deliver(event('privacy.erasure_lock_acquired', { record_type: 'erasure_notice', record_id: REQ, record_version: 1 }))
    // CRM po anonymizaci vrací záznam bez adresy, Marketing použije adresu z kopie.
    env.crm.put({ type: 'contact', id: C1, version: 2, email: null, anonymized: true })
    await deliver(event('privacy.erasure_completed', { record_type: 'erasure_notice', record_id: REQ, record_version: 3 }))
    env.crm.failConfirm = true
    await env.drain()
    expect(await subs()).toEqual([{ email: null, crm_contact_id: null, crm_lead_id: null, source: 'crm', status: 'erased' }])
    expect(await env.tx((tx) => tx.selectFrom('crm_connector.records').selectAll().execute())).toEqual([])
    const suppressed = await env.tx((tx) => env.registry.ports.delivery.isSuppressed(tx, env.keys.emailHash(TENANT, 'vymaz@example.com')))
    expect(suppressed).toBe(true)
    const journal = env.journals.erasure.entries<Record<string, unknown>>()
    expect(journal).toHaveLength(1)
    expect(journal[0]).toMatchObject({ request_id: REQ, subscriber_ids: [sub], counts: { subscribers: 1, consent_states: 1, doi_requests: 0, crm_records: 1 } })
    expect(JSON.stringify(journal)).not.toContain('vymaz@example.com')
    // Potvrzení čeká v outboxu, dokud CRM neběží.
    expect(env.crm.confirmations).toEqual([])
    env.crm.failConfirm = false
    await env.tx((tx) => tx.updateTable('platform.outbox').set({ available_at: new Date(Date.now() - 1000) }).execute())
    await env.drain()
    expect(env.crm.confirmations).toEqual([{ requestId: REQ, counts: { subscribers: 1, consent_states: 1, doi_requests: 0, crm_records: 1 } }])
    expect((await env.tx((tx) => tx.selectFrom('crm_connector.erasure_requests').select('state').executeTakeFirstOrThrow())).state).toBe('confirmed')
    // Opakované doručení dokončení nic nezdvojí.
    await deliver(event('privacy.erasure_completed', { record_type: 'erasure_notice', record_id: REQ, record_version: 3 }))
    await env.drain()
    expect(env.journals.erasure.entries()).toHaveLength(1)
    expect(env.crm.confirmations).toHaveLength(1)
  })

  it('HTTP klient CRM: client credentials, Retry-After, 404 jako mimo rozsah a klíč idempotence potvrzení', async () => {
    const calls: { url: string; init: RequestInit }[] = []
    const responses: Response[] = [
      new Response(JSON.stringify({ access_token: 't1', expires_in: 300 }), { status: 200 }),
      new Response(JSON.stringify({ id: C1, version: 3, email: 'a@example.com', anonymized_at: null }), { status: 200 }),
      new Response('', { status: 404 }),
      new Response('', { status: 429, headers: { 'retry-after': '7' } }),
      new Response('', { status: 409 }),
      new Response(JSON.stringify({ id: REQ, status: 'completed', release_cause: null, records: [{ record_type: 'lead', record_id: L1 }], confirmation: { status: 'confirmed' }, updated_at: '2026-12-29T10:00:00Z' }), { status: 200 }),
    ]
    const client = httpCrmClient({ tenantId: TENANT, baseUrl: 'https://crm.test', tokenUrl: 'https://auth.test/realms/crm/protocol/openid-connect/token', clientId: 'marketing', clientSecret: 's', webhookSecrets: [], timeoutMs: 1000 }, (async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), init })
      return responses.shift()!
    }) as unknown as typeof fetch)
    expect(await client.get('contact', C1)).toMatchObject({ id: C1, version: 3, email: 'a@example.com', anonymized: false })
    expect(await client.get('contact', C2)).toBeNull()
    await expect(client.listChanged('lead', { updatedSince: new Date('2026-12-01T00:00:00Z'), cursor: null, limit: 50 })).rejects.toEqual(new RetryableError('crm_429', 7, true))
    await client.confirmErasure(REQ, { subscribers: 1, consent_states: 0, doi_requests: 0, crm_records: 1 })
    expect(calls[0]!.init.body!.toString()).toContain('grant_type=client_credentials')
    expect(calls[3]!.url).toBe('https://crm.test/v1/leads?limit=50&sort=updated_at&updated_since=2026-12-01T00%3A00%3A00.000Z')
    // Opakované potvrzení vrátí 409 a oznámení už potvrzené je, potvrzení je tedy hotové.
    expect(calls[4]!.url).toBe(`https://crm.test/v1/erasure-notices/${REQ}/confirmation`)
    expect((calls[4]!.init.headers as Record<string, string>)['Idempotency-Key']).toBe(REQ)
    expect(JSON.parse(String(calls[4]!.init.body))).toEqual({ counts: { subscribers: 1, consent_states: 0, doi_requests: 0, crm_records: 1 } })
    expect(calls[5]!.url).toBe(`https://crm.test/v1/erasure-notices/${REQ}`)
    expect(recordFromApi('lead', { id: L1, version: 1, anonymized_at: '2026-12-01T00:00:00Z', preferred_locale: 'en-GB' })).toMatchObject({ anonymized: true, preferredLocale: 'en-GB' })
  })
})
