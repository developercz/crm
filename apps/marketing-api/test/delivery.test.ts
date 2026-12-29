import { randomUUID } from 'node:crypto'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { signedHeaders } from '@crm/standard-webhooks'
import { listUnsubscribeHeaders, TransportUnavailable } from '../src/modules/delivery/transport.js'
import { ALLOWED_ORIGIN, createTestEnv, seedForm, solvePow, TENANT, type TestEnv } from './helpers.js'

// Port poskytovatele, potlačovací seznam, události poskytovatele a blokace odesílání (ADR-226, ADR-243).
describe('doručení', () => {
  let env: TestEnv
  let pub: FastifyInstance
  let api: FastifyInstance
  let inbound: FastifyInstance
  let form: Awaited<ReturnType<typeof seedForm>>
  const envs: TestEnv[] = []

  beforeEach(async () => {
    env = await createTestEnv()
    envs.push(env)
    pub = await env.app('public')
    api = await env.app('api')
    inbound = await env.app('inbound')
    form = await seedForm(env)
    await env.tx((tx) => tx.insertInto('settings.policies').values([{ tenant_id: TENANT, key: 'form_min_fill_seconds', value: '0', changed_by: null }, { tenant_id: TENANT, key: 'form_pow_difficulty', value: '8', changed_by: null }]).execute())
  })
  afterAll(async () => {
    for (const e of envs) await e.dispose()
  })

  const submit = async (email: string) => {
    const c = (await pub.inject({ method: 'GET', url: `/v1/public/forms/${form.formKey}/challenge`, headers: { origin: ALLOWED_ORIGIN } })).json()
    await pub.inject({ method: 'POST', url: `/v1/public/forms/${form.formKey}/submissions`, headers: { origin: ALLOWED_ORIGIN, 'content-type': 'application/json' }, payload: { email, purposes: ['newsletter'], token: c.token, pow: solvePow(c.token, c.pow_difficulty) } })
  }
  const auth = async (roles = ['admin']) => ({ authorization: `Bearer ${await env.token({ roles })}` })
  const providerEvent = (events: unknown[], secret = env.providerSecret) => {
    const payload = JSON.stringify({ events })
    return inbound.inject({ method: 'POST', url: `/v1/inbound/provider/${TENANT}/events`, headers: { 'content-type': 'application/json', ...signedHeaders([secret], `evt_${randomUUID()}`, Math.floor(Date.now() / 1000), payload) }, payload })
  }
  const messages = () => env.tx((tx) => tx.selectFrom('delivery.messages').select(['status', 'skip_reason', 'provider_message_id']).execute())

  it('potvrzovací zpráva odejde přes port poskytovatele jednou i při opakovaném zpracování', async () => {
    await submit('jedna@example.com')
    await env.drain()
    await env.drain()
    expect(env.transport.sent).toHaveLength(1)
    expect((await messages())[0]).toMatchObject({ status: 'sent' })
  })

  it('výpadek poskytovatele zprávu zopakuje s odstupem a po vyčerpání pokusů skončí v dead letter', async () => {
    await env.tx((tx) => tx.insertInto('settings.policies').values({ tenant_id: TENANT, key: 'outbox_max_attempts', value: '2', changed_by: null }).execute())
    await submit('vypadek@example.com')
    env.transport.failNext = new TransportUnavailable('provider_down')
    await env.drain()
    const first = await env.tx((tx) => tx.selectFrom('platform.outbox').select(['status', 'attempts', 'last_error_code', 'available_at']).executeTakeFirstOrThrow())
    expect(first).toMatchObject({ status: 'pending', attempts: 1, last_error_code: 'provider_down' })
    expect(first.available_at.getTime()).toBeGreaterThan(Date.now())
    await env.tx((tx) => tx.updateTable('platform.outbox').set({ available_at: new Date(Date.now() - 1000) }).execute())
    env.transport.failNext = new TransportUnavailable('provider_down')
    await env.drain()
    expect(await env.tx((tx) => tx.selectFrom('platform.outbox').select(['status']).executeTakeFirstOrThrow())).toEqual({ status: 'dead' })
    expect(await env.metrics.render()).toMatch(/marketing_queue_processed_total\{outcome="dead",queue="outbox",type="delivery.send_doi"\} 1/)
  })

  it('blokované odesílání po obnově zprávu odloží a zamčený nebo potlačený odběratel ji nedostane', async () => {
    await env.tx((tx) => env.registry.ports.delivery.blockSending(tx, new Date()))
    await submit('blok@example.com')
    await env.drain()
    expect(env.transport.sent).toHaveLength(0)
    expect((await env.tx((tx) => tx.selectFrom('platform.outbox').select('last_error_code').executeTakeFirstOrThrow())).last_error_code).toBe('sending_blocked')
    await env.tx((tx) => env.registry.ports.delivery.openSending(tx))
    await api.inject({ method: 'POST', url: '/v1/suppressions', headers: await auth(), payload: { email: 'blok@example.com' } })
    await env.tx((tx) => tx.updateTable('platform.outbox').set({ available_at: new Date(Date.now() - 1000) }).execute())
    await env.drain()
    expect(env.transport.sent).toHaveLength(0)
    expect((await messages())[0]).toMatchObject({ status: 'skipped', skip_reason: 'suppressed' })
  })

  it('stížnost potlačí adresu a odvolá souhlas, trvalý odraz potlačí, podpis se ověřuje', async () => {
    await submit('stiznost@example.com')
    await submit('odraz@example.com')
    await env.drain()
    const [a, b] = env.transport.sent
    expect((await providerEvent([{ id: 'e1', type: 'complaint', message_id: a!.providerMessageId, occurred_at: new Date().toISOString() }], 'whsec_' + Buffer.alloc(32, 9).toString('base64'))).statusCode).toBe(401)
    expect((await providerEvent([{ id: 'e1', type: 'complaint', message_id: a!.providerMessageId, occurred_at: new Date().toISOString() }])).statusCode).toBe(202)
    expect((await providerEvent([{ id: 'e2', type: 'hard_bounce', message_id: b!.providerMessageId, occurred_at: new Date().toISOString() }])).statusCode).toBe(202)
    expect((await providerEvent([{ bad: true }])).statusCode).toBe(422)
    await env.drain()
    const list = (await api.inject({ method: 'GET', url: '/v1/suppressions', headers: await auth() })).json()
    expect(list.items.map((s: { reason: string; email: string }) => [s.reason, s.email]).sort()).toEqual([
      ['complaint', 'stiznost@example.com'],
      ['hard_bounce', 'odraz@example.com'],
    ])
    const evidence = await env.tx((tx) => tx.selectFrom('consent.evidence').select(['action', 'channel']).where('channel', '=', 'complaint').execute())
    expect(evidence).toEqual([{ action: 'withdraw', channel: 'complaint' }])
  })

  it('dočasné odrazy potlačí adresu až po politice soft_bounce_suppress_after', async () => {
    await env.tx((tx) => tx.insertInto('settings.policies').values({ tenant_id: TENANT, key: 'soft_bounce_suppress_after', value: '2', changed_by: null }).execute())
    await submit('mekky@example.com')
    await env.drain()
    const m = env.transport.sent[0]!
    await providerEvent([{ id: 's1', type: 'soft_bounce', message_id: m.providerMessageId, occurred_at: new Date().toISOString() }])
    await env.drain()
    expect((await api.inject({ method: 'GET', url: '/v1/suppressions', headers: await auth() })).json().items).toEqual([])
    await providerEvent([{ id: 's2', type: 'soft_bounce', message_id: m.providerMessageId, occurred_at: new Date().toISOString() }])
    await env.drain()
    expect((await api.inject({ method: 'GET', url: '/v1/suppressions', headers: await auth() })).json().items[0].reason).toBe('soft_bounce')
  })

  it('ruční potlačení přidá a odebere jen oprávněný, odraz ani stížnost odebrat nejde', async () => {
    const add = await api.inject({ method: 'POST', url: '/v1/suppressions', headers: await auth(['marketer']), payload: { email: 'Rucne@Example.com' } })
    expect(add.statusCode).toBe(201)
    expect(add.json()).toMatchObject({ reason: 'manual', email: null, subscriber_id: null })
    expect((await api.inject({ method: 'POST', url: '/v1/suppressions', headers: await auth(['marketer']), payload: { email: 'rucne@example.com' } })).statusCode).toBe(200)
    expect((await api.inject({ method: 'DELETE', url: `/v1/suppressions/${add.json().id}`, headers: await auth(['marketer']) })).statusCode).toBe(403)
    expect((await api.inject({ method: 'DELETE', url: `/v1/suppressions/${add.json().id}`, headers: await auth() })).statusCode).toBe(204)
    const hash = env.keys.emailHash(TENANT, 'jina@example.com')
    const s = await env.tx((tx) => env.registry.ports.delivery.suppress(tx, hash, 'complaint', null))
    expect((await api.inject({ method: 'DELETE', url: `/v1/suppressions/${s.id}`, headers: await auth() })).statusCode).toBe(409)
    // Adresa se ukládá jen jako otisk.
    expect(JSON.stringify((await env.admin.query('SELECT * FROM delivery.suppressions')).rows)).not.toMatch(/rucne|jina/)
  })

  it('hlavičky RFC 8058 mají jednu HTTPS URI a List-Unsubscribe=One-Click', () => {
    expect(listUnsubscribeHeaders('https://forms.test/v1/public/unsubscribe?token=x', 'unsub@info.example.cz')).toEqual({ 'List-Unsubscribe': '<https://forms.test/v1/public/unsubscribe?token=x>, <mailto:unsub@info.example.cz>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' })
    expect(() => listUnsubscribeHeaders('http://forms.test/x')).toThrow(/HTTPS/)
  })
})
