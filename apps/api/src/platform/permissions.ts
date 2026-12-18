import { sql, type Selectable } from 'kysely'
import type { Contract, Operation } from './contract.js'
import type { Database, Db, Tx } from './db.js'
import type { Role, User } from './auth.js'
import { problems } from './problem.js'

export type RolePermissionsRow = Selectable<Database['platform.role_permissions']>

// Přepsaná oprávnění role, volitelně se zámkem řádku (ADR-139: tabulka schématu platform jen přes funkce platformy).
export async function readRolePermissions(db: Db | Tx, role: string, forUpdate = false): Promise<RolePermissionsRow | undefined> {
  let q = db.selectFrom('platform.role_permissions').selectAll().where('role', '=', role)
  if (forUpdate) q = q.forUpdate()
  return q.executeTakeFirst()
}

// Zápis nové sady oprávnění role s verzí a autorem změny.
export async function writeRolePermissions(tx: Tx, e: { role: string; permissions: string[]; version: number; changedBy: string }): Promise<void> {
  const values = { permissions: e.permissions, version: e.version, changed_by: e.changedBy, changed_at: new Date() }
  await tx
    .insertInto('platform.role_permissions')
    .values({ role: e.role, ...values })
    .onConflict((oc) => oc.column('role').doUpdateSet(values))
    .execute()
}

export type DataScope = 'own' | 'team' | 'all'

// Výchozí rozsah dat podle role (ADR-104, návrh). Konfigurace, ne větvení v kódu.
export const DEFAULT_DATA_SCOPE: Record<Role, DataScope> = {
  admin: 'all',
  service: 'all',
  readonly: 'all',
  bi: 'all',
  manager: 'team',
  sales: 'own',
}

const SCOPE_ORDER: DataScope[] = ['own', 'team', 'all']

export type Principal = User & {
  permissions: Set<string>
  scope: DataScope
  has(permission: string): boolean
}

export class PermissionService {
  private cache: { at: number; byRole: Map<string, Set<string>> } | null = null

  constructor(
    private readonly db: Db,
    private readonly contract: Contract,
    private readonly cacheSeconds: number,
    private readonly scopes: Record<Role, DataScope> = DEFAULT_DATA_SCOPE,
  ) {}

  // Výchozí přiřazení z katalogu v kontraktu, přepsané řádky z platform.role_permissions (ADR-56, ADR-62).
  private async byRole(): Promise<Map<string, Set<string>>> {
    const now = Date.now()
    if (this.cache && now - this.cache.at < this.cacheSeconds * 1000) return this.cache.byRole
    const byRole = new Map<string, Set<string>>()
    for (const [perm, def] of this.contract.permissions) {
      for (const role of def.roles) {
        if (!byRole.has(role)) byRole.set(role, new Set())
        byRole.get(role)!.add(perm)
      }
    }
    const rows = await this.db.selectFrom('platform.role_permissions').select(['role', 'permissions']).execute()
    for (const row of rows) byRole.set(row.role, new Set(row.permissions.filter((p) => this.contract.permissions.has(p))))
    this.cache = { at: now, byRole }
    return byRole
  }

  // Má role oprávnění podle aktuálního přiřazení? Používá se u front rolí a pravidel (ADR-76).
  async roleHas(role: string, permission: string): Promise<boolean> {
    return (await this.byRole()).get(role)?.has(permission) ?? false
  }

  // Aktivní uživatelé, jejichž role z posledního přihlášení mají oprávnění (ADR-90), například příjemci upozornění (ADR-122).
  async usersWith(permission: string): Promise<string[]> {
    const roles = [...(await this.byRole())].filter(([, perms]) => perms.has(permission)).map(([role]) => role)
    if (!roles.length) return []
    const rows = await this.db.selectFrom('platform.users').select('id').where('active', '=', true).where(sql<boolean>`roles && ${roles}::text[]`).execute()
    return rows.map((r) => r.id)
  }

  invalidate() {
    this.cache = null
  }

  async principal(user: User): Promise<Principal> {
    const byRole = await this.byRole()
    const permissions = new Set<string>()
    for (const role of user.roles) for (const p of byRole.get(role) ?? []) permissions.add(p)
    const scope = user.roles
      .map((r) => this.scopes[r])
      .reduce<DataScope>((best, s) => (SCOPE_ORDER.indexOf(s) > SCOPE_ORDER.indexOf(best) ? s : best), 'own')
    return { ...user, permissions, scope, has: (p) => permissions.has(p) }
  }

  // Vyhodnocení fail-closed (ADR-94). Chybějící oprávnění vrací 403.
  authorize(op: Operation, principal: Principal) {
    const missing = op.requiredPermissions.filter((p) => !principal.has(p))
    if (missing.length) throw problems.forbidden(missing)
    if (op.anyPermissions && !op.anyPermissions.some((p) => principal.has(p))) {
      throw problems.forbidden(op.anyPermissions)
    }
  }
}

// Vlastníci, jejichž záznamy uživatel vidí. Null znamená bez omezení (ADR-28, ADR-104).
export async function visibleOwners(db: Db, principal: Principal, today: string): Promise<string[] | null> {
  if (principal.scope === 'all') return null
  if (principal.scope === 'own') return [principal.id]
  const rows = await sql<{ user_id: string }>`
    SELECT DISTINCT m.user_id FROM org.assignments me
    JOIN org.assignments m ON m.team_id = me.team_id
    WHERE me.user_id = ${principal.id} AND me.team_id IS NOT NULL
      AND me.valid_from <= ${today}::date AND (me.valid_to IS NULL OR me.valid_to >= ${today}::date)
      AND m.valid_from <= ${today}::date AND (m.valid_to IS NULL OR m.valid_to >= ${today}::date)`.execute(db)
  return [...new Set([principal.id, ...rows.rows.map((r) => r.user_id)])]
}

// Záznam s daným vlastníkem je v rozsahu dat uživatele. Lead bez vlastníka vidí každý s oprávněním ke čtení (ADR-104).
// Navázat záznam na jiný smí uživatel jen v rozsahu dat, mimo něj odpověď nerozliší neexistující záznam (ADR-127).
export async function ownerInScope(ctx: { db: Db; principal: Principal; policies: { today(): Promise<string> } }, ownerId: string | null): Promise<boolean> {
  if (ownerId === null) return true
  const owners = await visibleOwners(ctx.db, ctx.principal, await ctx.policies.today())
  return owners === null || owners.includes(ownerId)
}
