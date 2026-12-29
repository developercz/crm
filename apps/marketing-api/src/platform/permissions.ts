import type { Contract, Operation } from './contract.js'
import { problems } from './problem.js'

// Oprávnění z rolí podle katalogu kontraktu, vyhodnocení fail-closed (ADR-94, ADR-242). Role, kterou katalog nezná, nedá nic.
export function permissionsFor(contract: Contract, roles: readonly string[]): string[] {
  const out: string[] = []
  for (const [name, spec] of contract.permissions) if (spec.roles.some((r) => roles.includes(r))) out.push(name)
  return out.sort()
}

export function authorize(contract: Contract, op: Operation, permissions: readonly string[]): void {
  if (op.process !== 'api') throw new Error(`Operace ${op.operationId} není operací přihlášených`)
  if (op.requiredPermissions.length === 0) {
    if (!contract.authenticatedOnly.has(op.operationId)) throw problems.forbidden([])
    return
  }
  const missing = op.requiredPermissions.filter((p) => !permissions.includes(p))
  if (missing.length) throw problems.forbidden(missing)
}
