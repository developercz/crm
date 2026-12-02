import type { Contract } from './contract.js'

export type PolicyReader = {
  get<T = unknown>(key: string): Promise<T>
  today(): Promise<string>
}

// Politiky čtené aktuálně (x-policy-evaluation current, ADR-74). Zatím výchozí hodnoty z kontraktu,
// uložené hodnoty z /v1/settings/policies doplní modul nastavení bez změny volajících.
export function contractPolicies(contract: Contract): PolicyReader {
  const reader: PolicyReader = {
    async get<T>(key: string) {
      return contract.policyDefault(key) as T
    },
    // Dnešní den v pásmu firmy pro denní lhůty a platnost přiřazení (ADR-69).
    async today() {
      const timeZone = await reader.get<string>('company_timezone')
      return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
    },
  }
  return reader
}
