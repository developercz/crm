import type { RequestContext } from '../../platform/modules.js'
import { problems } from '../../platform/problem.js'
import { writeAudit } from '../../platform/audit.js'
import { currentTeam } from '../org/index.js'

// Viditelnost a správa uložených reportů a dashboardů (ADR-184, ADR-190). Oba záznamy mají stejná pravidla, protože
// dashboard je jen rozložení uložených reportů a nenese data.

export const ADMIN = 'crm:settings:admin'
export const SHARE = 'crm:reports:share'

export type Shared = { visibility: 'private' | 'team' | 'company'; team_id: string | null; created_by: string; id: string }

export const myTeam = async (ctx: RequestContext) => currentTeam(ctx.db, ctx.principal.id, await ctx.policies.today())

// Soukromý záznam vidí autor, záznam týmu členové týmu k dnešku a správci, záznam firmy každý s crm:reports:read.
export function visible(ctx: RequestContext, r: Shared, team: string | null): boolean {
  if (r.visibility === 'private') return r.created_by === ctx.principal.id
  if (r.visibility === 'company') return true
  return ctx.principal.has(ADMIN) || r.team_id === team
}

// Kdo smí záznam měnit: soukromý autor, záznam týmu autor s crm:reports:share nebo správce, záznam firmy jen správce.
export function requireManage(ctx: RequestContext, r: Shared) {
  if (r.visibility === 'private') return
  if (r.visibility === 'company') {
    if (!ctx.principal.has(ADMIN)) throw problems.forbidden([ADMIN])
    return
  }
  if (ctx.principal.has(ADMIN)) return
  if (r.created_by !== ctx.principal.id) throw problems.forbidden([ADMIN])
  if (!ctx.principal.has(SHARE)) throw problems.forbidden([SHARE])
}

// Změny sdílených záznamů se auditují, soukromé jsou osobní nastavení.
export async function auditShared(ctx: RequestContext, r: Shared, entityType: 'report' | 'dashboard', action: string, fields: string[]) {
  if (r.visibility === 'private') return
  await writeAudit(ctx.db, { actorType: 'user', actorId: ctx.principal.id, action, entityType, entityId: r.id, changedFields: fields, correlationId: ctx.correlationId })
}
