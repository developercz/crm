import { randomUUID } from 'node:crypto'
import type { Selectable } from 'kysely'
import type { ModuleDefinition, RequestContext } from '../../platform/modules.js'
import type { Database, Db, Tx } from '../../platform/db.js'
import { visibleOwners } from '../../platform/permissions.js'
import { msg, ProblemError, problems } from '../../platform/problem.js'
import { cursorTime, decodeCursor, encodeCursor, timeText } from '../../platform/http.js'
import { writeAudit } from '../../platform/audit.js'
import { accountState, contactState } from '../core/index.js'
import { dealInfo } from '../deals/index.js'
import { leadInfo } from '../leads/index.js'
import { subordinates } from '../org/index.js'
import { mailMetadataVisible } from '../settings/index.js'

type Row = Selectable<Database['activities.activities']>
type Links = { account_id?: string | null; contact_id?: string | null; deal_id?: string | null; lead_id?: string | null }
const LINKS = ['account_id', 'contact_id', 'deal_id', 'lead_id'] as const

function toActivity(a: Row) {
  return {
    id: a.id,
    kind: a.kind,
    occurred_at: new Date(a.occurred_at).toISOString(),
    ...(a.subject !== null ? { subject: a.subject } : {}),
    ...(a.body_snippet !== null ? { body_snippet: a.body_snippet } : {}),
    account_id: a.account_id,
    contact_id: a.contact_id,
    deal_id: a.deal_id,
    lead_id: a.lead_id,
    actor_id: a.actor_id,
    source_system: a.source_system,
    duration_seconds: a.duration_seconds,
  }
}

type LinkState = { exists: boolean; ownerId: string | null; locked: boolean }

async function linkState(ctx: RequestContext, key: (typeof LINKS)[number], id: string): Promise<LinkState> {
  if (key === 'account_id') {
    const a = await accountState(ctx.db, id)
    return { exists: a.exists, ownerId: a.ownerId, locked: false }
  }
  if (key === 'contact_id') {
    const c = await contactState(ctx.db, id)
    return { exists: c.exists, ownerId: c.ownerId, locked: c.locked }
  }
  if (key === 'deal_id') {
    const d = await dealInfo(ctx.db, id)
    return { exists: !!d, ownerId: d?.ownerId ?? null, locked: false }
  }
  const l = await leadInfo(ctx.db, id)
  return { exists: !!l, ownerId: l?.ownerId ?? null, locked: !!l?.locked }
}

// Autoři, jejichž e-maily přihlášený nevidí: podřízení z týmů s vypnutým náhledem metadat (ADR-42).
async function hiddenMailActors(ctx: RequestContext): Promise<string[]> {
  const subs = await subordinates(ctx.db, ctx.principal.id, await ctx.policies.today())
  if (!subs.length) return []
  const visible = await mailMetadataVisible(ctx.db, subs.map((s) => s.teamId))
  return subs.filter((s) => !visible.get(s.teamId)).map((s) => s.userId)
}

async function ownersOf(ctx: RequestContext) {
  return visibleOwners(ctx.db, ctx.principal, await ctx.policies.today())
}

export const activitiesModule: ModuleDefinition = {
  id: 'activities',
  category: 'domain',
  dependsOn: ['platform', 'org', 'settings', 'core', 'deals', 'leads'],
  migrations: 'activities',
  // Dohledává subjekt podle údajů, proto dřívější fáze výmazu než vlastník subjektu (ADR-67).
  personalData: true,
  erasurePhase: 2,
  // Předmět a úryvek aktivit zahrnutého kontaktu nebo leadu (ADR-27, ADR-59). Záznam aktivity zůstává kvůli průběhu obchodu.
  async erase(tx, scope) {
    const ids = await activityIdsFor(tx, scope.contactIds, scope.leadIds)
    if (!ids.length) return { activities: 0 }
    const r = await tx
      .updateTable('activities.activities')
      .set({ subject: null, body_snippet: null })
      .where('id', 'in', ids)
      .where((eb) => eb.or([eb('subject', 'is not', null), eb('body_snippet', 'is not', null)]))
      .executeTakeFirst()
    return { activities: Number(r.numUpdatedRows) }
  },
  async mergeParticipant(ctx, entity, mergedId, survivorId) {
    const column = `${entity}_id` as 'account_id' | 'contact_id' | 'lead_id'
    await (ctx.db as Tx).updateTable('activities.activities').set({ [column]: survivorId }).where(column, '=', mergedId).execute()
  },
  operations: {
    // S filtrem záznamu vrací jeho průběh, pokud je záznam v rozsahu dat. Bez filtru aktivity autorů v rozsahu (ADR-28).
    async listActivities(ctx) {
      const limit: number = ctx.query.limit
      const cursor = decodeCursor(ctx.query.cursor)
      let q = ctx.db.selectFrom('activities.activities').selectAll().select(timeText('occurred_at'))
      const owners = await ownersOf(ctx)
      const filters = LINKS.filter((k) => ctx.query[k])
      for (const k of filters) {
        const state = await linkState(ctx, k, ctx.query[k])
        const inScope = state.exists && (owners === null || state.ownerId === null || owners.includes(state.ownerId))
        if (!inScope) return { status: 200, body: { items: [], next_cursor: null } }
        q = q.where(k, '=', ctx.query[k])
      }
      if (!filters.length && owners) q = q.where('actor_id', 'in', owners)
      const hidden = await hiddenMailActors(ctx)
      if (hidden.length) q = q.where((eb) => eb.not(eb.and([eb('kind', '=', 'email'), eb('actor_id', 'in', hidden)])))
      if (cursor) {
        const t = cursorTime(cursor.t)
        q = q.where((eb) => eb.or([eb('occurred_at', '<', t), eb.and([eb('occurred_at', '=', t), eb('id', '<', cursor.id)])]))
      }
      const rows = await q.orderBy('occurred_at', 'desc').orderBy('id', 'desc').limit(limit + 1).execute()
      const page = rows.slice(0, limit)
      const last = page.at(-1)
      return { status: 200, body: { items: page.map(toActivity), next_cursor: rows.length > limit && last ? encodeCursor({ t: last.cursor_t, id: last.id }) : null } }
    },

    async createActivity(ctx) {
      const b = ctx.body as Links & { kind: string; occurred_at: string; subject?: string; body_snippet?: string }
      const present = LINKS.filter((k) => b[k])
      if (!present.length) throw problems.validation([{ field: 'account_id', message: msg('api.activities.aktivita_musi_patrit_aspon') }])
      const owners = await ownersOf(ctx)
      for (const k of present) {
        const state = await linkState(ctx, k, b[k]!)
        if (!state.exists || (owners !== null && state.ownerId !== null && !owners.includes(state.ownerId))) {
          throw problems.validation([{ field: k, message: msg('api.activities.zaznam_neexistuje') }])
        }
        // Na zamčený záznam nevznikají nová data (ADR-89, ADR-98).
        if (state.locked) throw new ProblemError(409, 'conflict', msg('api.activities.navazany_zaznam_je_zamceny'))
      }
      const id = randomUUID()
      const row = await (ctx.db as Tx)
        .insertInto('activities.activities')
        .values({
          id,
          kind: b.kind,
          occurred_at: new Date(b.occurred_at),
          subject: b.subject ?? null,
          body_snippet: b.body_snippet ?? null,
          account_id: b.account_id ?? null,
          contact_id: b.contact_id ?? null,
          deal_id: b.deal_id ?? null,
          lead_id: b.lead_id ?? null,
          actor_id: ctx.principal.id,
          source_system: 'crm',
          external_id: null,
          duration_seconds: null,
        })
        .returningAll()
        .executeTakeFirstOrThrow()
      // Událost nese jen identifikátory, předmět ani úryvek ne (ADR-61).
      await ctx.events.write(ctx.db as Tx, {
        type: 'activity.created',
        aggregateType: 'activity',
        aggregateId: id,
        aggregateVersion: 1,
        actor: { type: 'user', id: ctx.principal.id },
        correlationId: ctx.correlationId,
        data: { activity_id: id, kind: row.kind, source_system: 'crm', occurred_at: new Date(row.occurred_at).toISOString(), account_id: row.account_id, contact_id: row.contact_id, deal_id: row.deal_id, lead_id: row.lead_id },
      })
      await writeAudit(ctx.db, { actorType: 'user', actorId: ctx.principal.id, action: 'activity.created', entityType: 'activity', entityId: id, changedFields: Object.keys(b), correlationId: ctx.correlationId })
      return { status: 201, body: toActivity(row) }
    },

    // Plné tělo e-mailu se čte ze zdrojové schránky přes konektor a nikdy se neukládá (ADR-27).
    // Každý pokus se audituje, i odmítnutý. Odmítnutí bez oprávnění crm:mail:body audituje platforma podle x-audit-denied (ADR-149).
    // Konektor M365 zatím není nasazený, proto 503.
    async getEmailBody(ctx) {
      const a = await ctx.db.selectFrom('activities.activities').selectAll().where('id', '=', ctx.params.id).executeTakeFirst()
      const owners = await ownersOf(ctx)
      const visible = !!a && (owners === null || owners.includes(a.actor_id)) && !(await hiddenMailActors(ctx)).includes(a.actor_id)
      const audit = (outcome: 'success' | 'denied' | 'failed') =>
        writeAudit(ctx.db, { actorType: 'user', actorId: ctx.principal.id, action: 'mail.body_read', outcome, entityType: 'activity', entityId: ctx.params.id, changedFields: [], correlationId: ctx.correlationId })
      if (!a || !visible || a.kind !== 'email') {
        await audit('denied')
        throw problems.notFound()
      }
      await audit('failed')
      throw new ProblemError(503, 'connector-unavailable', msg('api.activities.konektor_m365_neni_nasazeny'))
    },
  },
}

// Veřejné API aktivit pro přílohy (ADR-35).
// Aktivita je zamčená, když je zamčený její kontakt nebo lead. Na zamčený záznam nevznikají navázaná data (ADR-89, ADR-129).
export async function activityInfo(db: Db | Tx, id: string): Promise<{ actorId: string; locked: boolean } | null> {
  const a = await db.selectFrom('activities.activities').select(['actor_id', 'contact_id', 'lead_id']).where('id', '=', id).executeTakeFirst()
  if (!a) return null
  const locked = (a.contact_id ? (await contactState(db, a.contact_id)).locked : false) || (a.lead_id ? !!(await leadInfo(db, a.lead_id))?.locked : false)
  return { actorId: a.actor_id, locked }
}

// Aktivity navázané na zahrnuté kontakty a leady. Přílohy podle nich anonymizují přílohy aktivit (ADR-59).
export async function activityIdsFor(db: Db | Tx, contactIds: string[], leadIds: string[]): Promise<string[]> {
  if (!contactIds.length && !leadIds.length) return []
  const rows = await db
    .selectFrom('activities.activities')
    .select('id')
    .where((eb) => eb.or([...(contactIds.length ? [eb('contact_id', 'in', contactIds)] : []), ...(leadIds.length ? [eb('lead_id', 'in', leadIds)] : [])]))
    .execute()
  return rows.map((r) => r.id)
}
