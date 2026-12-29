import { randomUUID } from 'node:crypto'
import { verify } from '@crm/standard-webhooks'

// Port poskytovatele e-mailu (ADR-226 bod 1). Adaptér je jediné místo se znalostí API poskytovatele. Konkrétní
// poskytovatel zatím není vybraný (otevřený bod O1), proto je tu jen vypnutý transport a náhradní transport v paměti
// pro vývoj a testy.

export type OutgoingEmail = {
  // Idempotentní id zprávy. Poskytovatel podle něj nezdvojí opakované odeslání.
  messageId: string
  tenantId: string
  stream: 'transactional' | 'bulk'
  from: string
  to: string
  replyTo?: string
  subject: string
  text: string
  html: string
  // Hlavičky navíc, například List-Unsubscribe a List-Unsubscribe-Post u obchodních zpráv (RFC 8058). Poskytovatel je musí
  // podepsat DKIM vlastní domény (kritérium 2 v plánu 9.6).
  headers: Record<string, string>
}

export type ProviderEvent = { eventId: string; type: 'delivered' | 'hard_bounce' | 'soft_bounce' | 'complaint'; providerMessageId: string; occurredAt: string }

export type DomainStatus = { domain: string; dkim: 'verified' | 'pending' | 'failed'; verified: boolean }
export type ProviderLimits = { perSecond: number; dailyQuota: number | null }

export class TransportUnavailable extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

export interface EmailTransport {
  readonly name: string
  send(message: OutgoingEmail): Promise<{ providerMessageId: string }>
  verifyWebhook(input: { tenantId: string; rawBody: Buffer; headers: Record<string, string | undefined>; secrets: string[]; now: Date }): boolean
  parseEvent(body: unknown): ProviderEvent[]
  domainStatus(domain: string): Promise<DomainStatus>
  limits(): Promise<ProviderLimits>
}

// Bez vybraného poskytovatele nic neodchází. Zprávy čekají v outboxu s odstupem a po vyčerpání pokusů jdou do dead letter,
// odkud je provoz přehraje, až adaptér bude.
export const disabledTransport: EmailTransport = {
  name: 'disabled',
  async send() {
    throw new TransportUnavailable('transport_disabled')
  },
  verifyWebhook: () => false,
  parseEvent: () => [],
  async domainStatus(domain) {
    return { domain, dkim: 'pending', verified: false }
  },
  async limits() {
    return { perSecond: 0, dailyQuota: 0 }
  },
}

// Náhradní transport pro vývoj a testy. Zprávy drží v paměti, události přijímá podepsané podle Standard Webhooks.
// Konfigurace ho ve staging a produkci odmítne.
export class MemoryTransport implements EmailTransport {
  readonly name = 'memory'
  readonly sent: (OutgoingEmail & { providerMessageId: string })[] = []
  failNext: TransportUnavailable | null = null

  async send(message: OutgoingEmail) {
    if (this.failNext) {
      const e = this.failNext
      this.failNext = null
      throw e
    }
    const existing = this.sent.find((m) => m.messageId === message.messageId)
    if (existing) return { providerMessageId: existing.providerMessageId }
    const providerMessageId = `mem-${randomUUID()}`
    this.sent.push({ ...message, providerMessageId })
    return { providerMessageId }
  }

  verifyWebhook(input: { rawBody: Buffer; headers: Record<string, string | undefined>; secrets: string[]; now: Date }) {
    return verify({ secrets: input.secrets, headers: input.headers, body: input.rawBody, now: input.now }).ok
  }

  parseEvent(body: unknown): ProviderEvent[] {
    const events = (body as { events?: unknown }).events
    if (!Array.isArray(events)) throw new Error('invalid_body')
    return events.map((e: Record<string, unknown>) => {
      const type = e.type
      if (typeof e.id !== 'string' || typeof e.message_id !== 'string' || typeof e.occurred_at !== 'string' || !['delivered', 'hard_bounce', 'soft_bounce', 'complaint'].includes(String(type))) throw new Error('invalid_body')
      return { eventId: e.id, type: type as ProviderEvent['type'], providerMessageId: e.message_id, occurredAt: e.occurred_at }
    })
  }

  async domainStatus(domain: string) {
    return { domain, dkim: 'verified' as const, verified: true }
  }

  async limits() {
    return { perSecond: 100, dailyQuota: null }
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
