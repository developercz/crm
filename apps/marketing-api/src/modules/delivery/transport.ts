import { randomUUID } from 'node:crypto'
import { verify } from '@crm/standard-webhooks'

// Port poskytovatele e-mailu (ADR-226 bod 1, ADR-272, ADR-273). Adaptér je jediné místo se znalostí API poskytovatele.
// Prvním adaptérem je Amazon SES (ses.ts), pro vývoj a testy je tu vypnutý transport a náhradní transport v paměti.

export type OutgoingEmail = {
  // Id zprávy Marketingu. SES idempotentní klíč nemá, deduplikaci drží fronta delivery.outgoing (ADR-276), adaptér id
  // posílá jako značku zprávy, aby se k ní vrátily události poskytovatele.
  messageId: string
  tenantId: string
  stream: 'transactional' | 'bulk'
  kind: string
  from: string
  to: string
  replyTo?: string
  subject: string
  text: string
  html: string
  // Hlavičky navíc, jen List-Unsubscribe a List-Unsubscribe-Post u obchodních zpráv (RFC 8058). Podpis DKIM je musí
  // pokrýt (ADR-274).
  headers: Record<string, string>
}

// Normalizovaná událost poskytovatele bez adres a bez obsahu. messageId je id zprávy Marketingu ze značky, pokud ji
// poskytovatel vrací. Potvrzení odběru nese adresu potvrzení, kterou adaptér sám ověří.
export type ProviderEventType = 'send' | 'delivered' | 'hard_bounce' | 'soft_bounce' | 'complaint' | 'rejected' | 'delivery_delay' | 'subscription_confirmation' | 'unsubscribe_confirmation'
export type ProviderEvent = {
  eventId: string
  type: ProviderEventType
  providerMessageId: string | null
  messageId: string | null
  occurredAt: string
  // Druh odrazu nebo typ stížnosti poskytovatele jako kód, například Permanent/General nebo abuse.
  subtype?: string | null
  confirmUrl?: string
  topic?: string
}

export type DomainStatus = { domain: string; dkim: 'verified' | 'pending' | 'failed'; verified: boolean; mailFrom: 'verified' | 'pending' | 'failed' | 'not_configured' }
export type ProviderLimits = { perSecond: number; dailyQuota: number | null; sentLast24h: number | null; sendingEnabled: boolean }

// Chyba poskytovatele s kódem bez textu (ADR-142). kind určuje, co dispečer udělá se zprávou:
// throttled odloží podle retryAfterSeconds, rejected zprávu přeskočí bez opakování, account odloží a hlásí alert,
// unavailable opakuje (zpráva určitě neodešla), uncertain znamená, že poskytovatel zprávu mohl přijmout (výpadek spojení
// po odeslání požadavku), a zpráva se nesmí poslat znovu dřív, než to rozhodne událost send nebo lhůta (ADR-276).
export type TransportErrorKind = 'throttled' | 'rejected' | 'account' | 'unavailable' | 'uncertain'

export class TransportUnavailable extends Error {
  constructor(
    readonly code: string,
    readonly kind: TransportErrorKind = 'unavailable',
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(code)
  }
}

export type WebhookVerdict = { ok: true; body: unknown } | { ok: false; reason: 'bad_signature' | 'unknown_tenant' | 'invalid_body' | 'stale' | 'unsupported_signature' | 'untrusted_certificate' | 'unknown_topic' }

export type WebhookInput = { tenantId: string; rawBody: Buffer; headers: Record<string, string | undefined>; secrets: string[]; now: Date; maxAgeSeconds: number }

export interface EmailTransport {
  readonly name: string
  send(message: OutgoingEmail, opts?: { deadline?: number }): Promise<{ providerMessageId: string }>
  verifyWebhook(input: WebhookInput): Promise<WebhookVerdict>
  parseEvent(body: unknown, tenantId: string): ProviderEvent[]
  confirmSubscription(tenantId: string, event: ProviderEvent): Promise<void>
  domainStatus(tenantId: string, domain: string): Promise<DomainStatus>
  limits(tenantId: string): Promise<ProviderLimits>
}

// Bez nastaveného poskytovatele nic neodchází, zprávy čekají ve frontě delivery.outgoing.
export const disabledTransport: EmailTransport = {
  name: 'disabled',
  async send() {
    throw new TransportUnavailable('transport_disabled', 'account', 300)
  },
  verifyWebhook: async () => ({ ok: false, reason: 'unknown_tenant' }),
  parseEvent: () => [],
  async confirmSubscription() {
    throw new TransportUnavailable('transport_disabled')
  },
  async domainStatus(_tenantId, domain) {
    return { domain, dkim: 'pending', verified: false, mailFrom: 'not_configured' }
  },
  async limits() {
    return { perSecond: 0, dailyQuota: 0, sentLast24h: null, sendingEnabled: false }
  },
}

const EVENT_TYPES: ProviderEventType[] = ['send', 'delivered', 'hard_bounce', 'soft_bounce', 'complaint', 'rejected', 'delivery_delay']

// Náhradní transport pro vývoj a testy. Zprávy drží v paměti, události přijímá podepsané podle Standard Webhooks.
// Konfigurace ho ve staging a produkci odmítne.
export class MemoryTransport implements EmailTransport {
  readonly name = 'memory'
  readonly sent: (OutgoingEmail & { providerMessageId: string })[] = []
  failNext: TransportUnavailable | null = null
  perSecond = 100

  async send(message: OutgoingEmail) {
    if (this.failNext) {
      const e = this.failNext
      this.failNext = null
      throw e
    }
    const providerMessageId = `mem-${randomUUID()}`
    this.sent.push({ ...message, providerMessageId })
    return { providerMessageId }
  }

  async verifyWebhook(input: WebhookInput): Promise<WebhookVerdict> {
    if (!input.secrets.length) return { ok: false, reason: 'unknown_tenant' }
    if (!verify({ secrets: input.secrets, headers: input.headers, body: input.rawBody, now: input.now }).ok) return { ok: false, reason: 'bad_signature' }
    try {
      return { ok: true, body: JSON.parse(input.rawBody.toString('utf8')) }
    } catch {
      return { ok: false, reason: 'invalid_body' }
    }
  }

  parseEvent(body: unknown): ProviderEvent[] {
    const events = (body as { events?: unknown }).events
    if (!Array.isArray(events)) throw new Error('invalid_body')
    return events.map((e: Record<string, unknown>) => {
      const type = e.type as ProviderEventType
      if (typeof e.id !== 'string' || typeof e.message_id !== 'string' || typeof e.occurred_at !== 'string' || !EVENT_TYPES.includes(type)) throw new Error('invalid_body')
      return { eventId: e.id, type, providerMessageId: e.message_id, messageId: typeof e.mk_message_id === 'string' ? e.mk_message_id : null, occurredAt: e.occurred_at, subtype: typeof e.subtype === 'string' ? e.subtype : null }
    })
  }

  async confirmSubscription() {}

  async domainStatus(_tenantId: string, domain: string): Promise<DomainStatus> {
    return { domain, dkim: 'verified', verified: true, mailFrom: 'verified' }
  }

  async limits(): Promise<ProviderLimits> {
    return { perSecond: this.perSecond, dailyQuota: null, sentLast24h: null, sendingEnabled: true }
  }
}

// Hlavičky odhlášení jedním kliknutím podle RFC 8058 pro každou obchodní zprávu (ADR-226 bod 3). Jedna HTTPS URI
// s podepsaným tokenem, volitelně mailto. Transakční zprávy (potvrzení odběru) je nenesou.
export function listUnsubscribeHeaders(httpsUrl: string, mailto?: string): Record<string, string> {
  if (!httpsUrl.startsWith('https://')) throw new Error('List-Unsubscribe musí mít HTTPS URI (RFC 8058)')
  return {
    'List-Unsubscribe': mailto ? `<${httpsUrl}>, <mailto:${mailto}>` : `<${httpsUrl}>`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  }
}
