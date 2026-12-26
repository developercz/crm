import { randomUUID } from 'node:crypto'
import { sql, type RawBuilder, type Selectable } from 'kysely'
import type { Database, Db, Tx } from './db.js'
import type { Contract } from './contract.js'
import { loadRolePermissions, type PermissionCatalog, type PermissionService, type Principal } from './permissions.js'
import type { EventWriter } from './events.js'
import type { Role } from './auth.js'
import { writeAudit } from './audit.js'
import { msg, problems } from './problem.js'

type Seen = { key: string; at: number }

type Actor = { type: 'user'; id: string } | { type: 'system'; id: null }
type SensitiveChange = { userId: string; before: string[]; after: string[]; version: number; actor: Actor; correlationId: string }

// Citlivá oprávnění rolí podle katalogu v kontraktu, seřazená (ADR-78).
function sensitiveOf(roles: string[], byRole: Map<string, Set<string>>, catalog: PermissionCatalog): string[] {
  const all = new Set<string>()
  for (const role of roles) for (const p of byRole.get(role) ?? []) if (catalog.get(p)?.sensitive) all.add(p)
  return [...all].sort()
}

// Změna citlivých oprávnění uživatele (ADR-90): audit a user.sensitive_access_changed v transakci volajícího.
// Vrací nově získaná oprávnění, o jejich počet volající zvýší čítač sensitive_grants pro metriku alertu.
async function recordSensitiveChange(tx: Tx, events: EventWriter, c: SensitiveChange): Promise<string[]> {
  const gained = c.after.filter((x) => !c.before.includes(x))
  const lost = c.before.filter((x) => !c.after.includes(x))
  if (!gained.length && !lost.length) return []
  await events.write(tx, {
    type: 'user.sensitive_access_changed',
    aggregateType: 'user',
    aggregateId: c.userId,
    aggregateVersion: c.version,
    actor: c.actor,
    correlationId: c.correlationId,
    data: { user_id: c.userId, gained, lost },
  })
  await writeAudit(tx, { actorType: c.actor.type, actorId: c.actor.id, action: 'user.sensitive_access_changed', entityType: 'user', entityId: c.userId, changedFields: [...gained, ...lost], correlationId: c.correlationId })
  return gained
}

// Registr uživatelů podle posledního přihlášení (ADR-90). Zapisuje jen při změně nebo jednou za hodinu.
// Role z tokenu se porovnají s posledním známým stavem. Citlivá oprávnění se při zápisu počítají z oprávnění rolí
// čtených v transakci, ne z cache podu, takže zpožděné zneplatnění cache (ADR-136) nevyvolá falešnou změnu.
export class UserRegistry {
  private readonly seen = new Map<string, Seen>()

  constructor(
    private readonly db: Db,
    private readonly contract: Contract,
    private readonly events: EventWriter,
  ) {}

  async touch(p: Principal) {
    const cached = [...p.permissions].filter((x) => this.contract.permissions.get(x)?.sensitive).sort()
    const key = JSON.stringify([p.roles.slice().sort(), p.displayName, p.email, cached])
    const seen = this.seen.get(p.id)
    if (seen && seen.key === key && Date.now() - seen.at < 3_600_000) return
    await this.db.transaction().execute(async (tx) => {
      const old = await tx.selectFrom('platform.users').selectAll().where('id', '=', p.id).forUpdate().executeTakeFirst()
      const sensitive = sensitiveOf(p.roles, await loadRolePermissions(tx, this.contract.permissions), this.contract.permissions)
      const before = old?.sensitive_permissions ?? []
      const changed = sensitive.length !== before.length || sensitive.some((x) => !before.includes(x))
      const version = (old?.version ?? 0) + (changed ? 1 : 0) || 1
      const gained = await recordSensitiveChange(tx, this.events, { userId: p.id, before, after: sensitive, version, actor: { type: 'system', id: null }, correlationId: randomUUID() })
      await tx
        .insertInto('platform.users')
        .values({ id: p.id, display_name: p.displayName, email: p.email, roles: p.roles, sensitive_permissions: sensitive, sensitive_grants: gained.length, active: true, version, last_seen_at: new Date() })
        // Stav active při konfliktu nemění. Spravuje ho jen úloha platform.user_status_sync podle Keycloaku,
        // takže přihlášení s platným tokenem neaktivního uživatele nevrátí do stavu aktivní (ADR-138).
        .onConflict((oc) =>
          oc.column('id').doUpdateSet({
            display_name: p.displayName,
            email: p.email,
            roles: p.roles,
            sensitive_permissions: sensitive,
            sensitive_grants: sql<string>`platform.users.sensitive_grants + ${gained.length}`,
            version,
            last_seen_at: new Date(),
          }),
        )
        .execute()
    })
    this.seen.set(p.id, { key, at: Date.now() })
  }
}

// Po zápisu oprávnění role v téže transakci přepočte citlivá oprávnění všech známých uživatelů s touto rolí (ADR-90).
// Schválené přidělení citlivého oprávnění roli tak zapíše nového držitele hned, ne až při jeho dalším přihlášení.
// Řádky se zamykají podle id, stejně jako je zamyká touch, takže souběžné přihlášení počká a změnu nezapíše podruhé.
export async function syncRoleHolders(tx: Tx, catalog: PermissionCatalog, events: EventWriter, e: { role: string; actor: Actor; correlationId: string }): Promise<void> {
  const byRole = await loadRolePermissions(tx, catalog)
  const holders = await tx
    .selectFrom('platform.users')
    .select(['id', 'roles', 'sensitive_permissions', 'version'])
    .where(sql<boolean>`roles @> ${[e.role]}::text[]`)
    .orderBy('id')
    .forUpdate()
    .execute()
  for (const u of holders) {
    const after = sensitiveOf(u.roles, byRole, catalog)
    if (after.length === u.sensitive_permissions.length && after.every((x) => u.sensitive_permissions.includes(x))) continue
    const version = u.version + 1
    const gained = await recordSensitiveChange(tx, events, { userId: u.id, before: u.sensitive_permissions, after, version, actor: e.actor, correlationId: e.correlationId })
    await tx
      .updateTable('platform.users')
      .set({ sensitive_permissions: after, version, sensitive_grants: sql<string>`sensitive_grants + ${gained.length}` })
      .where('id', '=', u.id)
      .execute()
  }
}

// Celkový počet získaných citlivých oprávnění všech uživatelů pro metriku crm_sensitive_access_grants_total (ADR-90).
// Každý pod hlásí stejnou hodnotu z databáze. Štítky nemá, kdo a co získal je v auditu user.sensitive_access_changed.
export async function sensitiveGrantsTotal(db: Db | Tx): Promise<number> {
  const r = await db.selectFrom('platform.users').select(sql<string>`coalesce(sum(sensitive_grants), 0)`.as('n')).executeTakeFirst()
  return Number(r?.n ?? 0)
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

// Zápis časového pásma uživatele s novou verzí (ADR-178). Null znamená pásmo právního subjektu.
export async function writeUserTimeZone(tx: Tx, userId: string, timeZone: string | null, version: number): Promise<void> {
  await tx
    .insertInto('platform.user_preferences')
    .values({ user_id: userId, locale: null, time_zone: timeZone, version, updated_at: new Date() })
    .onConflict((oc) => oc.column('user_id').doUpdateSet({ time_zone: timeZone, version, updated_at: new Date() }))
    .execute()
}

// Zvolené časové pásmo uživatele, null bez volby (ADR-178). Výchozí pásmo ze subjektu doplní volající.
export async function userTimeZone(db: Db | Tx, userId: string): Promise<string | null> {
  const r = await db.selectFrom('platform.user_preferences').select('time_zone').where('user_id', '=', userId).executeTakeFirst()
  return r?.time_zone ?? null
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

// Jména uživatelů podle id včetně neaktivních, například pro popisky vlastníků v reportu (ADR-183).
export async function userDisplayNames(db: Db | Tx, ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map()
  const rows = await db.selectFrom('platform.users').select(['id', 'display_name']).where('id', 'in', ids).execute()
  return new Map(rows.map((r) => [r.id, r.display_name]))
}
