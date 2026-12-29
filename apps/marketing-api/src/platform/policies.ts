import type { Contract } from './contract.js'
import type { TenantTx } from './db.js'

// Politiky tenanta s výchozí hodnotou z kontraktu (CLAUDE.md). Čte se aktuální hodnota v transakci akce (x-policy-evaluation current).
export type PolicyReader = {
  get<T>(tx: TenantTx, key: string): Promise<T>
  all(tx: TenantTx): Promise<Record<string, unknown>>
}

export function policyReader(contract: Contract): PolicyReader {
  const defaults = contract.policyDefaults
  return {
    async get<T>(tx: TenantTx, key: string): Promise<T> {
      if (!(key in defaults)) throw new Error(`Neznámá politika ${key}`)
      const row = await tx.selectFrom('settings.policies').select('value').where('key', '=', key).executeTakeFirst()
      return (row ? row.value : defaults[key]) as T
    },
    async all(tx: TenantTx) {
      const rows = await tx.selectFrom('settings.policies').select(['key', 'value']).execute()
      const stored = Object.fromEntries(rows.filter((r) => r.key in defaults).map((r) => [r.key, r.value]))
      return { ...defaults, ...stored }
    },
  }
}
