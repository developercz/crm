import { randomUUID } from 'node:crypto'
import type { Db } from './db.js'
import type { Contract } from './contract.js'
import type { PermissionService, Principal } from './permissions.js'
import type { EventWriter } from './events.js'
import type { Role } from './auth.js'
import { writeAudit } from './audit.js'

type Seen = { key: string; at: number }

// Registr uživatelů podle posledního přihlášení (ADR-90). Zapisuje jen při změně nebo jednou za hodinu.
// Změna citlivých oprávnění publikuje user.sensitive_access_changed a zapíše audit.
export class UserRegistry {
  private readonly seen = new Map<string, Seen>()

  constructor(
    private readonly db: Db,
    private readonly contract: Contract,
    private readonly events: EventWriter,
  ) {}

  async touch(p: Principal) {
    const sensitive = [...p.permissions].filter((x) => this.contract.permissions.get(x)?.sensitive).sort()
    const key = JSON.stringify([p.roles.slice().sort(), p.displayName, p.email, sensitive])
    const cached = this.seen.get(p.id)
    if (cached && cached.key === key && Date.now() - cached.at < 3_600_000) return
    await this.db.transaction().execute(async (tx) => {
      const old = await tx.selectFrom('platform.users').selectAll().where('id', '=', p.id).forUpdate().executeTakeFirst()
      const gained = sensitive.filter((x) => !(old?.sensitive_permissions ?? []).includes(x))
      const lost = (old?.sensitive_permissions ?? []).filter((x) => !sensitive.includes(x))
      const version = (old?.version ?? 0) + (gained.length || lost.length ? 1 : 0) || 1
      await tx
        .insertInto('platform.users')
        .values({ id: p.id, display_name: p.displayName, email: p.email, roles: p.roles, sensitive_permissions: sensitive, active: true, version, last_seen_at: new Date() })
        .onConflict((oc) =>
          oc.column('id').doUpdateSet({ display_name: p.displayName, email: p.email, roles: p.roles, sensitive_permissions: sensitive, active: true, version, last_seen_at: new Date() }),
        )
        .execute()
      if (gained.length || lost.length) {
        await this.events.write(tx, {
          type: 'user.sensitive_access_changed',
          aggregateType: 'user',
          aggregateId: p.id,
          aggregateVersion: version,
          actor: { type: 'system', id: null },
          correlationId: randomUUID(),
          data: { user_id: p.id, gained, lost },
        })
        await writeAudit(tx, { actorType: 'system', actorId: null, action: 'user.sensitive_access_changed', entityType: 'user', entityId: p.id, changedFields: [...gained, ...lost] })
      }
    })
    this.seen.set(p.id, { key, at: Date.now() })
  }
}

export type KnownUser = { id: string; roles: Role[]; active: boolean; permissions: Set<string> }

// Oprávnění jiného uživatele podle rolí z posledního přihlášení. Neznámý uživatel nemá žádná.
export async function knownUser(db: Db, permissions: PermissionService, id: string): Promise<KnownUser | null> {
  const row = await db.selectFrom('platform.users').select(['id', 'roles', 'active', 'display_name', 'email']).where('id', '=', id).executeTakeFirst()
  if (!row) return null
  const p = await permissions.principal({ id: row.id, roles: row.roles as Role[], displayName: row.display_name, email: row.email })
  return { id: row.id, roles: row.roles as Role[], active: row.active, permissions: p.permissions }
}

// Aktivní uživatelé s rolí podle posledního přihlášení, pro fronty rolí (ADR-76, ADR-97).
export async function usersWithRole(db: Db, role: string): Promise<string[]> {
  const rows = await db.selectFrom('platform.users').select('id').where('active', '=', true).where('roles', '@>', [role] as never).execute()
  return rows.map((r) => r.id)
}
