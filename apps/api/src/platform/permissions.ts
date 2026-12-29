import { sql, type Selectable } from 'kysely'
import type { Contract, Operation } from './contract.js'
import type { Database, Db, Tx } from './db.js'
import type { Role, User } from './auth.js'
import type { IntegrationClientRecord } from './integration-clients.js'
import { problems } from './problem.js'
import { definePort } from './modules.js'
import { settingsChanged } from './settings-version.js'

export type RolePermissionsRow = Selectable<Database['platform.role_permissions']>

// Přepsaná oprávnění role, volitelně se zámkem řádku (ADR-139: tabulka schématu platform jen přes funkce platformy).
export async function readRolePermissions(db: Db | Tx, role: string, forUpdate = false): Promise<RolePermissionsRow | undefined> {
  let q = db.selectFrom('platform.role_permissions').selectAll().where('role', '=', role)
  if (forUpdate) q = q.forUpdate()
  return q.executeTakeFirst()
}

// Zápis nové sady oprávnění role s verzí a autorem změny. V téže transakci oznámí změnu nastavení,
// takže cache oprávnění zahodí po commitu všechny pody (ADR-136). Volající na zneplatnění nemůže zapomenout.
export async function writeRolePermissions(tx: Tx, e: { role: string; permissions: string[]; version: number; changedBy: string }): Promise<void> {
  const values = { permissions: e.permissions, version: e.version, changed_by: e.changedBy, changed_at: new Date() }
  await tx
    .insertInto('platform.role_permissions')
    .values({ role: e.role, ...values })
    .onConflict((oc) => oc.column('role').doUpdateSet(values))
    .execute()
  await settingsChanged(tx, 'permissions')
}

export type PermissionCatalog = Contract['permissions']

// Oprávnění rolí: výchozí přiřazení z katalogu v kontraktu, přepsané řádky z platform.role_permissions (ADR-56, ADR-62).
// V transakci čte stav včetně jejích vlastních zápisů, proto ho bez cache používá i evidence citlivých oprávnění (ADR-90).
// Oprávnění jen pro integrační klienty (x-client-only) role nikdy nedostane, ani z dříve uloženého řádku (ADR-252).
export async function loadRolePermissions(db: Db | Tx, catalog: PermissionCatalog): Promise<Map<string, Set<string>>> {
  const byRole = new Map<string, Set<string>>()
  for (const [perm, def] of catalog) {
    for (const role of def.roles) {
      if (!byRole.has(role)) byRole.set(role, new Set())
      byRole.get(role)!.add(perm)
    }
  }
  const rows = await db.selectFrom('platform.role_permissions').select(['role', 'permissions']).execute()
  for (const row of rows) byRole.set(row.role, new Set(row.permissions.filter((p) => catalog.has(p) && !catalog.get(p)!.clientOnly)))
  return byRole
}

export type DataScope = 'own' | 'team' | 'all'

// Výchozí rozsah dat podle role (ADR-104, návrh). Konfigurace, ne větvení v kódu. Posuzovatel smluv s rolí legal vidí
// jen vlastní záznamy, obchod a smlouvu jen přes výjimku člena fronty po dobu kontroly (ADR-99, ADR-174).
export const DEFAULT_DATA_SCOPE: Record<Role, DataScope> = {
  admin: 'all',
  service: 'all',
  readonly: 'all',
  bi: 'all',
  manager: 'team',
  sales: 'own',
  legal: 'own',
}

const SCOPE_ORDER: DataScope[] = ['own', 'team', 'all']

// kind client je integrační klient z registru (ADR-214). Rozsah dat se počítá vůči scopeUserId, u uživatele je to on sám,
// u klienta jeho vlastník. Bez kind jde o uživatele.
export type Principal = User & {
  permissions: Set<string>
  scope: DataScope
  has(permission: string): boolean
  kind?: 'user' | 'client'
  scopeUserId?: string
  integrationClient?: IntegrationClientRecord
}

export class PermissionService {
  private cache: { at: number; byRole: Map<string, Set<string>> } | null = null
  // Generace cache. Načtení, které začalo před zneplatněním, výsledek do cache neuloží,
  // jinak by souběžný požadavek vrátil do cache stav z doby před změnou (ADR-136).
  private generation = 0

  constructor(
    private readonly db: Db,
    private readonly contract: Contract,
    private readonly cacheSeconds: number,
    private readonly scopes: Record<Role, DataScope> = DEFAULT_DATA_SCOPE,
  ) {}

  // Oprávnění rolí s cache podu (ADR-136).
  private async byRole(): Promise<Map<string, Set<string>>> {
    const now = Date.now()
    if (this.cache && now - this.cache.at < this.cacheSeconds * 1000) return this.cache.byRole
    const generation = this.generation
    const byRole = await loadRolePermissions(this.db, this.contract.permissions)
    if (generation === this.generation) this.cache = { at: now, byRole }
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

  // Zahodí cache. Volá ji jen posluchač změn nastavení po commitu změny (ADR-136).
  invalidate() {
    this.generation += 1
    this.cache = null
  }

  async principal(user: User): Promise<Principal> {
    const byRole = await this.byRole()
    const permissions = new Set<string>()
    for (const role of user.roles) for (const p of byRole.get(role) ?? []) permissions.add(p)
    const scope = user.roles
      .map((r) => this.scopes[r])
      .reduce<DataScope>((best, s) => (SCOPE_ORDER.indexOf(s) > SCOPE_ORDER.indexOf(best) ? s : best), 'own')
    return { ...user, permissions, scope, has: (p) => permissions.has(p), kind: 'user', scopeUserId: user.id }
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

// Port platformy (ADR-139): id uživatelů, kteří s daným uživatelem k danému dni sdílejí tým podle platných
// organizačních přiřazení (ADR-58, ADR-104). Implementuje modul org.
export type TeamMembership = (db: Db | Tx, userId: string, today: string) => Promise<string[]>
export const teamMembershipPort = definePort<TeamMembership>('platform', 'team_membership')

// Vlastníci, jejichž záznamy uživatel vidí. Null znamená bez omezení (ADR-28, ADR-104). Moduly ho berou z kontextu požadavku.
export async function visibleOwners(db: Db | Tx, principal: Principal, today: string, teamMembers: TeamMembership): Promise<string[] | null> {
  if (principal.scope === 'all') return null
  const base = principal.scopeUserId ?? principal.id
  if (principal.scope === 'own') return [base]
  return [...new Set([base, ...(await teamMembers(db, base, today))])]
}

// Záznam s daným vlastníkem je v rozsahu dat uživatele. Lead bez vlastníka vidí každý s oprávněním ke čtení (ADR-104).
// Navázat záznam na jiný smí uživatel jen v rozsahu dat, mimo něj odpověď nerozliší neexistující záznam (ADR-127).
export async function ownerInScope(ctx: { visibleOwners(): Promise<string[] | null> }, ownerId: string | null): Promise<boolean> {
  if (ownerId === null) return true
  const owners = await ctx.visibleOwners()
  return owners === null || owners.includes(ownerId)
}
