import type { Schemas } from '../../api/client'

// Pravidla obrazovky Stav doručení (ADR-276 až ADR-279, ADR-291). Čisté funkce bez Reactu, testuje je test/delivery.test.tsx.

export type DeliveryStatus = Schemas['DeliveryStatus']
export type BulkState = DeliveryStatus['bulk']['state']

// Zobrazený stav proudu. Blokace po obnově ze zálohy (ADR-243) zastaví oba proudy bez ohledu na stav nahřívání.
export type StreamView = 'running' | 'active' | 'slowed' | 'paused' | 'blocked'

export function transactionalView(s: DeliveryStatus): StreamView {
  return s.sending_gate === 'blocked_restore' ? 'blocked' : 'running'
}

export function bulkView(s: DeliveryStatus): StreamView {
  return s.sending_gate === 'blocked_restore' ? 'blocked' : s.bulk.state
}

// Prahy reputace a minimální vzorek jsou politiky (ADR-278), DeliveryStatus je nenese. Bez oprávnění ke čtení politik je null.
export type Thresholds = { minSample: number; bounceSlow: number; bouncePause: number; complaintSlow: number; complaintPause: number; slowdownPercent: number }

const POLICY = {
  minSample: 'reputation_min_sample',
  bounceSlow: 'bulk_bounce_rate_slow_percent',
  bouncePause: 'bulk_bounce_rate_pause_percent',
  complaintSlow: 'bulk_complaint_rate_slow_percent',
  complaintPause: 'bulk_complaint_rate_pause_percent',
  slowdownPercent: 'warmup_slowdown_percent',
} as const

export function thresholdsOf(p: Schemas['Policies'] | undefined): Thresholds | null {
  if (!p) return null
  const out: Record<string, number> = {}
  for (const [k, policy] of Object.entries(POLICY)) {
    const v = (p.values as Record<string, unknown>)[policy] ?? (p.defaults as Record<string, unknown>)[policy]
    if (typeof v !== 'number') return null
    out[k] = v
  }
  return out as Thresholds
}

// Úroveň míry vůči prahům. Pod minimálním vzorkem míry stav nemění, proto se úroveň neurčuje (ADR-278 bod 2).
export type RateLevel = 'not_evaluated' | 'small_sample' | 'ok' | 'slow' | 'pause'

export function rateLevel(rate: number | null, sample: number, slow: number, pause: number, minSample: number): RateLevel {
  if (rate === null) return 'not_evaluated'
  if (sample < minSample) return 'small_sample'
  if (rate >= pause) return 'pause'
  if (rate >= slow) return 'slow'
  return 'ok'
}

// Spotřeba dnešního stropu jako podíl pro useI18n().percent. Bez stropu nahřívání se spotřeba nepočítá.
export function usageFraction(sentToday: number, dailyLimit: number | null): number | null {
  if (dailyLimit === null || dailyLimit <= 0) return null
  return sentToday / dailyLimit
}

// Akce s hromadným odesíláním podle stavu nahřívání. Obnovit jde jen zastavené odesílání a vrací stav slowed (ADR-278 bod 3).
export function bulkAction(state: BulkState): 'pause' | 'resume' {
  return state === 'paused' ? 'resume' : 'pause'
}

// Souběh: 412 znamená změnu verze stavu (jiný uživatel nebo vyhodnocení reputace), 409 obnovení nezastaveného odesílání.
// Obojí znamená, že uživatel jednal nad starým stavem, proto se data načtou znovu a akce se sama neopakuje (ADR-291).
export function isStale(status: number): boolean {
  return status === 409 || status === 412
}
