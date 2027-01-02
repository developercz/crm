import type { RateWindow, ReportedCapacity, SystemLimits } from '@crm/outbound-gateway'
import type { OutboundSystem } from '../../platform/outbound.js'

// Rychlost odesílání a rezerva transakčních zpráv po tenantech pro bránu odchozích volání (ADR-276). Dispečer je před
// každým průchodem tenanta nastaví z limitů účtu poskytovatele a z politik tenanta, brána je čte při rozhodnutí.
// Bez nastavení platí nejopatrnější hodnoty: jedna zpráva za sekundu a polovina rychlosti vyhrazená transakčním zprávám.
export class SendRates {
  private readonly perSecond = new Map<string, number>()
  private readonly reserve = new Map<string, number>()

  set(tenantId: string, perSecond: number, reservePercent: number) {
    this.perSecond.set(tenantId, Math.max(1, Math.floor(perSecond)))
    this.reserve.set(tenantId, reservePercent)
  }

  rateOf(tenantId: string): number {
    return this.perSecond.get(tenantId) ?? 1
  }

  reserveOf(tenantId: string): number {
    return this.reserve.get(tenantId) ?? 50
  }
}

// Katalog limitů systémů Marketingu (ADR-163 bod 2, ADR-273). SES: rychlost účtu z GetAccount (SendQuota.MaxSendRate)
// snížená politikou delivery_max_send_rate_per_second, docs.aws.amazon.com/ses/latest/dg/manage-sending-quotas.html.
// SNS volá jen stažení certifikátu podpisu a potvrzení odběru, malý limit chrání před zahlcením z podvržených zpráv.
export function outboundLimits(rates: SendRates): Record<OutboundSystem, SystemLimits> {
  return {
    ses: { rates: (scope: string): RateWindow[] => [{ limit: rates.rateOf(scope), windowSeconds: 1 }], concurrency: null, source: 'https://docs.aws.amazon.com/ses/latest/dg/manage-sending-quotas.html' },
    ses_admin: { rates: [{ limit: 1, windowSeconds: 1 }], concurrency: 2, source: 'https://docs.aws.amazon.com/ses/latest/dg/quotas.html' },
    sns: { rates: [{ limit: 20, windowSeconds: 60 }], concurrency: 4, source: 'https://docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message.html' },
    // Veřejné API CRM (ADR-216, ADR-324). Limit určuje bucket integračního klienta marketing v CRM, Marketing ho nezná
    // předem a řídí se odpověďmi: Retry-After u 429 a 503 jako sdílené čekání pro všechny pody a hlavičky RateLimit,
    // podle kterých bulk počká na další token, když CRM hlásí vyčerpanou kvótu. Souběh je omezený, aby worker
    // s více pody nezahltil CRM najednou.
    crm: { rates: [], concurrency: 4, source: 'docs/integrace/README.md (ADR-216, RateLimit-Policy a RateLimit podle httpapi-ratelimit-headers-12)', reported: crmRateLimit },
  }
}

// Kvóta z hlaviček CRM: RateLimit-Policy "integration";q=<kapacita>;w=<doba plného doplnění> a RateLimit
// "integration";a=<dostupná kvóta>;w=<sekundy>. Při vyčerpané kvótě vrátí čekání na jeden token, brána ho zapíše jako
// sdílené čekání bulk (ADR-324). Neplatné nebo chybějící hlavičky nic nevrací.
export function crmRateLimit(headers: Headers): ReportedCapacity | null {
  const param = (value: string | null, name: string) => {
    const m = value ? new RegExp(`(?:^|;)\\s*${name}=(\\d+)`).exec(value) : null
    return m ? Number(m[1]) : null
  }
  const policy = headers.get('ratelimit-policy')
  const state = headers.get('ratelimit')
  const q = param(policy, 'q')
  const w = param(policy, 'w')
  const a = param(state, 'a')
  if (q === null || w === null || a === null || q <= 0) return null
  return { remaining: a, max: q, windowMs: a > 0 ? 0 : Math.max(1, Math.ceil((w * 1000) / q)) }
}
