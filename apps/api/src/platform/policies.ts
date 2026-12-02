import type { Contract } from './contract.js'
import type { Db } from './db.js'

export type PolicyReader = {
  get<T = unknown>(key: string): Promise<T>
  today(): Promise<string>
  locales(): Promise<string[]>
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
    // Registrované jazyky. Do zavedení /v1/settings/locales jen výchozí jazyk z kontraktu (ADR-96).
    async locales() {
      return [contract.policyDefault('default_locale') as string]
    },
    invalidate() {},
  }
  return reader
}

// Jen výchozí hodnoty z kontraktu, pro nástroje bez databáze.
export function contractPolicies(contract: Contract): PolicyReader {
  return base(contract, async () => ({}))
}

// Politiky z /v1/settings/policies s cache. Změna se projeví do cacheSeconds, výchozí je 60 s (ADR-62).
export function storedPolicies(contract: Contract, db: Db, cacheSeconds = 60): PolicyReader {
  let cache: { at: number; values: Record<string, unknown> } | null = null
  const stored = async () => {
    if (cache && Date.now() - cache.at < cacheSeconds * 1000) return cache.values
    const row = await db.selectFrom('settings.policies').select('values').where('id', '=', 1).executeTakeFirst()
    cache = { at: Date.now(), values: (row?.values ?? {}) as Record<string, unknown> }
    return cache.values
  }
  const reader = base(contract, stored)
  reader.invalidate = () => {
    cache = null
  }
  return reader
}
