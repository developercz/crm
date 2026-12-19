import type { Contract } from './contract.js'
import type { Db, Tx } from './db.js'
import { definePort } from './modules.js'

// Port platformy (ADR-139): uložené hodnoty politik firmy bez výchozích hodnot, ty doplní platforma z kontraktu. Implementuje modul settings.
export type PolicyStore = (db: Db | Tx) => Promise<Record<string, unknown>>
export const policyStorePort = definePort<PolicyStore>('platform', 'policy_store')

export type PolicyReader = {
  get<T = unknown>(key: string): Promise<T>
  today(): Promise<string>
  invalidate(): void
}

function base(contract: Contract, stored: () => Promise<Record<string, unknown>>): PolicyReader {
  const reader: PolicyReader = {
    async get<T>(key: string) {
      const values = await stored()
      return (key in values ? values[key] : contract.policyDefault(key)) as T
    },
    // Dnešní den v pásmu firmy pro denní lhůty a platnost přiřazení (ADR-69).
    async today() {
      const timeZone = await reader.get<string>('company_timezone')
      return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
    },
    invalidate() {},
  }
  return reader
}

// Jen výchozí hodnoty z kontraktu, pro nástroje bez databáze.
export function contractPolicies(contract: Contract): PolicyReader {
  return base(contract, async () => ({}))
}

// Politiky z /v1/settings/policies s cache. Cache zahazuje posluchač změn nastavení po commitu změny (ADR-136),
// doba platnosti cacheSeconds, výchozí 60 s, zůstává jen jako pojistka (ADR-62).
export function storedPolicies(contract: Contract, db: Db, store: PolicyStore, cacheSeconds = 60): PolicyReader {
  let cache: { at: number; values: Record<string, unknown> } | null = null
  // Načtení, které začalo před zneplatněním, výsledek do cache neuloží (stejně jako u oprávnění).
  let generation = 0
  const stored = async () => {
    if (cache && Date.now() - cache.at < cacheSeconds * 1000) return cache.values
    const started = generation
    const at = Date.now()
    const values = await store(db)
    if (started === generation) cache = { at, values }
    return values
  }
  const reader = base(contract, stored)
  reader.invalidate = () => {
    generation += 1
    cache = null
  }
  return reader
}
