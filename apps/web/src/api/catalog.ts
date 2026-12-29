import catalog from './contract-catalog.json'

// Katalog z kontraktu, generuje ho gen:api spolu s typy (ADR-62, ADR-74, ADR-56, ADR-78).
export type PolicyMeta = {
  key: string
  type: 'boolean' | 'string' | 'integer' | 'array'
  enum?: string[]
  minimum?: number
  maximum?: number
  default: unknown
  evaluation: { mode: 'current' | 'snapshot'; process_types?: string[] }
}
export type PermissionMeta = { name: string; roles: string[]; sensitive: boolean; clientOnly: boolean }

export const POLICIES = catalog.policies as PolicyMeta[]
export const PERMISSIONS = catalog.permissions as PermissionMeta[]
// Oprávnění, která jde přiřadit rolím. Oprávnění jen pro integrační klienty správa rolí nenabízí (ADR-252).
export const ROLE_PERMISSIONS = PERMISSIONS.filter((p) => !p.clientOnly)
