import { createHash, createHmac, createPublicKey, createVerify, generateKeyPairSync, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { SignatureV4 } from '@smithy/signature-v4'
import { createGateway, outboundHttp, ValkeyQuotaStore } from '../src/platform/outbound.js'
import { outboundLimits, SendRates } from '../src/modules/delivery/rates.js'
import { parseSesConfig, SesTransport } from '../src/modules/delivery/ses.js'
import { TransportUnavailable, type OutgoingEmail } from '../src/modules/delivery/transport.js'
import { CERT_URL, fakeAws, REGION, SES_HOST, sesEvent, SNS_HOST, TOPIC } from './fake-aws.js'

// Adaptér Amazon SES a ověření SNS proti náhradnímu AWS za skutečnou bránou odchozích volání s ochranou proti SSRF
// (ADR-272 až ADR-275). Kvóty brány drží Valkey z TEST_REDIS_URL.

const TENANT = '7e000000-0000-4000-8000-000000000001'
const CREDS = { SES_ACCESS_KEY_ID: 'AKIDTEST', SES_SECRET_ACCESS_KEY: 'tajne/klic+test' }
const tenants = (dkim: unknown = { mode: 'easy' }) => JSON.stringify({ [TENANT]: { ses_tenant: 'mk-default', configuration_sets: { transactional: 'mk-default-transactional', bulk: 'mk-default-bulk' }, topic_arns: [TOPIC], dkim } })

class Sha256 {
  private readonly h
  constructor(secret?: unknown) {
    this.h = secret ? createHmac('sha256', secret as Buffer) : createHash('sha256')
  }
  update(d: Uint8Array | string) {
    this.h.update(d)
  }
  async digest() {
    return new Uint8Array(this.h.digest())
  }
}

function redisUrl() {
  const url = process.env.TEST_REDIS_URL
  if (!url) throw new Error('Testy brány odesílání potřebují TEST_REDIS_URL na Valkey')
  return url
}

// Nezávislé ověření podpisu DKIM podle RFC 6376 (relaxed/relaxed, rsa-sha256) nad surovou zprávou.
function verifyDkim(raw: string, publicKeyPem: string): { ok: boolean; h: string[]; d: string; s: string } {
  const [head, ...rest] = raw.split('\r\n\r\n')
  const body = rest.join('\r\n\r\n')
  const fields: { name: string; value: string; raw: string }[] = []
  for (const line of head!.split('\r\n')) {
    if (/^[ \t]/.test(line)) {
      const f = fields[fields.length - 1]!
      f.value += `\r\n${line}`
    } else {
      const i = line.indexOf(':')
      fields.push({ name: line.slice(0, i), value: line.slice(i + 1), raw: '' })
    }
  }
  const relaxed = (name: string, value: string) => `${name.toLowerCase()}:${value.replace(/\r\n/g, '').replace(/[ \t]+/g, ' ').trim()}`
  const sig = fields.find((f) => f.name.toLowerCase() === 'dkim-signature')!
  const tags = Object.fromEntries(sig.value.replace(/\r\n/g, '').split(';').map((t) => t.trim()).filter(Boolean).map((t) => [t.slice(0, t.indexOf('=')), t.slice(t.indexOf('=') + 1).replace(/[ \t]/g, '')]))
  let lines = body.split('\r\n').map((l) => l.replace(/[ \t]+/g, ' ').replace(/ $/, ''))
  while (lines.length && lines[lines.length - 1] === '') lines = lines.slice(0, -1)
  const canonBody = lines.length ? `${lines.join('\r\n')}\r\n` : ''
  if (createHash('sha256').update(canonBody).digest('base64') !== tags.bh) return { ok: false, h: [], d: '', s: '' }
  const h = String(tags.h).split(':')
  const used = new Map<string, number>()
  const signed = h.map((name) => {
    const all = fields.filter((f) => f.name.toLowerCase() === name)
    const n = used.get(name) ?? 0
    used.set(name, n + 1)
    const f = all[all.length - 1 - n]
    return f ? relaxed(f.name, f.value) : null
  })
  const sigValue = sig.value.replace(/b=[^;]*$/, 'b=')
  const data = [...signed.filter((x): x is string => x !== null), relaxed('DKIM-Signature', sigValue)].join('\r\n')
  const ok = createVerify('RSA-SHA256').update(data).verify(createPublicKey(publicKeyPem), String(tags.b), 'base64')
  return { ok, h, d: String(tags.d), s: String(tags.s) }
}

describe('adaptér Amazon SES a ověření SNS', () => {
  let aws: Awaited<ReturnType<typeof fakeAws>>
  let store: ValkeyQuotaStore
  const dkimKeys = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const privatePem = dkimKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const publicPem = dkimKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString()

  beforeAll(async () => {
    aws = await fakeAws()
    store = new ValkeyQuotaStore({ url: redisUrl() })
    expect(await store.ready()).toBe(true)
  })
  afterAll(async () => {
    await aws.close()
    await store.close()
  })
  beforeEach(() => aws.clear())

  const setup = (o: { dkim?: unknown; perSecond?: number; env?: Record<string, string> } = {}) => {
    const rates = new SendRates()
    rates.set(TENANT, o.perSecond ?? 100, 20)
    const gateway = createGateway({ store, limits: outboundLimits(rates), reserves: { partnerReservePercent: async () => 0, realtimeReservePercent: async (_s, scope) => rates.reserveOf(scope) }, maxReplicas: 1, keyPrefix: `mk:q:test:${randomUUID()}:` })
    const http = outboundHttp({ gateway, allowlist: { ses: [SES_HOST], ses_admin: [SES_HOST], sns: [SNS_HOST] }, resolve: aws.resolve, dial: aws.dial })
    const config = parseSesConfig({ ...CREDS, SES_TENANTS: tenants(o.dkim), SES_DKIM_KEYS: JSON.stringify({ [TENANT]: { 'news.example.cz': privatePem } }), SES_TIMEOUT_MS: '2000', ...o.env })
    return { ses: new SesTransport(config, http), rates, gateway }
  }

  const email = (o: Partial<OutgoingEmail> = {}): OutgoingEmail => ({
    messageId: randomUUID(),
    tenantId: TENANT,
    stream: 'bulk',
    kind: 'test.campaign',
    from: 'Novinky Příklad <novinky@news.example.cz>',
    to: 'jana@example.com',
    subject: 'Žluťoučký kůň',
    text: 'Dobrý den',
    html: '<p>Dobrý den</p>',
    headers: { 'List-Unsubscribe': '<https://forms.test/v1/public/unsubscribe?token=v1.x>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
    ...o,
  })

  it('konfigurace: přihlašovací údaje jen z prostředí, různé sady proudů, téma v regionu, klíč DKIM aspoň 2048 bitů', () => {
    expect(() => parseSesConfig({ SES_TENANTS: tenants() })).toThrow(/SES_ACCESS_KEY_ID/)
    expect(() => parseSesConfig({ ...CREDS, SES_TENANTS: JSON.stringify({ [TENANT]: { configuration_sets: { transactional: 'a', bulk: 'a' }, topic_arns: [TOPIC] } }) })).toThrow(/různé/)
    expect(() => parseSesConfig({ ...CREDS, SES_TENANTS: JSON.stringify({ [TENANT]: { configuration_sets: { transactional: 'a', bulk: 'b' }, topic_arns: ['arn:aws:sns:us-east-1:123456789012:x'] } }) })).toThrow(/topic_arns/)
    const weak = generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    expect(() => parseSesConfig({ ...CREDS, SES_TENANTS: tenants({ mode: 'own', selector: 'mk1' }), SES_DKIM_KEYS: JSON.stringify({ [TENANT]: { 'news.example.cz': weak } }) })).toThrow(/2048/)
    expect(parseSesConfig({ ...CREDS, SES_TENANTS: tenants() }).region).toBe('eu-central-1')
    // Inbound a api přihlašovací údaje ani klíče DKIM nedostanou, ověření SNS je nepotřebuje.
    expect(parseSesConfig({ SES_TENANTS: tenants({ mode: 'own', selector: 'mk1' }) }, { credentials: false }).credentials).toBeNull()
    expect(() => parseSesConfig({ ...CREDS, SES_TENANTS: tenants() }, { credentials: false })).toThrow(/worker/)
    expect(() => parseSesConfig({ ...CREDS, SES_TENANTS: '{}' })).toThrow(/žádného/)
  })

  it('odeslání s Easy DKIM: SES v2 s podpisem SigV4, konfigurační sada proudu, tenant SES, značky a hlavičky RFC 8058', async () => {
    const { ses } = setup()
    const m = email({ replyTo: 'Obchodník <obchodnik@example.cz>' })
    const r = await ses.send(m)
    expect(r.providerMessageId).toMatch(/^0100-/)
    const [sent] = aws.sends()
    expect(sent!.json).toMatchObject({
      FromEmailAddress: m.from,
      Destination: { ToAddresses: ['jana@example.com'] },
      ReplyToAddresses: ['Obchodník <obchodnik@example.cz>'],
      ConfigurationSetName: 'mk-default-bulk',
      TenantName: 'mk-default',
      EmailTags: [
        { Name: 'mk_message', Value: m.messageId },
        { Name: 'mk_tenant', Value: TENANT },
        { Name: 'mk_stream', Value: 'bulk' },
      ],
    })
    expect(sent!.json.Content.Simple.Headers).toEqual([
      { Name: 'List-Unsubscribe', Value: '<https://forms.test/v1/public/unsubscribe?token=v1.x>' },
      { Name: 'List-Unsubscribe-Post', Value: 'List-Unsubscribe=One-Click' },
    ])
    // Podpis ověří referenční podpisovač AWS SDK nad tím, co přišlo po síti.
    const signer = new SignatureV4({ credentials: { accessKeyId: 'AKIDTEST', secretAccessKey: 'tajne/klic+test' }, region: REGION, service: 'ses', sha256: Sha256 as never })
    const date = sent!.headers['x-amz-date']!
    const expected = await signer.sign(
      { method: 'POST', protocol: 'https:', hostname: SES_HOST, path: '/v2/email/outbound-emails', headers: { 'content-type': 'application/json', host: SES_HOST, 'x-amz-content-sha256': sent!.headers['x-amz-content-sha256']!, 'x-amz-date': date }, body: sent!.body },
      { signingDate: new Date(`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T${date.slice(9, 11)}:${date.slice(11, 13)}:${date.slice(13, 15)}Z`) },
    )
    expect(sent!.headers.authorization).toBe(expected.headers.authorization)
    expect(sent!.headers['x-amz-content-sha256']).toBe(createHash('sha256').update(sent!.body).digest('hex'))
    await ses.send(email({ stream: 'transactional', headers: {} }))
    expect(aws.sends()[1]!.json.ConfigurationSetName).toBe('mk-default-transactional')
    expect(aws.sends()[1]!.json.Content.Simple.Headers).toBeUndefined()
  })

  it('vlastní DKIM: surová zpráva s podpisem, List-Unsubscribe a List-Unsubscribe-Post jsou v tagu h= a změna hlavičky podpis zneplatní', async () => {
    const { ses } = setup({ dkim: { mode: 'own', selector: 'mk1' } })
    await ses.send(email({ replyTo: 'obchodnik@example.cz' }))
    const [sent] = aws.sends()
    expect(sent!.json.Content.Simple).toBeUndefined()
    const raw = Buffer.from(sent!.json.Content.Raw.Data, 'base64').toString('utf8')
    expect(raw).not.toMatch(/^(Message-ID|Date):/im)
    expect(raw).toMatch(/^Subject: =\?UTF-8\?B\?/m)
    const v = verifyDkim(raw, publicPem)
    expect(v.ok).toBe(true)
    expect(v.h).toEqual(expect.arrayContaining(['from', 'to', 'subject', 'reply-to', 'list-unsubscribe', 'list-unsubscribe-post']))
    expect([v.d, v.s]).toEqual(['news.example.cz', 'mk1'])
    const tampered = raw.replace('List-Unsubscribe-Post: List-Unsubscribe=One-Click', 'List-Unsubscribe-Post: List-Unsubscribe=Nic')
    expect(verifyDkim(tampered, publicPem).ok).toBe(false)
    // Odesílací doména bez klíče zprávu nepošle a hlásí chybu účtu.
    await expect(ses.send(email({ from: 'info@info.example.cz' }))).rejects.toMatchObject({ code: 'dkim_key_missing', kind: 'account' })
  })

  it('vložení konce řádku do hlavičky zprávu odmítne bez volání SES', async () => {
    const { ses } = setup({ dkim: { mode: 'own', selector: 'mk1' } })
    await expect(ses.send(email({ subject: 'Ahoj\r\nBcc: cizi@example.com' }))).rejects.toMatchObject({ kind: 'rejected' })
    await expect(ses.send(email({ headers: { 'X-Neco': 'a' } }))).rejects.toMatchObject({ kind: 'rejected' })
    expect(aws.sends()).toEqual([])
  })

  it('chyby SES: omezení, odmítnutí zprávy, chyba účtu, nejistý výsledek a přesměrování, které se nesleduje', async () => {
    const { ses } = setup()
    const err = async () => {
      try {
        await ses.send(email())
      } catch (e) {
        return e as TransportUnavailable
      }
      throw new Error('bez chyby')
    }
    aws.reply({ status: 429, headers: { 'x-amzn-errortype': 'TooManyRequestsException:http://internal', 'retry-after': '3' }, body: '{}' })
    expect(await err()).toMatchObject({ kind: 'throttled', retryAfterSeconds: 3 })
    aws.reply({ status: 400, headers: { 'x-amzn-errortype': 'MessageRejected' }, body: '{"message":"Email address is not verified"}' })
    expect(await err()).toMatchObject({ kind: 'rejected', code: 'ses_MessageRejected' })
    aws.reply({ status: 400, body: JSON.stringify({ __type: 'com.amazon#AccountSuspendedException' }) })
    expect(await err()).toMatchObject({ kind: 'account', code: 'ses_AccountSuspendedException' })
    aws.reply({ status: 400, headers: { 'x-amzn-errortype': 'LimitExceededException' }, body: '{}' })
    expect(await err()).toMatchObject({ kind: 'throttled', code: 'ses_daily_quota' })
    aws.reply({ status: 500, body: '{}' })
    expect(await err()).toMatchObject({ kind: 'uncertain' })
    aws.reply({ status: 200, body: '{}' })
    expect(await err()).toMatchObject({ kind: 'uncertain', code: 'ses_invalid_response' })
    aws.reply({ status: 200, destroy: true })
    expect(await err()).toMatchObject({ kind: 'uncertain' })
    aws.reply({ status: 302, headers: { location: 'https://evil.example.com/' } })
    expect(await err()).toMatchObject({ kind: 'unavailable', code: 'ses_http_302' })
    expect(aws.received.filter((r) => r.path.includes('evil'))).toEqual([])
  })

  it('limity účtu a stav domény včetně vlastního MAIL FROM, limity jsou v cache', async () => {
    const { ses } = setup()
    expect(await ses.limits(TENANT)).toEqual({ perSecond: 14, dailyQuota: 50000, sentLast24h: 10, sendingEnabled: true })
    await ses.limits(TENANT)
    expect(aws.received.filter((r) => r.path === '/v2/email/account')).toHaveLength(1)
    aws.state.identity.mailFrom = 'PENDING'
    expect(await ses.domainStatus(TENANT, 'news.example.cz')).toEqual({ domain: 'news.example.cz', verified: true, dkim: 'verified', mailFrom: 'pending' })
  })

  it('rychlost brány podle limitu tenanta: bulk po vyčerpání rozpočtu odloží, transakční má rezervu', async () => {
    const { ses } = setup({ perSecond: 2 })
    const deadline = () => Date.now() + 50
    const scopeTenant = { ...email(), tenantId: TENANT }
    await ses.send(scopeTenant, { deadline: deadline() })
    // Bulk bucket má 80 % ze dvou, tedy jeden token, druhé volání v rozpočtu 50 ms neprojde.
    await expect(ses.send(email(), { deadline: deadline() })).rejects.toMatchObject({ reason: 'budget' })
    // Transakční proud čerpá z rezervy celého limitu.
    await expect(ses.send(email({ stream: 'transactional', headers: {} }))).resolves.toHaveProperty('providerMessageId')
  })

  describe('zprávy SNS', () => {
    const verify = (ses: SesTransport, body: unknown, o: { maxAge?: number; now?: Date } = {}) =>
      ses.verifyWebhook({ tenantId: TENANT, rawBody: Buffer.from(JSON.stringify(body)), headers: {}, secrets: [], now: o.now ?? new Date(), maxAgeSeconds: o.maxAge ?? 3600 })

    it('platná notifikace projde, certifikát se stáhne jednou a událost se normalizuje bez adres', async () => {
      const { ses } = setup()
      const n = aws.notification(sesEvent('Bounce', { providerMessageId: 'p-1', messageId: '0b000000-0000-4000-8000-00000000000a', tenantId: TENANT }))
      const v = await verify(ses, n)
      expect(v).toMatchObject({ ok: true })
      await verify(ses, aws.notification(sesEvent('Delivery', { providerMessageId: 'p-1', tenantId: TENANT })))
      expect(aws.received.filter((r) => r.path === new URL(CERT_URL).pathname)).toHaveLength(1)
      const events = ses.parseEvent((v as { body: unknown }).body, TENANT)
      expect(events).toEqual([{ eventId: 'ses:hard_bounce:p-1', type: 'hard_bounce', providerMessageId: 'p-1', messageId: '0b000000-0000-4000-8000-00000000000a', occurredAt: expect.any(String), subtype: 'Permanent/General' }])
      expect(JSON.stringify(events)).not.toMatch(/example\.com|example\.cz/)
      const soft = ses.parseEvent(aws.notification(sesEvent('Bounce', { providerMessageId: 'p-2', tenantId: TENANT, bounceType: 'Transient' })), TENANT)
      expect(soft[0]!.type).toBe('soft_bounce')
      const complaint = ses.parseEvent(aws.notification(sesEvent('Complaint', { providerMessageId: 'p-3', tenantId: TENANT, feedbackType: 'not-spam' })), TENANT)
      expect(complaint[0]).toMatchObject({ type: 'complaint', subtype: 'not-spam' })
      expect(() => ses.parseEvent(aws.notification(sesEvent('Send', { providerMessageId: 'p-4', tenantId: '7e000000-0000-4000-8000-000000000002' })), TENANT)).toThrow(/tenant/)
    })

    it('útoky: cizí doména certifikátu, změněná zpráva, starý timestamp, nepodporovaná verze, cizí téma a cizí klíč', async () => {
      const { ses } = setup()
      const ev = sesEvent('Complaint', { providerMessageId: 'p-9', tenantId: TENANT })
      for (const url of ['https://sns.eu-central-1.amazonaws.com.evil.example/SimpleNotificationService-x.pem', 'https://evil.example/SimpleNotificationService-x.pem', 'http://sns.eu-central-1.amazonaws.com/SimpleNotificationService-x.pem', 'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-x.pem', 'https://sns.eu-central-1.amazonaws.com/jiny.pem'])
        expect(await verify(ses, aws.sign({ Type: 'Notification', MessageId: randomUUID(), TopicArn: TOPIC, Message: JSON.stringify(ev), Timestamp: new Date().toISOString(), SigningCertURL: url }))).toEqual({ ok: false, reason: 'untrusted_certificate' })
      expect(aws.received.filter((r) => r.path.includes('evil') || r.path.includes('jiny'))).toEqual([])
      const changed = { ...aws.notification(ev), Message: JSON.stringify({ ...ev, eventType: 'Delivery' }) }
      expect(await verify(ses, changed)).toEqual({ ok: false, reason: 'bad_signature' })
      expect(await verify(ses, aws.notification(ev, { Timestamp: new Date(Date.now() - 2 * 3_600_000).toISOString() }))).toEqual({ ok: false, reason: 'stale' })
      expect(await verify(ses, aws.sign({ Type: 'Notification', MessageId: randomUUID(), TopicArn: TOPIC, Message: '{}', Timestamp: new Date().toISOString(), SignatureVersion: '1' }))).toEqual({ ok: false, reason: 'unsupported_signature' })
      expect(await verify(ses, aws.notification(ev, { TopicArn: 'arn:aws:sns:eu-central-1:999999999999:cizi' }))).toEqual({ ok: false, reason: 'unknown_topic' })
      expect(await verify(ses, aws.sign({ Type: 'Notification', MessageId: randomUUID(), TopicArn: TOPIC, Message: JSON.stringify(ev), Timestamp: new Date().toISOString() }, aws.foreignKey))).toEqual({ ok: false, reason: 'bad_signature' })
      expect(await verify(ses, { Type: 'Notification' })).toEqual({ ok: false, reason: 'invalid_body' })
      expect((await ses.verifyWebhook({ tenantId: '7e000000-0000-4000-8000-000000000002', rawBody: Buffer.from('{}'), headers: {}, secrets: [], now: new Date(), maxAgeSeconds: 60 })).ok).toBe(false)
    })

    it('potvrzení odběru jen pro téma tenanta a adresu SNS v regionu přes bránu', async () => {
      const { ses } = setup()
      const url = `https://${SNS_HOST}/?Action=ConfirmSubscription&TopicArn=${encodeURIComponent(TOPIC)}&Token=abc`
      const m = aws.sign({ Type: 'SubscriptionConfirmation', MessageId: randomUUID(), TopicArn: TOPIC, Message: 'potvrďte', Timestamp: new Date().toISOString(), Token: 'abc', SubscribeURL: url })
      expect(await verify(ses, m)).toMatchObject({ ok: true })
      const [event] = ses.parseEvent(m, TENANT)
      expect(event).toMatchObject({ type: 'subscription_confirmation', confirmUrl: url, topic: TOPIC })
      await ses.confirmSubscription(TENANT, event!)
      expect(aws.received.filter((r) => r.path.startsWith('/?Action=ConfirmSubscription'))).toHaveLength(1)
      const evil = aws.sign({ Type: 'SubscriptionConfirmation', MessageId: randomUUID(), TopicArn: TOPIC, Message: 'x', Timestamp: new Date().toISOString(), Token: 'abc', SubscribeURL: 'https://evil.example/?Action=ConfirmSubscription' })
      expect(await verify(ses, evil)).toEqual({ ok: false, reason: 'untrusted_certificate' })
      await expect(ses.confirmSubscription(TENANT, { ...event!, confirmUrl: `https://${SNS_HOST}/?Action=ConfirmSubscription&TopicArn=${encodeURIComponent('arn:aws:sns:eu-central-1:999999999999:cizi')}&Token=a` })).rejects.toMatchObject({ kind: 'rejected' })
    })
  })
})
