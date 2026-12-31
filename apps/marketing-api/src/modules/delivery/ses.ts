import { createPrivateKey, randomUUID, type KeyObject } from 'node:crypto'
import { DeliveryError, OutboundDeferred } from '@crm/outbound-gateway'
import type { OutboundHttp } from '../../platform/outbound.js'
import { OutboundThrottled } from '../../platform/outbound.js'
import { buildMessage, dkimSign, MimeError, parseAddress, safeHeaderValue, serialize } from './mime.js'
import { signRequest, type AwsCredentials } from './sigv4.js'
import { parseSnsMessage, SnsCertificates, verifySns, isSnsUrl, CERT_PATH, type SnsMessage } from './sns.js'
import { TransportUnavailable, type DomainStatus, type EmailTransport, type OutgoingEmail, type ProviderEvent, type ProviderLimits, type WebhookInput, type WebhookVerdict } from './transport.js'

// Adaptér Amazon SES v2 za portem EmailTransport (ADR-272, ADR-273). Volá jen https://email.<region>.amazonaws.com přes
// bránu odchozích volání s vlastním podpisem SigV4. Proudy transactional a bulk mají vlastní konfigurační sadu, tenant
// Marketingu odpovídá tenantovi SES (ADR-229). Události přicházejí přes SNS na host inbound (ADR-275).

export type SesDkim = { mode: 'easy' } | { mode: 'own'; selector: string; keys: Map<string, KeyObject> }

export type SesTenantConfig = {
  // Jméno tenanta SES (funkce Tenants), null bez tenanta SES.
  sesTenant: string | null
  configurationSets: { transactional: string; bulk: string }
  // Témata SNS, ze kterých tenant přijímá události. Jiné téma se odmítne, i když je podpis SNS platný.
  topics: string[]
  dkim: SesDkim
}

export type SesConfig = {
  region: string
  // Přihlašovací údaje má jen proces worker, který odesílá. Inbound a api je nedostanou (ADR-273).
  credentials: AwsCredentials | null
  tenants: Map<string, SesTenantConfig>
  timeoutMs: number
  limitsTtlMs?: number
}

const NAME = /^[A-Za-z0-9_-]{1,64}$/
const TOPIC = /^arn:aws:sns:[a-z0-9-]+:\d{12}:[A-Za-z0-9_-]{1,256}$/

// Konfigurace adaptéru z proměnných prostředí. Přihlašovací údaje a klíče DKIM přichází z ExternalSecret pod
// marketing/ses, v gitu nejsou (ADR-30). Neplatná hodnota zastaví start.
export function parseSesConfig(env: Record<string, string | undefined>, opts: { credentials: boolean } = { credentials: true }): SesConfig {
  const region = env.SES_REGION || 'eu-central-1'
  if (!/^[a-z]{2}-[a-z]+-\d$/.test(region)) throw new Error('SES_REGION není platný region AWS')
  const accessKeyId = env.SES_ACCESS_KEY_ID
  const secretAccessKey = env.SES_SECRET_ACCESS_KEY
  if (opts.credentials && (!accessKeyId || !secretAccessKey)) throw new Error('EMAIL_TRANSPORT=ses potřebuje SES_ACCESS_KEY_ID a SES_SECRET_ACCESS_KEY z marketing/ses')
  if (!opts.credentials && (accessKeyId || secretAccessKey || env.SES_DKIM_KEYS)) throw new Error('Přihlašovací údaje SES a klíče DKIM patří jen procesu worker')
  let raw: Record<string, Record<string, unknown>>
  let keysRaw: Record<string, Record<string, string>>
  try {
    raw = JSON.parse(env.SES_TENANTS || '{}')
    keysRaw = JSON.parse(env.SES_DKIM_KEYS || '{}')
  } catch {
    throw new Error('SES_TENANTS nebo SES_DKIM_KEYS není platný JSON')
  }
  const tenants = new Map<string, SesTenantConfig>()
  for (const [tenant, v] of Object.entries(raw)) {
    if (!/^[0-9a-f-]{36}$/.test(tenant)) throw new Error(`SES_TENANTS: ${tenant} není id tenanta`)
    const sets = v.configuration_sets as Record<string, unknown> | undefined
    if (!sets || typeof sets.transactional !== 'string' || typeof sets.bulk !== 'string' || !NAME.test(sets.transactional) || !NAME.test(sets.bulk)) throw new Error(`SES_TENANTS: tenant ${tenant} potřebuje configuration_sets.transactional a bulk`)
    if (sets.transactional === sets.bulk) throw new Error(`SES_TENANTS: tenant ${tenant} musí mít pro transactional a bulk různé konfigurační sady`)
    const sesTenant = v.ses_tenant ?? null
    if (sesTenant !== null && (typeof sesTenant !== 'string' || !NAME.test(sesTenant))) throw new Error(`SES_TENANTS: tenant ${tenant} má neplatné ses_tenant`)
    const topics = v.topic_arns
    if (!Array.isArray(topics) || !topics.length || !topics.every((t) => typeof t === 'string' && TOPIC.test(t) && t.split(':')[3] === region)) throw new Error(`SES_TENANTS: tenant ${tenant} potřebuje topic_arns v regionu ${region}`)
    const dkim = v.dkim as Record<string, unknown> | undefined
    let parsedDkim: SesDkim
    if (!dkim || dkim.mode === 'easy') parsedDkim = { mode: 'easy' }
    else if (dkim.mode === 'own') {
      if (typeof dkim.selector !== 'string' || !/^[a-z0-9_-]{1,63}$/i.test(dkim.selector)) throw new Error(`SES_TENANTS: tenant ${tenant} má neplatný dkim.selector`)
      const keys = new Map<string, KeyObject>()
      if (!opts.credentials) {
        tenants.set(tenant, { sesTenant: sesTenant as string | null, configurationSets: { transactional: sets.transactional, bulk: sets.bulk }, topics: topics as string[], dkim: { mode: 'own', selector: dkim.selector, keys } })
        continue
      }
      for (const [domain, pem] of Object.entries(keysRaw[tenant] ?? {})) {
        const key = createPrivateKey(pem)
        if (key.asymmetricKeyType !== 'rsa' || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) throw new Error(`SES_DKIM_KEYS: klíč domény ${domain} musí být RSA aspoň 2048 bitů`)
        keys.set(domain.toLowerCase(), key)
      }
      if (!keys.size) throw new Error(`SES_DKIM_KEYS: tenant ${tenant} s dkim.mode own nemá klíč`)
      parsedDkim = { mode: 'own', selector: dkim.selector, keys }
    } else throw new Error(`SES_TENANTS: tenant ${tenant} má neznámý dkim.mode`)
    tenants.set(tenant, { sesTenant, configurationSets: { transactional: sets.transactional, bulk: sets.bulk }, topics: topics as string[], dkim: parsedDkim })
  }
  if (!tenants.size) throw new Error('SES_TENANTS nemá žádného tenanta')
  const timeoutMs = Number(env.SES_TIMEOUT_MS || 10000)
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 60000) throw new Error('SES_TIMEOUT_MS musí být 1000 až 60000')
  return { region, credentials: opts.credentials ? { accessKeyId: accessKeyId!, secretAccessKey: secretAccessKey!, ...(env.SES_SESSION_TOKEN ? { sessionToken: env.SES_SESSION_TOKEN } : {}) } : null, tenants, timeoutMs }
}

const UNCERTAIN = new Set(['timeout', 'connection_reset', 'network', 'aborted', 'response_too_large'])
const ACCOUNT = new Set(['AccountSuspendedException', 'SendingPausedException', 'MailFromDomainNotVerifiedException', 'NotFoundException', 'AccessDeniedException', 'InvalidSignatureException', 'UnrecognizedClientException', 'ExpiredTokenException', 'IncompleteSignatureException'])
const REJECTED = new Set(['MessageRejected', 'BadRequestException'])

function errorType(headers: Record<string, string>, body: Buffer): string {
  const h = headers['x-amzn-errortype']
  if (h) return h.split(':')[0]!
  try {
    const j = JSON.parse(body.toString('utf8')) as { __type?: string; code?: string }
    return (j.__type ?? j.code ?? 'unknown').split('#').pop()!
  } catch {
    return 'unknown'
  }
}

export class SesTransport implements EmailTransport {
  readonly name = 'ses'
  private readonly host: string
  private readonly certificates: SnsCertificates
  private limitsCache: { value: ProviderLimits; until: number } | null = null

  constructor(
    private readonly config: SesConfig,
    private readonly http: OutboundHttp,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.host = `email.${config.region}.amazonaws.com`
    this.certificates = new SnsCertificates(async (url) => {
      const res = await this.http({ system: 'sns', scope: config.region, pool: 'realtime', method: 'GET', url, headers: {}, timeoutMs: config.timeoutMs })
      if (res.status !== 200) throw new Error('certificate_fetch_failed')
      return res.body.toString('utf8')
    })
  }

  private tenant(tenantId: string): SesTenantConfig {
    const t = this.config.tenants.get(tenantId)
    if (!t) throw new TransportUnavailable('ses_tenant_not_configured', 'account', 300)
    return t
  }

  private async call(tenantId: string, method: 'GET' | 'POST', path: string, body: string, pool: 'realtime' | 'bulk', deadline?: number) {
    const url = new URL(`https://${this.host}${path}`)
    if (!this.config.credentials) throw new TransportUnavailable('ses_no_credentials', 'account', 300)
    const headers = signRequest({ method, url, headers: body ? { 'content-type': 'application/json' } : {}, body, region: this.config.region, service: 'ses', credentials: this.config.credentials, now: this.now() })
    delete headers.host
    try {
      return await this.http({ system: method === 'POST' ? 'ses' : 'ses_admin', scope: method === 'POST' ? tenantId : this.config.region, pool, method, url: url.toString(), headers, timeoutMs: this.config.timeoutMs, ...(body ? { body } : {}), ...(deadline !== undefined ? { deadline } : {}) })
    } catch (e) {
      if (e instanceof OutboundDeferred || e instanceof OutboundThrottled) throw e
      if (e instanceof DeliveryError) throw new TransportUnavailable(`ses_${e.code}`, UNCERTAIN.has(e.code) && method === 'POST' ? 'uncertain' : 'unavailable')
      throw e
    }
  }

  async send(m: OutgoingEmail, opts: { deadline?: number } = {}): Promise<{ providerMessageId: string }> {
    const t = this.tenant(m.tenantId)
    let content: unknown
    try {
      for (const v of [m.from, m.to, m.subject, ...(m.replyTo ? [m.replyTo] : [])]) safeHeaderValue(v)
      if (t.dkim.mode === 'own') {
        const domain = parseAddress(m.from).address.split('@')[1]!.toLowerCase()
        const key = t.dkim.keys.get(domain)
        if (!key) throw new TransportUnavailable('dkim_key_missing', 'account', 300)
        const message = buildMessage({ from: m.from, to: m.to, ...(m.replyTo ? { replyTo: m.replyTo } : {}), subject: m.subject, text: m.text, html: m.html, headers: m.headers, boundary: `mk-${randomUUID()}` })
        message.headers.unshift(['DKIM-Signature', dkimSign(message, { domain, selector: t.dkim.selector, privateKey: key }, this.now())])
        content = { Raw: { Data: Buffer.from(serialize(message), 'utf8').toString('base64') } }
      } else {
        for (const k of Object.keys(m.headers)) if (!/^List-Unsubscribe(-Post)?$/.test(k)) throw new MimeError('header_not_allowed')
        content = {
          Simple: {
            Subject: { Data: m.subject, Charset: 'UTF-8' },
            Body: { Text: { Data: m.text, Charset: 'UTF-8' }, Html: { Data: m.html, Charset: 'UTF-8' } },
            ...(Object.keys(m.headers).length ? { Headers: Object.entries(m.headers).map(([Name, Value]) => ({ Name, Value: safeHeaderValue(Value) })) } : {}),
          },
        }
      }
    } catch (e) {
      if (e instanceof MimeError) throw new TransportUnavailable(`message_${e.code}`, 'rejected')
      throw e
    }
    const request = {
      FromEmailAddress: m.from,
      Destination: { ToAddresses: [m.to] },
      ...(m.replyTo ? { ReplyToAddresses: [m.replyTo] } : {}),
      Content: content,
      ConfigurationSetName: t.configurationSets[m.stream],
      ...(t.sesTenant ? { TenantName: t.sesTenant } : {}),
      EmailTags: [
        { Name: 'mk_message', Value: m.messageId },
        { Name: 'mk_tenant', Value: m.tenantId },
        { Name: 'mk_stream', Value: m.stream },
      ],
    }
    const res = await this.call(m.tenantId, 'POST', '/v2/email/outbound-emails', JSON.stringify(request), m.stream === 'transactional' ? 'realtime' : 'bulk', opts.deadline)
    if (res.status === 200) {
      let id: unknown
      try {
        id = (JSON.parse(res.body.toString('utf8')) as { MessageId?: unknown }).MessageId
      } catch {
        id = undefined
      }
      // Odpověď 200 bez id znamená, že SES zprávu přijal, ale nevíme pod jakým id. Rozhodne událost send.
      if (typeof id !== 'string' || !id) throw new TransportUnavailable('ses_invalid_response', 'uncertain')
      return { providerMessageId: id }
    }
    const type = errorType(res.headers, res.body)
    const retry = Number(res.headers['retry-after'])
    if (res.status === 429 || type === 'TooManyRequestsException') throw new TransportUnavailable('ses_throttled', 'throttled', Number.isFinite(retry) && retry > 0 ? retry : 1)
    if (type === 'LimitExceededException') throw new TransportUnavailable('ses_daily_quota', 'throttled', 900)
    if (ACCOUNT.has(type) || res.status === 401 || res.status === 403) throw new TransportUnavailable(`ses_${type}`, 'account', 300)
    if (REJECTED.has(type)) throw new TransportUnavailable(`ses_${type}`, 'rejected')
    if (res.status === 503) throw new TransportUnavailable('ses_unavailable', 'unavailable', 30)
    if (res.status >= 500) throw new TransportUnavailable(`ses_http_${res.status}`, 'uncertain')
    // Přesměrování brána nesleduje. Odpověď 3xx je chyba nastavení cesty k poskytovateli, ne vada zprávy.
    if (res.status < 400) throw new TransportUnavailable(`ses_http_${res.status}`, 'unavailable', 300)
    throw new TransportUnavailable(`ses_http_${res.status}`, 'rejected')
  }

  async verifyWebhook(input: WebhookInput): Promise<WebhookVerdict> {
    const t = this.config.tenants.get(input.tenantId)
    if (!t) return { ok: false, reason: 'unknown_tenant' }
    const message = parseSnsMessage(input.rawBody)
    if (!message) return { ok: false, reason: 'invalid_body' }
    const r = await verifySns({ message, region: this.config.region, topics: t.topics, now: input.now, maxAgeSeconds: input.maxAgeSeconds, certificates: this.certificates })
    return r.ok ? { ok: true, body: message } : { ok: false, reason: r.reason }
  }

  parseEvent(body: unknown, tenantId: string): ProviderEvent[] {
    const m = body as SnsMessage
    if (m.Type === 'SubscriptionConfirmation') return [{ eventId: `sns-sub:${m.MessageId}`, type: 'subscription_confirmation', providerMessageId: null, messageId: null, occurredAt: m.Timestamp, confirmUrl: m.SubscribeURL!, topic: m.TopicArn }]
    if (m.Type === 'UnsubscribeConfirmation') return [{ eventId: `sns-unsub:${m.MessageId}`, type: 'unsubscribe_confirmation', providerMessageId: null, messageId: null, occurredAt: m.Timestamp, topic: m.TopicArn }]
    const e = JSON.parse(m.Message) as Record<string, Record<string, unknown> | string | undefined>
    const mail = e.mail as { messageId?: unknown; timestamp?: unknown; tags?: Record<string, unknown> } | undefined
    if (typeof e.eventType !== 'string' || !mail || typeof mail.messageId !== 'string' || typeof mail.timestamp !== 'string') throw new Error('invalid_body')
    const tag = (name: string) => {
      const v = mail.tags?.[name]
      return Array.isArray(v) && typeof v[0] === 'string' ? v[0] : null
    }
    // Značka tenanta je z odeslání, cizí tenant v cestě znamená podvrženou nebo špatně nastavenou událost.
    const tagTenant = tag('mk_tenant')
    if (tagTenant && tagTenant !== tenantId) throw new Error('tenant_mismatch')
    const messageId = tag('mk_message')
    const at = (o: unknown) => (o && typeof o === 'object' && typeof (o as { timestamp?: unknown }).timestamp === 'string' ? ((o as { timestamp: string }).timestamp) : (mail.timestamp as string))
    const base = { providerMessageId: mail.messageId, messageId: messageId && /^[0-9a-f-]{36}$/.test(messageId) ? messageId : null }
    const ev = (type: ProviderEvent['type'], occurredAt: string, subtype: string | null = null): ProviderEvent[] => [{ eventId: `ses:${type}:${mail.messageId}`, type, ...base, occurredAt, subtype }]
    switch (e.eventType) {
      case 'Send':
        return ev('send', mail.timestamp)
      case 'Delivery':
        return ev('delivered', at(e.delivery))
      case 'Bounce': {
        const b = (e.bounce ?? {}) as { bounceType?: string; bounceSubType?: string }
        const code = `${b.bounceType ?? 'Undetermined'}/${b.bounceSubType ?? 'Undetermined'}`.replace(/[^A-Za-z/]/g, '')
        return ev(b.bounceType === 'Permanent' ? 'hard_bounce' : 'soft_bounce', at(e.bounce), code)
      }
      case 'Complaint': {
        const c = (e.complaint ?? {}) as { complaintFeedbackType?: string }
        return ev('complaint', at(e.complaint), (c.complaintFeedbackType ?? 'unknown').replace(/[^a-z-]/g, ''))
      }
      case 'Reject':
        return ev('rejected', mail.timestamp)
      case 'DeliveryDelay':
        return ev('delivery_delay', at(e.deliveryDelay))
      default:
        return []
    }
  }

  async confirmSubscription(tenantId: string, event: ProviderEvent): Promise<void> {
    const t = this.tenant(tenantId)
    const url = event.confirmUrl ?? ''
    const u = new URL(url)
    if (!isSnsUrl(url, this.config.region, /^\/$/) || u.searchParams.get('Action') !== 'ConfirmSubscription' || !t.topics.includes(u.searchParams.get('TopicArn') ?? '') || !u.searchParams.get('Token')) throw new TransportUnavailable('sns_confirm_url_rejected', 'rejected')
    let res
    try {
      res = await this.http({ system: 'sns', scope: this.config.region, pool: 'bulk', method: 'GET', url, headers: {}, timeoutMs: this.config.timeoutMs, deadline: Date.now() + 5000 })
    } catch (e) {
      if (e instanceof DeliveryError) throw new TransportUnavailable(`sns_${e.code}`)
      throw e
    }
    if (res.status !== 200) throw new TransportUnavailable(`sns_confirm_http_${res.status}`)
  }

  async domainStatus(tenantId: string, domain: string): Promise<DomainStatus> {
    if (!/^[a-z0-9.-]+$/i.test(domain)) throw new TransportUnavailable('invalid_domain', 'rejected')
    const res = await this.call(tenantId, 'GET', `/v2/email/identities/${encodeURIComponent(domain)}`, '', 'realtime')
    if (res.status === 404) return { domain, dkim: 'failed', verified: false, mailFrom: 'not_configured' }
    if (res.status !== 200) throw new TransportUnavailable(`ses_http_${res.status}`)
    const j = JSON.parse(res.body.toString('utf8')) as { VerifiedForSendingStatus?: boolean; DkimAttributes?: { Status?: string }; MailFromAttributes?: { MailFromDomain?: string; MailFromDomainStatus?: string } }
    const map = (s: string | undefined) => (s === 'SUCCESS' ? 'verified' : s === 'FAILED' || s === 'TEMPORARY_FAILURE' ? 'failed' : 'pending')
    return {
      domain,
      verified: j.VerifiedForSendingStatus === true,
      dkim: map(j.DkimAttributes?.Status) as DomainStatus['dkim'],
      mailFrom: j.MailFromAttributes?.MailFromDomain ? (map(j.MailFromAttributes.MailFromDomainStatus) as DomainStatus['mailFrom']) : 'not_configured',
    }
  }

  async limits(tenantId: string): Promise<ProviderLimits> {
    const now = this.now().getTime()
    if (this.limitsCache && this.limitsCache.until > now) return this.limitsCache.value
    const res = await this.call(tenantId, 'GET', '/v2/email/account', '', 'realtime')
    if (res.status !== 200) throw new TransportUnavailable(`ses_http_${res.status}`)
    const j = JSON.parse(res.body.toString('utf8')) as { SendQuota?: { Max24HourSend?: number; MaxSendRate?: number; SentLast24Hours?: number }; SendingEnabled?: boolean }
    const max = j.SendQuota?.Max24HourSend
    const value: ProviderLimits = {
      perSecond: Math.max(0, Number(j.SendQuota?.MaxSendRate ?? 0)),
      dailyQuota: typeof max === 'number' && max >= 0 ? max : null,
      sentLast24h: typeof j.SendQuota?.SentLast24Hours === 'number' ? j.SendQuota.SentLast24Hours : null,
      sendingEnabled: j.SendingEnabled !== false,
    }
    this.limitsCache = { value, until: now + (this.config.limitsTtlMs ?? 300_000) }
    return value
  }
}

export { CERT_PATH }
