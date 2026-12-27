import { randomUUID } from 'node:crypto'
import { sql, type Selectable } from 'kysely'
import { implement, replayById, type ModuleDefinition, type PortResolver, type RequestContext } from '../../platform/modules.js'
import { teamMembershipPort, type TeamMembership } from '../../platform/permissions.js'
import type { Database, Db, Tx } from '../../platform/db.js'
import { msg, problems } from '../../platform/problem.js'
import { decodeCursor, encodeCursor, etag, requireVersion } from '../../platform/http.js'
import { recordChange } from '../../platform/change.js'
import { activeUsers, userLocales, userTimeZone } from '../../platform/users.js'
import { allOrgPorts, userEntityTimeZonePort } from './ports.js'
import { enabledLocales, userLocale } from '../i18n/index.js'

type Assignment = Selectable<Database['org.assignments']>
type Team = Selectable<Database['org.teams']>

function toAssignment(r: Assignment) {
  return {
    id: r.id,
    user_id: r.user_id,
    manager_id: r.manager_id,
    team_id: r.team_id,
    valid_from: r.valid_from,
    valid_to: r.valid_to,
    reason: r.reason,
    created_by: r.created_by,
    created_at: new Date(r.created_at).toISOString(),
    version: r.version,
  }
}

function toTeam(r: Team) {
  return { id: r.id, name: r.name, status: r.status, version: r.version }
}

const dayBefore = (date: string) => {
  const d = new Date(`${date}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() - 1)
  return d.toISOString().slice(0, 10)
}

// Hierarchie nesmí mít cyklus k žádnému datu (ADR-58). Prochází nadřízené od managerId nahoru
// jen po přiřazeních, jejichž platnost se protíná s intervalem, a hledá návrat k userId.
async function createsCycle(db: Db | Tx, userId: string, managerId: string | null, from: string, to: string | null, excludeId: string | null) {
  if (!managerId) return false
  if (managerId === userId) return true
  const rows = await sql<{ hit: number }>`
    WITH RECURSIVE chain(user_id, span, depth) AS (
      SELECT ${managerId}::uuid, daterange(${from}::date, ${to}::date, '[]'), 0
      UNION ALL
      SELECT a.manager_id, chain.span * daterange(a.valid_from, a.valid_to, '[]'), chain.depth + 1
      FROM chain JOIN org.assignments a ON a.user_id = chain.user_id
      WHERE a.manager_id IS NOT NULL AND (${excludeId}::uuid IS NULL OR a.id <> ${excludeId}::uuid)
        AND daterange(a.valid_from, a.valid_to, '[]') && chain.span AND chain.depth < 100
    )
    SELECT 1 AS hit FROM chain WHERE user_id = ${userId}::uuid AND NOT isempty(span) LIMIT 1`.execute(db)
  return rows.rows.length > 0
}

async function requireActiveTeam(db: Db | Tx, teamId: string | null | undefined) {
  if (!teamId) return
  const team = await db.selectFrom('org.teams').select('status').where('id', '=', teamId).executeTakeFirst()
  if (!team) throw problems.validation([{ field: 'team_id', message: msg('api.org.tym_neexistuje') }])
  if (team.status !== 'active') throw problems.validation([{ field: 'team_id', message: msg('api.org.tym_je_archivovany') }])
}

const overlap = (e: unknown) => {
  if ((e as { code?: string })?.code === '23P01') throw problems.conflict(msg('api.org.platnost_se_prekryva_s'))
  throw e
}

const assignmentEvent = (r: Assignment, change: 'created' | 'updated') => ({
  type: 'org.assignment_changed',
  aggregateType: 'org_assignment',
  aggregateId: r.id,
  aggregateVersion: r.version,
  data: {
    assignment_id: r.id,
    change,
    user_id: r.user_id,
    manager_id: r.manager_id,
    team_id: r.team_id,
    valid_from: r.valid_from,
    valid_to: r.valid_to,
  },
})

async function loadAssignment(ctx: RequestContext, id: string, forUpdate: boolean) {
  let q = ctx.db.selectFrom('org.assignments').selectAll().where('id', '=', id)
  if (forUpdate) q = q.forUpdate()
  const row = await q.executeTakeFirst()
  if (!row) throw problems.notFound()
  return row
}

async function loadTeam(ctx: RequestContext, id: string, forUpdate: boolean) {
  let q = ctx.db.selectFrom('org.teams').selectAll().where('id', '=', id)
  if (forUpdate) q = q.forUpdate()
  const row = await q.executeTakeFirst()
  if (!row) throw problems.notFound()
  return row
}

async function localeOf(ctx: RequestContext, userId: string) {
  const l = await userLocale(ctx.db, userId, await ctx.policies.get<string>('default_locale'))
  return { locale: l.locale, effective_locale: l.effective }
}

// Uživatelé, kteří s uživatelem k danému dni sdílejí tým podle platných přiřazení (port platform.team_membership, ADR-58, ADR-104).
const teamMembers: TeamMembership = async (db, userId, today) => {
  const rows = await sql<{ user_id: string }>`
    SELECT DISTINCT m.user_id FROM org.assignments me
    JOIN org.assignments m ON m.team_id = me.team_id
    WHERE me.user_id = ${userId} AND me.team_id IS NOT NULL
      AND me.valid_from <= ${today}::date AND (me.valid_to IS NULL OR me.valid_to >= ${today}::date)
      AND m.valid_from <= ${today}::date AND (m.valid_to IS NULL OR m.valid_to >= ${today}::date)`.execute(db)
  return rows.rows.map((r) => r.user_id)
}

// Efektivní časové pásmo uživatele (ADR-180): vlastní volba, jinak pásmo jeho právního subjektu, jinak politika company_timezone.
// Podle něj web zobrazuje okamžiky a čte pole data a času. Lhůty se počítají podle ADR-178 a firemní den podle company_timezone.
export async function effectiveTimeZone(ctx: RequestContext, ports: PortResolver, userId: string): Promise<{ time_zone: string | null; effective_time_zone: string }> {
  const own = await userTimeZone(ctx.db, userId)
  const effective = own ?? (await ports.get(userEntityTimeZonePort)(ctx.db, userId)) ?? (await ctx.policies.get<string>('company_timezone'))
  return { time_zone: own, effective_time_zone: effective }
}

export function createOrgModule(ports: PortResolver): ModuleDefinition {
  return {
    id: 'org',
    category: 'domain',
    dependsOn: ['platform', 'i18n'],
    migrations: 'org',
    ports: allOrgPorts,
    implements: [implement(teamMembershipPort, teamMembers)],
    personalData: false,
    erasurePhase: null,
    // Klasifikace sloupců pro anonymizaci kopie databáze v sandboxu (ADR-213).
    anonymization: {
      personal: {
        'org.assignments.reason': 'text',
      },
      safe: [
        'org.teams.name',
        'org.teams.status',
      ],
    },
    // Opakování podle klíče idempotence čte aktuální stav záznamu (ADR-142).
    replays: {
      createOrgAssignment: replayById('getOrgAssignment'),
      createTeam: replayById('getTeam'),
    },
    operations: {
      async getCurrentUser(ctx) {
        const today = await ctx.policies.today()
        const current = await ctx.db
          .selectFrom('org.assignments')
          .select(['manager_id', 'team_id'])
          .where('user_id', '=', ctx.principal.id)
          .where('valid_from', '<=', today)
          .where((eb) => eb.or([eb('valid_to', 'is', null), eb('valid_to', '>=', today)]))
          .executeTakeFirst()
        return {
          status: 200,
          body: {
            id: ctx.principal.id,
            display_name: ctx.principal.displayName,
            ...(ctx.principal.email ? { email: ctx.principal.email } : {}),
            manager_id: current?.manager_id ?? null,
            team_id: current?.team_id ?? null,
            roles: ctx.principal.roles,
            permissions: [...ctx.principal.permissions].sort(),
            ...(await localeOf(ctx, ctx.principal.id)),
            ...(await effectiveTimeZone(ctx, ports, ctx.principal.id)),
          },
        }
      },

      // Uživatelé z registru posledního přihlášení (ADR-90) s organizačním přiřazením platným dnes (ADR-58).
      // Slouží k výběru vlastníka, řešitele a schvalovatele, proto vrací všechny aktivní uživatele.
      async listUsers(ctx) {
        const today = await ctx.policies.today()
        const users = await activeUsers(ctx.db)
        const assignments = new Map(
          (
            await ctx.db
              .selectFrom('org.assignments')
              .select(['user_id', 'manager_id', 'team_id'])
              .where('valid_from', '<=', today)
              .where((eb) => eb.or([eb('valid_to', 'is', null), eb('valid_to', '>=', today)]))
              .execute()
          ).map((a) => [a.user_id, a]),
        )
        const prefs = await userLocales(ctx.db)
        const enabled = await enabledLocales(ctx.db)
        const defaultLocale = await ctx.policies.get<string>('default_locale')
        const items = []
        for (const u of users) {
          const known = await ctx.knownUser(u.id)
          const locale = prefs.get(u.id) ?? null
          const a = assignments.get(u.id)
          items.push({
            id: u.id,
            display_name: u.display_name,
            ...(u.email ? { email: u.email } : {}),
            manager_id: a?.manager_id ?? null,
            team_id: a?.team_id ?? null,
            roles: u.roles,
            permissions: [...(known?.permissions ?? [])].sort(),
            locale,
            effective_locale: locale && enabled.includes(locale) ? locale : defaultLocale,
          })
        }
        return { status: 200, body: { items } }
      },

      async listOrgAssignments(ctx) {
        const { limit, user_id, manager_id, team_id, at } = ctx.query
        const cursor = decodeCursor(ctx.query.cursor)
        let q = ctx.db.selectFrom('org.assignments').selectAll()
        if (user_id) q = q.where('user_id', '=', user_id)
        if (manager_id) q = q.where('manager_id', '=', manager_id)
        if (team_id) q = q.where('team_id', '=', team_id)
        if (at) q = q.where('valid_from', '<=', at).where((eb) => eb.or([eb('valid_to', 'is', null), eb('valid_to', '>=', at)]))
        if (cursor) {
          q = q.where((eb) =>
            eb.or([eb('valid_from', '<', cursor.t), eb.and([eb('valid_from', '=', cursor.t), eb('id', '<', cursor.id)])]),
          )
        }
        const rows = await q.orderBy('valid_from', 'desc').orderBy('id', 'desc').limit(limit + 1).execute()
        const page = rows.slice(0, limit)
        const last = page.at(-1)
        return {
          status: 200,
          body: { items: page.map(toAssignment), next_cursor: rows.length > limit && last ? encodeCursor({ t: last.valid_from, id: last.id }) : null },
        }
      },

      async createOrgAssignment(ctx) {
        const tx = ctx.db as Tx
        const b = ctx.body
        const today = await ctx.policies.today()
        if (b.valid_from < today && !b.reason) {
          throw problems.validation([{ field: 'reason', message: msg('api.org.zpetna_zmena_vyzaduje_duvod') }])
        }
        await requireActiveTeam(tx, b.team_id)
        // Zámek přiřazení uživatele, aby souběžné změny nevytvořily překryv ani cyklus.
        await sql`SELECT pg_advisory_xact_lock(hashtext('org.assignments'))`.execute(tx)
        const existing = await tx.selectFrom('org.assignments').selectAll().where('user_id', '=', b.user_id).forUpdate().execute()
        if (existing.some((a) => a.valid_from >= b.valid_from)) {
          throw problems.conflict(msg('api.org.uzivatel_ma_prirazeni_zacinajici'))
        }
        if (await createsCycle(tx, b.user_id, b.manager_id ?? null, b.valid_from, null, null)) {
          throw problems.conflict(msg('api.org.prirazeni_by_vytvorilo_cyklus'))
        }
        // Předchozí přiřazení se uzavře ke dni před začátkem nového.
        for (const prev of existing.filter((a) => a.valid_to === null || a.valid_to >= b.valid_from)) {
          const closed = await tx
            .updateTable('org.assignments')
            .set({ valid_to: dayBefore(b.valid_from), version: prev.version + 1 })
            .where('id', '=', prev.id)
            .returningAll()
            .executeTakeFirstOrThrow()
          await recordChange(ctx, {
            event: assignmentEvent(closed, 'updated'),
            audit: { action: 'org.assignment_closed', entityType: 'org_assignment', entityId: prev.id, changedFields: ['valid_to'], reason: b.reason ?? null },
          })
        }
        const row = await tx
          .insertInto('org.assignments')
          .values({
            id: randomUUID(),
            user_id: b.user_id,
            manager_id: b.manager_id ?? null,
            team_id: b.team_id ?? null,
            valid_from: b.valid_from,
            valid_to: null,
            reason: b.reason ?? null,
            created_by: ctx.principal.id,
            version: 1,
          })
          .returningAll()
          .executeTakeFirstOrThrow()
          .catch(overlap)
        await recordChange(ctx, {
          event: assignmentEvent(row, 'created'),
          audit: { action: 'org.assignment_created', entityType: 'org_assignment', entityId: row.id, changedFields: Object.keys(b), reason: b.reason ?? null },
        })
        return { status: 201, body: toAssignment(row), headers: { ETag: etag(row.version) } }
      },

      async getOrgAssignment(ctx) {
        const row = await loadAssignment(ctx, ctx.params.id, false)
        return { status: 200, body: toAssignment(row), headers: { ETag: etag(row.version) } }
      },

      async updateOrgAssignment(ctx) {
        const tx = ctx.db as Tx
        await sql`SELECT pg_advisory_xact_lock(hashtext('org.assignments'))`.execute(tx)
        const row = await loadAssignment(ctx, ctx.params.id, true)
        requireVersion(ctx.ifMatch, row.version)
        const b = ctx.body
        const next = {
          manager_id: b.manager_id !== undefined ? b.manager_id : row.manager_id,
          team_id: b.team_id !== undefined ? b.team_id : row.team_id,
          valid_from: b.valid_from ?? row.valid_from,
          valid_to: b.valid_to !== undefined ? b.valid_to : row.valid_to,
        }
        if (next.valid_to !== null && next.valid_to < next.valid_from) {
          throw problems.validation([{ field: 'valid_to', message: msg('api.org.konec_platnosti_je_pred') }])
        }
        if (b.team_id !== undefined) await requireActiveTeam(tx, b.team_id)
        if (await createsCycle(tx, row.user_id, next.manager_id, next.valid_from, next.valid_to, row.id)) {
          throw problems.conflict(msg('api.org.zmena_by_vytvorila_cyklus'))
        }
        const changed = (Object.keys(next) as (keyof typeof next)[]).filter((k) => next[k] !== row[k])
        if (!changed.length) return { status: 200, body: toAssignment(row), headers: { ETag: etag(row.version) } }
        const updated = await tx
          .updateTable('org.assignments')
          .set({ ...next, reason: b.reason, version: row.version + 1 })
          .where('id', '=', row.id)
          .returningAll()
          .executeTakeFirstOrThrow()
          .catch(overlap)
        await recordChange(ctx, {
          event: assignmentEvent(updated, 'updated'),
          audit: { action: 'org.assignment_updated', entityType: 'org_assignment', entityId: row.id, changedFields: changed, reason: b.reason },
        })
        return { status: 200, body: toAssignment(updated), headers: { ETag: etag(updated.version) } }
      },

      async listTeams(ctx) {
        let q = ctx.db.selectFrom('org.teams').selectAll()
        if (!ctx.query.include_archived) q = q.where('status', '=', 'active')
        const rows = await q.orderBy('name').execute()
        return { status: 200, body: { items: rows.map(toTeam) } }
      },

      async createTeam(ctx) {
        const tx = ctx.db as Tx
        if (ctx.body.status === 'archived') throw problems.validation([{ field: 'status', message: msg('api.org.novy_tym_nemuze_byt') }])
        const row = await tx
          .insertInto('org.teams')
          .values({ id: randomUUID(), name: ctx.body.name, status: 'active', version: 1 })
          .returningAll()
          .executeTakeFirstOrThrow()
        await recordChange(ctx, {
          event: { type: 'org.team_changed', aggregateType: 'team', aggregateId: row.id, aggregateVersion: 1, data: { team_id: row.id, change: 'created', status: 'active' } },
          audit: { action: 'org.team_created', entityType: 'team', entityId: row.id, changedFields: ['name'] },
        })
        return { status: 201, body: toTeam(row), headers: { ETag: etag(1) } }
      },

      async getTeam(ctx) {
        const row = await loadTeam(ctx, ctx.params.id, false)
        return { status: 200, body: toTeam(row), headers: { ETag: etag(row.version) } }
      },

      async replaceTeam(ctx) {
        const tx = ctx.db as Tx
        const row = await loadTeam(ctx, ctx.params.id, true)
        requireVersion(ctx.ifMatch, row.version)
        const status: string = ctx.body.status ?? 'active'
        if (row.status === 'archived' && status === 'active') throw problems.invalidTransition(msg('api.org.archivovany_tym_nelze_znovu'))
        if (status === 'archived' && row.status === 'active') {
          const today = await ctx.policies.today()
          const members = await tx
            .selectFrom('org.assignments')
            .select('id')
            .where('team_id', '=', row.id)
            .where((eb) => eb.or([eb('valid_to', 'is', null), eb('valid_to', '>=', today)]))
            .executeTakeFirst()
          if (members) throw problems.conflict(msg('api.org.tym_ma_platna_nebo'))
        }
        const changed = [...(ctx.body.name !== row.name ? ['name'] : []), ...(status !== row.status ? ['status'] : [])]
        if (!changed.length) return { status: 200, body: toTeam(row), headers: { ETag: etag(row.version) } }
        const version = row.version + 1
        const updated = await tx
          .updateTable('org.teams')
          .set({ name: ctx.body.name, status, version, updated_at: new Date() })
          .where('id', '=', row.id)
          .returningAll()
          .executeTakeFirstOrThrow()
        await recordChange(ctx, {
          event: { type: 'org.team_changed', aggregateType: 'team', aggregateId: row.id, aggregateVersion: version, data: { team_id: row.id, change: 'updated', status } },
          audit: { action: 'org.team_updated', entityType: 'team', entityId: row.id, changedFields: changed },
        })
        return { status: 200, body: toTeam(updated), headers: { ETag: etag(version) } }
      },
    },
  }
}

// Veřejné API organizace pro ostatní moduly (ADR-35).
export async function isActiveTeam(db: Db | Tx, teamId: string): Promise<boolean> {
  const team = await db.selectFrom('org.teams').select('status').where('id', '=', teamId).executeTakeFirst()
  return team?.status === 'active'
}

export async function currentTeam(db: Db | Tx, userId: string, today: string): Promise<string | null> {
  const row = await db
    .selectFrom('org.assignments')
    .select('team_id')
    .where('user_id', '=', userId)
    .where('valid_from', '<=', today)
    .where((eb) => eb.or([eb('valid_to', 'is', null), eb('valid_to', '>=', today)]))
    .executeTakeFirst()
  return row?.team_id ?? null
}

// Uživatelé s platným přiřazením k týmu k danému dni (ADR-58), například pro filtr reportu podle týmu (ADR-183).
export async function teamMemberIds(db: Db | Tx, teamId: string, date: string): Promise<string[]> {
  const rows = await db
    .selectFrom('org.assignments')
    .select('user_id')
    .where('team_id', '=', teamId)
    .where('valid_from', '<=', date)
    .where((eb) => eb.or([eb('valid_to', 'is', null), eb('valid_to', '>=', date)]))
    .execute()
  return [...new Set(rows.map((r) => r.user_id))]
}

// Nadřízení uživatele od přímého nahoru podle přiřazení platných k danému dni (ADR-58, ADR-76).
export async function managerChain(db: Db | Tx, userId: string, date: string, depth = 20): Promise<string[]> {
  const chain: string[] = []
  let current = userId
  for (let i = 0; i < depth; i++) {
    const row = await db
      .selectFrom('org.assignments')
      .select('manager_id')
      .where('user_id', '=', current)
      .where('valid_from', '<=', date)
      .where((eb) => eb.or([eb('valid_to', 'is', null), eb('valid_to', '>=', date)]))
      .executeTakeFirst()
    if (!row?.manager_id || chain.includes(row.manager_id)) break
    chain.push(row.manager_id)
    current = row.manager_id
  }
  return chain
}

// Podřízení manažera k danému dni přes celou hierarchii, s týmem z platného přiřazení (ADR-58).
export async function subordinates(db: Db | Tx, managerId: string, date: string): Promise<{ userId: string; teamId: string | null }[]> {
  const rows = await sql<{ user_id: string; team_id: string | null }>`
    WITH RECURSIVE current AS (
      SELECT user_id, manager_id, team_id FROM org.assignments
      WHERE valid_from <= ${date}::date AND (valid_to IS NULL OR valid_to >= ${date}::date)
    ), tree AS (
      SELECT user_id, team_id, ARRAY[user_id] AS path FROM current WHERE manager_id = ${managerId}::uuid
      UNION ALL
      SELECT c.user_id, c.team_id, t.path || c.user_id FROM current c JOIN tree t ON c.manager_id = t.user_id
      WHERE NOT c.user_id = ANY(t.path) AND c.user_id <> ${managerId}::uuid
    )
    SELECT DISTINCT user_id, team_id FROM tree`.execute(db)
  return rows.rows.map((r) => ({ userId: r.user_id, teamId: r.team_id }))
}
