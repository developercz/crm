// Token bucket a port úložiště kvót (ADR-163). Rozhodnutí dělá úložiště sdílené všemi pody (Valkey se skriptem Lua
// v aplikaci), balíček definuje jen port a lokální zálohu v paměti podu se stejným algoritmem. Klíče skládá aplikace
// a nesou jen identifikátory systému, rozsahu nebo uživatele, nikdy osobní údaj (ADR-142).

export type Pool = 'realtime' | 'bulk'
export const POOLS: readonly Pool[] = ['realtime', 'bulk']

// Bucket jednoho rozhodnutí: kapacita (nárazová rezerva) a doplňování za sekundu.
export type BucketSpec = { key: string; capacity: number; perSecond: number }
// Výsledek odebrání: povoleno, zbývající tokeny prvního bucketu a čekání do dostupnosti ceny v milisekundách.
export type TakeResult = { allowed: boolean; remaining: number; waitMs: number }

// Port sdíleného úložiště kvót. Každá metoda vrací null, když úložiště nejde použít (výpadek, otevřený jistič), a brána
// pak rozhodne podle poolu: realtime lokálním bucketem, bulk odložením (ADR-163 bod 4).
export interface QuotaStore {
  // Odebere cenu ze všech bucketů, nebo z žádného. untilKeys jsou klíče sdíleného čekání, které rozhodnutí respektuje.
  take(buckets: BucketSpec[], cost: number, untilKeys?: string[]): Promise<TakeResult | null>
  // Prodlouží sdílené čekání o ms, nikdy ho nezkrátí. Vrací zbývající čekání v ms.
  extendUntil(key: string, ms: number): Promise<number | null>
  semaphoreAcquire(key: string, limit: number, holder: string, leaseMs: number): Promise<{ acquired: boolean; waitMs: number } | null>
  semaphoreRelease(key: string, holder: string): Promise<void>
}

// Lokální token bucket v paměti podu se stejným algoritmem jako skript úložiště. Použije se při výpadku úložiště
// a ve vývoji bez něj. Efektivní limit je pak nejvýš počet podů krát limit.
export class LocalBuckets {
  private readonly buckets = new Map<string, { tokens: number; ts: number; full: number }>()
  private readonly until = new Map<string, number>()

  constructor(private readonly now: () => number = Date.now) {}

  take(buckets: BucketSpec[], cost: number, untilKeys: string[] = []): TakeResult {
    const now = this.now()
    let wait = 0
    for (const k of untilKeys) wait = Math.max(wait, (this.until.get(k) ?? 0) - now)
    const state = buckets.map((b) => {
      if (cost > b.capacity) throw new Error(`Cena ${cost} je vyšší než kapacita bucketu`)
      const s = this.buckets.get(b.key)
      let tokens = s ? s.tokens + (Math.max(0, now - s.ts) * b.perSecond) / 1000 : b.capacity
      tokens = Math.min(tokens, b.capacity)
      if (tokens < cost) wait = Math.max(wait, Math.ceil(((cost - tokens) * 1000) / b.perSecond))
      return { b, tokens }
    })
    const allowed = wait <= 0
    for (const s of state) {
      const tokens = allowed ? s.tokens - cost : s.tokens
      this.buckets.set(s.b.key, { tokens, ts: now, full: now + Math.ceil(((s.b.capacity - tokens) * 1000) / s.b.perSecond) })
    }
    if (this.buckets.size > 10_000) this.sweep(now)
    return { allowed, remaining: state.length ? Math.floor(state[0]!.tokens - (allowed ? cost : 0)) : 0, waitMs: allowed ? 0 : wait }
  }

  extendUntil(key: string, ms: number): number {
    const now = this.now()
    const target = now + Math.max(1, Math.ceil(ms))
    const cur = this.until.get(key) ?? 0
    if (target > cur) this.until.set(key, target)
    return Math.max(target, cur) - now
  }

  // Plný bucket se rovná chybějícímu, proto se plně doplněné buckety a prošlá čekání zahodí.
  private sweep(now: number) {
    for (const [k, v] of this.buckets) if (v.full <= now) this.buckets.delete(k)
    for (const [k, v] of this.until) if (v <= now) this.until.delete(k)
  }
}
