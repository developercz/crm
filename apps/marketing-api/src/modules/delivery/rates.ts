import type { RateWindow, SystemLimits } from '@crm/outbound-gateway'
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
  }
}
