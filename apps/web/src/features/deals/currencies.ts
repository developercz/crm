import { useLegalEntities, usePolicies } from '../../api/hooks'
import { POLICIES } from '../../api/catalog'

// Měny nové částky obchodu z politiky allowed_currencies v jejím pořadí (ADR-181). Výchozí měna nového obchodu je měna
// výchozího právního subjektu, pokud je povolená, jinak první měna politiky. Dokud se politika nenačte, platí výchozí
// hodnota z kontraktu, aby formulář neměl prázdný výběr.
const DEFAULT_CURRENCIES = (POLICIES.find((p) => p.key === 'allowed_currencies')?.default ?? []) as string[]

export function useDealCurrencies(): { allowed: string[]; defaultCurrency: string } {
  const policies = usePolicies()
  const entities = useLegalEntities()
  const value = policies.data?.values.allowed_currencies
  const allowed = Array.isArray(value) && value.length ? value.map(String) : DEFAULT_CURRENCIES
  const entityCurrency = entities.data?.items.find((e) => e.is_default)?.currency
  return { allowed, defaultCurrency: entityCurrency && allowed.includes(entityCurrency) ? entityCurrency : allowed[0]! }
}

// Nabídka měn pro pole částky. Uložená měna, kterou admin z politiky odebral, zůstává v nabídce, aby formulář ukázal
// skutečnou hodnotu. Novou částku v ní API odmítne, změna nepůsobí zpětně.
export function currencyOptions(allowed: string[], current?: string): { id: string; allowed: boolean }[] {
  const options = allowed.map((id) => ({ id, allowed: true }))
  return current && !allowed.includes(current) ? [{ id: current, allowed: false }, ...options] : options
}
