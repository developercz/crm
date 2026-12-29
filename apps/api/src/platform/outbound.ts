import { OutboundGateway as SharedGateway, type OutboundMetrics, type OutboundUsageSink, type SystemLimits } from '@crm/outbound-gateway'
import { KEY_PREFIX, type RedisQuotaStore } from './quota.js'
import { OUTBOUND_LIMITS, type OutboundSystem } from './outbound-limits.js'
import { problems } from './problem.js'
import type { PolicyReader } from './policies.js'

// Brána odchozích volání CRM (ADR-163) nad sdíleným balíčkem @crm/outbound-gateway (ADR-246). Jediné místo, kde moduly
// volají síť, architektonický test zakáže globální fetch v modulech. CRM dodává katalog limitů systémů, prefix klíčů
// v Redisu, politiky outbound_partner_reserve_percent a outbound_realtime_reserve_percent a chybu 503 upstream-throttled.
// Doručení webhooků jde jen přes send s transportem s ochranou proti SSRF z balíčku (ADR-218).

export { OutboundDeferred, retryAfterMs, REALTIME_MAX_WAIT_MS, type OutboundCall, type OutboundMetrics, type OutboundUsageSink } from '@crm/outbound-gateway'
import type { OutboundRequest as SharedOutboundRequest } from '@crm/outbound-gateway'

export type OutboundRequest = SharedOutboundRequest<OutboundSystem>

export type OutboundDeps = {
  store: RedisQuotaStore | null
  policies: Pick<PolicyReader, 'get'>
  metrics?: OutboundMetrics
  usage?: OutboundUsageSink
  // Nejvyšší počet podů API (maxReplicas HPA). Při výpadku Redisu dostane každý pod jen tento díl limitu realtime.
  maxReplicas: number
  realtimeMaxWaitMs?: number
  semaphoreLeaseMs?: number
  usageFlushMs?: number
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  now?: () => number
  fetch?: typeof fetch
  log?: (message: string, err?: unknown) => void
  // Náhrada katalogu limitů jen pro testy, aby šel limit vyčerpat malým počtem volání.
  limits?: Partial<Record<OutboundSystem, SystemLimits>>
}

export class OutboundGateway extends SharedGateway<OutboundSystem> {
  constructor(deps: OutboundDeps) {
    const { policies, limits, ...rest } = deps
    super({
      ...rest,
      limits: { ...OUTBOUND_LIMITS, ...limits } as Record<OutboundSystem, SystemLimits>,
      reserves: {
        partnerReservePercent: () => policies.get<number>('outbound_partner_reserve_percent'),
        realtimeReservePercent: () => policies.get<number>('outbound_realtime_reserve_percent'),
      },
      keyPrefix: KEY_PREFIX,
      throttled: (seconds) => problems.upstreamThrottled(seconds),
      sendOnly: ['webhook'],
    })
  }
}
