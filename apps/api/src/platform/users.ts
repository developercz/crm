import { randomUUID } from 'node:crypto'
import { sql, type RawBuilder, type Selectable } from 'kysely'
import type { Database, Db, Tx } from './db.js'
import type { Contract } from './contract.js'
import type { PermissionService, Principal } from './permissions.js'
import type { EventWriter } from './events.js'
import type { Role } from './auth.js'
import { writeAudit } from './audit.js'
import { msg, problems } from './problem.js'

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
        // Stav active při konfliktu nemění. Spravuje ho jen úloha platform.user_status_sync podle Keycloaku,
        // takže přihlášení s platným tokenem neaktivního uživatele nevrátí do stavu aktivní (ADR-138).
        .onConflict((oc) =>
          oc.column('id').doUpdateSet({ display_name: p.displayName, email: p.email, roles: p.roles, sensitive_permissions: sensitive, version, last_seen_at: new Date() }),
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
export async function knownUser(db: Db | Tx, permissions: Pick<PermissionService, 'principal'>, id: string): Promise<KnownUser | null> {
  const row = await db.selectFrom('platform.users').select(['id', 'roles', 'active', 'display_name', 'email']).where('id', '=', id).executeTakeFirst()
  if (!row) return null
  const p = await permissions.principal({ id: row.id, roles: row.roles as Role[], displayName: row.display_name, email: row.email, clientId: null })
  return { id: row.id, roles: row.roles as Role[], active: row.active, permissions: p.permissions }
}

// Aktivní uživatelé s rolí podle posledního přihlášení, pro fronty rolí (ADR-76, ADR-97).
export async function usersWithRole(db: Db | Tx, role: string): Promise<string[]> {
  // Pole se předá jedním parametrem šablony sql. Kysely by pole v where rozvinul na seznam hodnot a Postgres by ho odmítl.
  const rows = await db.selectFrom('platform.users').select('id').where('active', '=', true).where(sql<boolean>`roles @> ${[role]}::text[]`).execute()
  return rows.map((r) => r.id)
}

// ---------- ověření vlastníka a řešitele (ADR-138) ----------

export type UserField = { field: string; id: string }

// Zápis owner_id nebo assignee_id smí odkazovat jen na známého aktivního uživatele, jinak 422 u každého takového pole.
// Známý znamená přihlášený aspoň jednou, tedy v registru. Jeden dotaz pro všechna pole.
export async function requireActiveUsers(db: Db | Tx, fields: UserField[]): Promise<void> {
  if (!fields.length) return
  const ids = [...new Set(fields.map((f) => f.id))]
  const rows = await db.selectFrom('platform.users').select('id').where('id', 'in', ids).where('active', '=', true).execute()
  const active = new Set(rows.map((r) => r.id))
  const errors = fields.filter((f) => !active.has(f.id)).map((f) => ({ field: f.field, message: msg('api.platform.uzivatel_neni_aktivni') }))
  if (errors.length) throw problems.validation(errors)
}

// Id neaktivních uživatelů pro frontu záznamů k přeřazení (ADR-150). Registr má nejvýš stovky řádků.
export async function inactiveUserIds(db: Db | Tx): Promise<string[]> {
  return (await db.selectFrom('platform.users').select('id').where('active', '=', false).execute()).map((r) => r.id)
}

// Podmínka filtru owner_inactive seznamů záznamů (ADR-150). true vrací záznamy, jejichž vlastník je neaktivní,
// false ostatní včetně záznamů bez vlastníka. column je sloupec vlastníka v tabulce modulu, modul čte jen své schéma.
export async function ownerInactiveCondition(db: Db | Tx, column: string, inactive: boolean): Promise<RawBuilder<boolean>> {
  const ids = await inactiveUserIds(db)
  if (inactive) return sql<boolean>`coalesce(${sql.ref(column)} = ANY(${ids}::uuid[]), false)`
  return sql<boolean>`coalesce(${sql.ref(column)} <> ALL(${ids}::uuid[]), true)`
}

// ---------- preference a seznam uživatelů pro moduly (ADR-139) ----------

export type UserPreferencesRow = Selectable<Database['platform.user_preferences']>

// Preference uživatele, volitelně se zámkem řádku.
export async function readUserPreferences(db: Db | Tx, userId: string, forUpdate = false): Promise<UserPreferencesRow | undefined> {
  let q = db.selectFrom('platform.user_preferences').selectAll().where('user_id', '=', userId)
  if (forUpdate) q = q.forUpdate()
  return q.executeTakeFirst()
}

// Zápis zvoleného jazyka uživatele s novou verzí. Null znamená výchozí jazyk firmy.
export async function writeUserLocale(tx: Tx, userId: string, locale: string | null, version: number): Promise<void> {
  await tx
    .insertInto('platform.user_preferences')
    .values({ user_id: userId, locale, version, updated_at: new Date() })
    .onConflict((oc) => oc.column('user_id').doUpdateSet({ locale, version, updated_at: new Date() }))
    .execute()
}

// Zvolené jazyky všech uživatelů podle id.
export async function userLocales(db: Db | Tx): Promise<Map<string, string | null>> {
  return new Map((await db.selectFrom('platform.user_preferences').select(['user_id', 'locale']).execute()).map((p) => [p.user_id, p.locale]))
}

export type ActiveUser = { id: string; display_name: string; email: string | null; roles: string[] }

// Aktivní uživatelé z registru posledního přihlášení, seřazení podle jména a id.
export async function activeUsers(db: Db | Tx): Promise<ActiveUser[]> {
  return db.selectFrom('platform.users').select(['id', 'display_name', 'email', 'roles']).where('active', '=', true).orderBy('display_name').orderBy('id').execute()
}
