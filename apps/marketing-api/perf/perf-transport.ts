import { randomUUID } from 'node:crypto'
import type { OutboundGateway } from '@crm/outbound-gateway'
import { disabledTransport, type EmailTransport, type OutgoingEmail, type ProviderLimits } from '../src/modules/delivery/transport.js'
import type { OutboundSystem } from '../src/platform/outbound.js'

// Falešný poskytovatel e-mailu pro zátěžový test (ADR-325). Každé odeslání jde přes skutečnou bránu odchozích volání
// nad Valkey stejně jako adaptér SES (systém ses, rozsah tenant, pool bulk nebo realtime podle proudu, rozpočet
// dispečera). Volání poskytovatele nahrazuje čekání latencyMs. Zprávy si pamatuje jen jako počty.
export class PerfTransport implements EmailTransport {
  readonly name = 'perf'
  gateway: OutboundGateway<OutboundSystem> | null = null
  sent = 0
  readonly byStream = { transactional: 0, bulk: 0 }
  private readonly seen = new Set<string>()
  duplicates = 0

  constructor(
    private readonly opts: { perSecond: number; latencyMs: number },
  ) {}

  async send(message: OutgoingEmail, o: { deadline?: number } = {}): Promise<{ providerMessageId: string }> {
    const gateway = this.gateway
    if (!gateway) throw new Error('brána není nastavená')
    const signal = new AbortController().signal
    await gateway.send({ system: 'ses', scope: message.tenantId, pool: message.stream === 'bulk' ? 'bulk' : 'realtime', signal, timeoutMs: 5000, ...(o.deadline !== undefined ? { deadline: o.deadline } : {}) }, async () => {
      await new Promise((r) => setTimeout(r, this.opts.latencyMs))
      return { status: 200 }
    })
    if (this.seen.has(message.messageId)) this.duplicates++
    this.seen.add(message.messageId)
    this.sent++
    this.byStream[message.stream]++
    return { providerMessageId: `perf-${randomUUID()}` }
  }

  verifyWebhook = disabledTransport.verifyWebhook
  parseEvent = disabledTransport.parseEvent
  async confirmSubscription() {}
  async domainStatus(_tenantId: string, domain: string) {
    return { domain, dkim: 'verified' as const, verified: true, mailFrom: 'verified' as const }
  }
  async limits(): Promise<ProviderLimits> {
    return { perSecond: this.opts.perSecond, dailyQuota: null, sentLast24h: null, sendingEnabled: true }
  }
}
