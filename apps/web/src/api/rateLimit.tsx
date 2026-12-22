import { createContext, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import { ApiError } from './client'

// Čekání po odpovědi 429 sdílené celou aplikací (ADR-163). Akce zůstanou zakázané do konce Retry-After, aby uživatel
// neposílal požadavky, které server stejně odmítne. Zápisy se automaticky neopakují.
export class RateLimitState {
  private until = 0
  private readonly listeners = new Set<() => void>()

  constructor(private readonly now: () => number = Date.now) {}

  note(seconds: number) {
    const until = this.now() + seconds * 1000
    if (until <= this.until) return
    this.until = until
    for (const l of this.listeners) l()
  }

  // Zbývající celé sekundy čekání, 0 když se nečeká.
  remaining(): number {
    return Math.max(0, Math.ceil((this.until - this.now()) / 1000))
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => void this.listeners.delete(listener)
  }

  get version() {
    return this.until
  }
}

// Zaznamená čekání z chyby 429 s Retry-After. Volá ho cache dotazů a změn, takže stačí jedno místo pro celou aplikaci.
export function noteRateLimit(state: RateLimitState, error: unknown) {
  if (error instanceof ApiError && error.status === 429 && error.retryAfter !== null) state.note(error.retryAfter)
}

const RateLimitContext = createContext<RateLimitState | null>(null)

export function RateLimitProvider({ state, children }: { state: RateLimitState; children: ReactNode }) {
  return <RateLimitContext.Provider value={state}>{children}</RateLimitContext.Provider>
}

const noop = () => () => {}

// Zbývající sekundy čekání, každou sekundu se překreslí, dokud čekání neskončí. Mimo poskytovatele vždy 0.
export function useRateLimitWait(): number {
  const state = useContext(RateLimitContext)
  useSyncExternalStore(state?.subscribe ?? noop, () => state?.version ?? 0)
  const [, tick] = useState(0)
  const remaining = state?.remaining() ?? 0
  useEffect(() => {
    if (remaining <= 0) return
    const timer = setTimeout(() => tick((n) => n + 1), 1000)
    return () => clearTimeout(timer)
  }, [remaining, tick])
  return remaining
}
