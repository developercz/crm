import { sql, type RawBuilder } from 'kysely'
import type { RequestContext } from '../../platform/modules.js'
import { msg, problems } from '../../platform/problem.js'
import { writeAudit } from '../../platform/audit.js'
import { inactiveUserIds } from '../../platform/users.js'
import { currentTeam } from '../org/index.js'

// Viditelnost a správa uložených reportů a dashboardů (ADR-184, ADR-190, ADR-194). Oba záznamy mají stejná pravidla,
// protože dashboard je jen rozložení uložených reportů a nenese data. Soukromý záznam a správu řídí vlastník owned_by (v API owner_id),
// autor created_by se předáním vlastnictví nemění. Řádek vložený starým podem bez owned_by má vlastníkem autora.

export const ADMIN = 'crm:settings:admin'
export const SHARE = 'crm:reports:share'
export const WRITE = 'crm:reports:write'

export type Shared = { visibility: 'private' | 'team' | 'company'; team_id: string | null; created_by: string; owned_by: string | null; id: string; status: 'active' | 'archived' }

export const ownerOf = (r: Pick<Shared, 'owned_by' | 'created_by'>) => r.owned_by ?? r.created_by
// Vlastník v dotazu nad tabulkou reports.reports nebo reports.dashboards.
export const OWNER: RawBuilder<string> = sql<string>`coalesce(owned_by, created_by)`

export const myTeam = async (ctx: RequestContext) => currentTeam(ctx.db, ctx.principal.id, await ctx.policies.today())

// Soukromý záznam vidí vlastník, záznam týmu členové týmu k dnešku a správci, záznam firmy každý s crm:reports:read.
export function visible(ctx: RequestContext, r: Shared, team: string | null): boolean {
  if (r.visibility === 'private') return ownerOf(r) === ctx.principal.id
  if (r.visibility === 'company') return true
  return ctx.principal.has(ADMIN) || r.team_id === team
}

// Čtení (detail, spuštění, kopie, export): navíc správce u soukromého záznamu neaktivního vlastníka, aby ho ze seznamu
// neaktivních vlastníků mohl otevřít a předat nástupci (ADR-194). Měnit a archivovat ho nesmí.
export async function readable(ctx: RequestContext, r: Shared, team: string | null): Promise<boolean> {
  if (visible(ctx, r, team)) return true
  if (r.visibility !== 'private' || !ctx.principal.has(ADMIN)) return false
  const owner = await ctx.knownUser(ownerOf(r))
  return !!owner && !owner.active
}

// Kdo smí záznam měnit: soukromý vlastník, záznam týmu vlastník s crm:reports:share nebo správce, záznam firmy jen správce.
export function requireManage(ctx: RequestContext, r: Shared) {
  if (r.visibility === 'private') return
  if (r.visibility === 'company') {
    if (!ctx.principal.has(ADMIN)) throw problems.forbidden([ADMIN])
    return
  }
  if (ctx.principal.has(ADMIN)) return
  if (ownerOf(r) !== ctx.principal.id) throw problems.forbidden([ADMIN])
  if (!ctx.principal.has(SHARE)) throw problems.forbidden([SHARE])
}

// Podmínka seznamu: co uživatel vidí, nebo pro správce s owner_inactive záznamy neaktivních vlastníků včetně soukromých.
// Soukromý záznam odejitého uživatele je jen definice bez dat (ADR-184 bod 4), správce ho proto smí najít a předat.
export async function listCondition(ctx: RequestContext, team: string | null): Promise<RawBuilder<boolean>> {
  if (ctx.query.owner_inactive === true) {
    if (!ctx.principal.has(ADMIN)) throw problems.forbidden([ADMIN])
    return sql<boolean>`${OWNER} = any(${await inactiveUserIds(ctx.db)}::uuid[])`
  }
  const admin = ctx.principal.has(ADMIN)
  const teamPart = admin ? sql<boolean>`visibility = 'team'` : team ? sql<boolean>`(visibility = 'team' and team_id = ${team}::uuid)` : sql<boolean>`false`
  return sql<boolean>`((visibility = 'private' and ${OWNER} = ${ctx.principal.id}::uuid) or visibility = 'company' or ${teamPart})`
}

// Kdo smí předat vlastnictví (ADR-194). Soukromý záznam předává vlastník a správce jen tehdy, když je vlastník neaktivní
// (ADR-138), cizí soukromý záznam aktivního vlastníka zůstává pro správce neviditelný (404). Záznam týmu a firmy podle
// pravidel správy.
export async function requireTransfer(ctx: RequestContext, r: Shared, team: string | null): Promise<void> {
  if (visible(ctx, r, team)) return requireManage(ctx, r)
  if (!(await readable(ctx, r, team))) throw problems.notFound()
}

// Nový vlastník musí záznam umět spravovat: aktivní uživatel s crm:reports:write, u záznamu týmu člen týmu k dnešku
// s crm:reports:share nebo správce. Oprávnění se odvozují z rolí posledního přihlášení (ADR-90).
export async function checkNewOwner(ctx: RequestContext, r: Shared, ownerId: string) {
  const user = await ctx.knownUser(ownerId)
  const invalid = (key: string) => problems.validation([{ field: 'owner_id', message: msg(`api.reports.${key}`) }])
  if (!user || !user.active) throw invalid('vlastnik_neaktivni')
  if (!user.permissions.has(WRITE)) throw invalid('vlastnik_bez_opravneni')
  if (r.visibility === 'team') {
    if (user.permissions.has(ADMIN)) return
    if (!user.permissions.has(SHARE)) throw invalid('vlastnik_bez_sdileni')
    if ((await currentTeam(ctx.db, ownerId, await ctx.policies.today())) !== r.team_id) throw invalid('vlastnik_mimo_tym')
  }
}

// Změny sdílených záznamů se auditují, soukromé jsou osobní nastavení. Předání vlastnictví se audituje vždy (always),
// protože mění, kdo záznam vidí.
export async function auditShared(ctx: RequestContext, r: Pick<Shared, 'visibility' | 'id'>, entityType: 'report' | 'dashboard', action: string, fields: string[], always = false) {
  if (r.visibility === 'private' && !always) return
  await writeAudit(ctx.db, { actorType: 'user', actorId: ctx.principal.id, action, entityType, entityId: r.id, changedFields: fields, correlationId: ctx.correlationId })
}
