import type { ProcessDefinition, User } from '../../api/types'

type Stage = Pick<ProcessDefinition['stages'][number], 'assignee_role'>

// Práce z fronty role vyžaduje obě oprávnění, crm:processes:queue je citlivé (ADR-175).
export const QUEUE_PERMISSIONS = ['crm:processes:write', 'crm:processes:queue'] as const

// Je uživatel členem fronty role? Stejné pravidlo jako queueMember v API.
export function queueMember(user: Pick<User, 'roles' | 'permissions'>, role: string | null | undefined): boolean {
  return !!role && !!user.roles?.includes(role as never) && QUEUE_PERMISSIONS.every((p) => user.permissions?.includes(p))
}

// Role, jejichž držitel smí řešit fázi (resolverRolesFor v API, ADR-175). Fáze s frontou role připouští jen tuto roli,
// jinak platí resolver_roles definice. Null znamená bez omezení rolí.
export function resolverRoles(def: Pick<ProcessDefinition, 'resolver_roles'>, stage: Stage | undefined): string[] | null {
  if (stage?.assignee_role) return [stage.assignee_role]
  return def.resolver_roles?.length ? def.resolver_roles : null
}

// Koho nabídnout jako řešitele fáze: aktivní držitel crm:processes:write s povolenou rolí, nikdy vlastník záznamu (ADR-97).
// Seznam uživatelů obsahuje jen aktivní uživatele (ADR-138). Konečné rozhodnutí má API.
export function resolverCandidates(users: User[], def: Pick<ProcessDefinition, 'resolver_roles'> | undefined, stage: Stage | undefined, excluded: ReadonlySet<string>): User[] {
  if (!def) return []
  const roles = resolverRoles(def, stage)
  return users.filter((u) => !excluded.has(u.id) && !!u.permissions?.includes('crm:processes:write') && (!roles || !!u.roles?.some((r) => roles.includes(r))))
}
