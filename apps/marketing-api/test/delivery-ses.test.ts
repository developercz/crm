import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { createGateway, outboundHttp, ValkeyQuotaStore } from '../src/platform/outbound.js'
import { outboundLimits, SendRates } from '../src/modules/delivery/rates.js'
import { parseSesConfig, SesTransport } from '../src/modules/delivery/ses.js'
import { createTestEnv, seedForm, TENANT, type TestEnv } from './helpers.js'
import { fakeAws, SES_HOST, sesEvent, SNS_HOST, TOPIC } from './fake-aws.js'

// Celá cesta doručení přes adaptér SES: dispečer, brána odchozích volání s kvótou ve Valkey, náhradní SES, události přes
// SNS na hostu inbound, inbox a zpracování (ADR-272 až ADR-278). Skutečná AWS se nevolá.
describe('doručení přes Amazon SES', () => {
  let aws: Awaited<ReturnType<typeof fakeAws>>
  let store: ValkeyQuotaStore
  let env: TestEnv
  let inbound: FastifyInstance
  const envs: TestEnv[] = []

  beforeAll(async () => {
    aws = await fakeAws()
    const url = process.env.TEST_REDIS_URL
    if (!url) throw new Error('Testy brány odesílání potřebují TEST_REDIS_URL na Valkey')
    store = new ValkeyQuotaStore({ url })
    expect(await store.ready()).toBe(true)
  })
  afterAll(async () => {
    for (const e of envs) await e.dispose()
    await aws.close()
    await store.close()
  })
  beforeEach(async () => {
    aws.clear()
    aws.state.account.MaxSendRate = 100
    const rates = new SendRates()
    const gateway = createGateway({ store, limits: outboundLimits(rates), reserves: { partnerReservePercent: async () => 0, realtimeReservePercent: async (_s, scope) => rates.reserveOf(scope) }, maxReplicas: 1, keyPrefix: `mk:q:test:${randomUUID()}:` })
    const http = outboundHttp({ gateway, allowlist: { ses: [SES_HOST], ses_admin: [SES_HOST], sns: [SNS_HOST] }, resolve: aws.resolve, dial: aws.dial })
    const ses = new SesTransport(parseSesConfig({ SES_ACCESS_KEY_ID: 'AKIDTEST', SES_SECRET_ACCESS_KEY: 'tajne', SES_TIMEOUT_MS: '2000', SES_TENANTS: JSON.stringify({ [TENANT]: { ses_tenant: 'mk-default', configuration_sets: { transactional: 'mk-t', bulk: 'mk-b' }, topic_arns: [TOPIC] } }) }), http)
    env = await createTestEnv({ transport: ses, rates })
    envs.push(env)
    inbound = await env.app('inbound')
    await seedForm(env)
    env.registry.ports.delivery.registerComposer('test.campaign', { compose: async () => ({ subject: 'Novinky', text: 'Text', html: '<p>Text</p>' }) })
  })

  const subscriber = (email: string) =>
    env.tx(async (tx) => {
      const sub = await tx.insertInto('audience.subscribers').values({ tenant_id: TENANT, email, email_hash: env.keys.emailHash(TENANT, email), first_name: null, last_name: null, locale: 'cs-CZ', source: 'api', crm_contact_id: null, crm_lead_id: null, confirmed_at: new Date(), erased_at: null }).returning('id').executeTakeFirstOrThrow()
      const p = await tx.selectFrom('consent.purposes').select('id').where('key', '=', 'newsletter').executeTakeFirstOrThrow()
      await tx.insertInto('consent.states').values({ tenant_id: TENANT, subscriber_id: sub.id, purpose_id: p.id, state: 'granted', purpose_version: 1, changed_at: new Date() }).execute()
      await env.registry.ports.delivery.submit(tx, { dedupeKey: `c:${sub.id}`, stream: 'bulk', kind: 'test.campaign', subscriberId: sub.id, purposeKey: 'newsletter' })
      return sub.id
    })
  const sns = (body: unknown) => inbound.inject({ method: 'POST', url: `/v1/inbound/provider/${TENANT}/events`, headers: { 'content-type': 'text/plain; charset=UTF-8', 'x-amz-sns-message-type': 'Notification' }, payload: JSON.stringify(body) })
  const outgoing = () => env.tx((tx) => tx.selectFrom('delivery.outgoing').select(['id', 'status', 'attempts', 'provider_message_id', 'last_error_code']).orderBy('created_at').execute())

  it('kampaň odejde přes SES s konfigurační sadou bulk a odraz z SNS adresu potlačí, opakované doručení nic nezdvojí', async () => {
    await subscriber('odraz@example.com')
    await env.drain()
    const [send] = aws.sends()
    expect(send!.json).toMatchObject({ ConfigurationSetName: 'mk-b', TenantName: 'mk-default', Destination: { ToAddresses: ['odraz@example.com'] } })
    const [m] = await outgoing()
    expect(m).toMatchObject({ status: 'sent' })
    expect(send!.json.EmailTags[0]).toEqual({ Name: 'mk_message', Value: m!.id })
    const ev = sesEvent('Bounce', { providerMessageId: m!.provider_message_id!, messageId: m!.id, tenantId: TENANT })
    const first = await sns(aws.notification(ev))
    expect(first.statusCode).toBe(202)
    expect(first.json()).toEqual({ accepted: true, duplicate: false })
    // SNS doručí stejnou událost SES znovu jako jinou zprávu SNS, id události SES ji odhalí.
    expect((await sns(aws.notification(ev))).json()).toEqual({ accepted: true, duplicate: true })
    await env.drain()
    const s = await env.tx((tx) => tx.selectFrom('delivery.suppressions').select('reason').execute())
    expect(s).toEqual([{ reason: 'hard_bounce' }])
    expect(JSON.stringify((await env.admin.query('SELECT payload FROM platform.inbox')).rows)).not.toMatch(/example\.com/)
  })

  it('podvržená zpráva SNS se odmítne s důvodem v metrice a nic neuloží', async () => {
    const forged = aws.notification(sesEvent('Complaint', { providerMessageId: 'x', tenantId: TENANT }), { TopicArn: 'arn:aws:sns:eu-central-1:999999999999:cizi' })
    expect((await sns(forged)).statusCode).toBe(401)
    expect((await sns({ ...aws.notification(sesEvent('Complaint', { providerMessageId: 'x', tenantId: TENANT })), Message: '{"eventType":"Complaint"}' })).statusCode).toBe(401)
    expect((await env.admin.query('SELECT count(*)::int AS n FROM platform.inbox')).rows[0].n).toBe(0)
    expect(await env.metrics.render()).toMatch(/marketing_inbound_requests_total\{outcome="rejected",reason="unknown_topic",source="provider"\} 1/)
  })

  it('výpadek odpovědi SES nechá zprávu nejistou a událost Send z SNS ji potvrdí bez druhého odeslání', async () => {
    await subscriber('nejista@example.com')
    aws.reply({ status: 500, body: '{}' })
    await env.drain()
    const [m] = await outgoing()
    expect(m).toMatchObject({ status: 'uncertain', last_error_code: 'ses_http_500' })
    expect((await sns(aws.notification(sesEvent('Send', { providerMessageId: 'ses-prijato', messageId: m!.id, tenantId: TENANT })))).statusCode).toBe(202)
    await env.drain()
    expect((await outgoing())[0]).toMatchObject({ status: 'sent', provider_message_id: 'ses-prijato' })
    expect(aws.sends()).toHaveLength(1)
  })

  it('rychlost účtu SES omezí hromadné zprávy, odložené zprávy čekají bez započítání pokusu', async () => {
    aws.state.account.MaxSendRate = 1
    for (let i = 0; i < 3; i++) await subscriber(`rychlost${i}@example.com`)
    expect(await env.registry.dispatchOnce(300)).toBeGreaterThanOrEqual(1)
    expect(aws.sends()).toHaveLength(1)
    const rows = await outgoing()
    expect(rows.filter((r) => r.status === 'queued').every((r) => r.attempts === 0 && r.last_error_code?.startsWith('deferred'))).toBe(true)
  })

  it('potvrzení odběru SNS z inboxu jen přes bránu na adresu SNS tenanta', async () => {
    const url = `https://${SNS_HOST}/?Action=ConfirmSubscription&TopicArn=${encodeURIComponent(TOPIC)}&Token=t1`
    const m = aws.sign({ Type: 'SubscriptionConfirmation', MessageId: randomUUID(), TopicArn: TOPIC, Message: 'potvrďte odběr', Timestamp: new Date().toISOString(), Token: 't1', SubscribeURL: url })
    expect((await sns(m)).statusCode).toBe(202)
    await env.drain()
    expect(aws.received.filter((r) => r.path.startsWith('/?Action=ConfirmSubscription'))).toHaveLength(1)
    expect(await env.metrics.render()).toMatch(/marketing_provider_events_total\{type="subscription_confirmation"\} 1/)
  })
})
