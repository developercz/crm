import { randomUUID } from 'node:crypto'
import type { Selectable } from 'kysely'
import { replayById, type ModuleDefinition, type RequestContext } from '../../platform/modules.js'
import type { Database, Db, Tx } from '../../platform/db.js'
import type { Job } from '../../platform/scheduler.js'
import { ROLES } from '../../platform/auth.js'
import { msg, problems } from '../../platform/problem.js'
import { cursorTime, decodeCursor, encodeCursor, etag, requireVersion, timeText } from '../../platform/http.js'
import { writeAudit } from '../../platform/audit.js'
import { readRolePermissions, writeRolePermissions } from '../../platform/permissions.js'
import { roleInUse } from '../processes/index.js'
import { QUEUE_PERMISSIONS } from '../processes/definitions.js'
import { syncRoleHolders } from '../../platform/users.js'
import type { ConfigKind } from '../../platform/config-package.js'

type ChangeRow = Selectable<Database['access.role_permission_changes']>
type Catalog = RequestContext['permissionCatalog']

// Pevné aggregate_id rolí podle katalogu událostí (ADR-75).
const ROLE_AGGREGATE: Record<string, string> = Object.fromEntries(ROLES.map((r, i) => [r, `6f1c2a00-0000-4000-8000-0000000000${10 + i}`]))
const EXPIRY_DAYS = 7

const sortedDiff = (a: Set<string>, b: Set<string>) => [...a].filter((x) => !b.has(x)).sort()
const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null)

function defaults(catalog: Catalog, role: string): Set<string> {
  return new Set([...catalog].filter(([, v]) => v.roles.includes(role)).map(([k]) => k))
}

// Oprávnění jen pro integrační klienty (x-client-only) přiřadit roli nejde (ADR-252).
function rejectClientOnly(catalog: Catalog, permissions: string[]) {
  const bad = permissions.filter((p) => catalog.get(p)?.clientOnly)
  if (bad.length) throw problems.validation(bad.map((p) => ({ field: 'permissions', message: msg('api.access.opravneni_jen_pro_klienty', { p }) })))
}

async function roleState(db: Db | Tx, catalog: Catalog, role: string, forUpdate = false) {
  const row = await readRolePermissions(db, role, forUpdate)
  // Oprávnění jen pro integrační klienty roli nepatří ani z dříve uloženého řádku (ADR-252).
  const perms = row ? new Set(row.permissions.filter((p) => catalog.has(p) && !catalog.get(p)!.clientOnly)) : defaults(catalog, role)
  return { row, perms, version: row?.version ?? 1 }
}

async function toRolePermissions(db: Db | Tx, catalog: Catalog, role: string) {
  const { row, perms, version } = await roleState(db, catalog, role)
  const def = defaults(catalog, role)
  const pending = await db.selectFrom('access.role_permission_changes').select('id').where('role', '=', role).where('status', '=', 'pending').executeTakeFirst()
  return {
    role,
    permissions: [...perms].sort(),
    is_default: perms.size === def.size && [...perms].every((p) => def.has(p)),
    changed_by: row?.changed_by ?? null,
    changed_at: row ? iso(row.changed_at) : null,
    pending_change_id: pending?.id ?? null,
    version,
  }
}

function toChange(c: ChangeRow) {
  return {
    id: c.id,
    role: c.role,
    added: c.added,
    removed: c.removed,
    reason: c.reason,
    status: c.status,
    requested_by: c.requested_by,
    requested_at: iso(c.requested_at),
    expires_at: iso(c.expires_at),
    decided_by: c.decided_by,
    decided_at: iso(c.decided_at),
    decision_comment: c.decision_comment,
    version: c.version,
  }
}

// Zápis oprávnění role a událost settings.role_permissions_changed. Vrací novou verzi role.
async function applyRole(ctx: RequestContext, role: string, next: Set<string>, prev: Set<string>, version: number, changeId: string | null, reason: string) {
  const tx = ctx.db as Tx
  const newVersion = version + 1
  await writeRolePermissions(tx, { role, permissions: [...next].sort(), version: newVersion, changedBy: ctx.principal.id })
  const added = sortedDiff(next, prev)
  const removed = sortedDiff(prev, next)
  await ctx.events.write(tx, {
    type: 'settings.role_permissions_changed',
    aggregateType: 'role_permissions',
    aggregateId: ROLE_AGGREGATE[role]!,
    aggregateVersion: newVersion,
    actor: { type: 'user', id: ctx.principal.id },
    correlationId: ctx.correlationId,
    data: { role, added, removed, change_id: changeId },
  })
  await writeAudit(tx, { actorType: 'user', actorId: ctx.principal.id, action: 'settings.role_permissions_changed', entityType: 'role', entityId: role, changedFields: [...added, ...removed], reason, correlationId: ctx.correlationId })
  // Každý zápis oprávnění role přepočte držitele citlivých oprávnění, schválené přidělení tak hned zapíše nového držitele (ADR-90).
  await syncRoleHolders(tx, ctx.permissionCatalog, ctx.events, { role, actor: { type: 'user', id: ctx.principal.id }, correlationId: ctx.correlationId })
  return newVersion
}

async function decided(ctx: RequestContext | null, tx: Tx, c: ChangeRow, status: string, emit: (input: Parameters<RequestContext['events']['write']>[1]) => Promise<unknown>) {
  await emit({
    type: 'settings.role_change_decided',
    aggregateType: 'role_permission_change',
    aggregateId: c.id,
    aggregateVersion: c.version + 1,
    actor: ctx ? { type: 'user', id: ctx.principal.id } : { type: 'system', id: null },
    correlationId: ctx?.correlationId ?? `job:${c.id}`,
    data: { change_id: c.id, role: c.role, status },
  })
}

async function loadChange(ctx: RequestContext, id: string, forUpdate: boolean) {
  let q = ctx.db.selectFrom('access.role_permission_changes').selectAll().where('id', '=', id)
  if (forUpdate) q = q.forUpdate()
  const c = await q.executeTakeFirst()
  if (!c) throw problems.notFound()
  return c
}

// Neschválená žádost po 7 dnech vyprší (ADR-78).
const expiryJob: Job = {
  name: 'access.role_change_expiry',
  intervalSeconds: 300,
  async run(job) {
    const due = await job.tx.selectFrom('access.role_permission_changes').selectAll().where('status', '=', 'pending').where('expires_at', '<', new Date()).forUpdate().skipLocked().execute()
    for (const c of due) {
      await job.tx.updateTable('access.role_permission_changes').set({ status: 'expired', version: c.version + 1 }).where('id', '=', c.id).execute()
      await job.event({ type: 'settings.role_change_decided', aggregateType: 'role_permission_change', aggregateId: c.id, aggregateVersion: c.version + 1, data: { change_id: c.id, role: c.role, status: 'expired' } })
      await job.audit('settings.role_change_expired', 'role_permission_change', c.id)
    }
    return due.length
  },
}

// Oprávnění rolí jako položka balíčku konfigurace (ADR-211). Role uživatelům v balíčku nejsou, ty jdou přes Terraform (ADR-90).
// Citlivá část změny se zapíše hned, protože import s citlivou změnou se aplikuje až po schválení druhou osobou s crm:settings:admin
// (ADR-78). Ověření oprávnění, katalogu, role admin a fronty role jsou stejná jako u ruční změny.
const roleConfigKind: ConfigKind = {
  kind: 'role',
  order: 1,
  readOperation: 'listRolePermissions',
  archivable: false,
  label: (i) => i.key,
  async export(ctx) {
    const items = []
    for (const role of ROLES) {
      const { perms } = await roleState(ctx.db, ctx.permissionCatalog, role)
      items.push({ key: role, status: 'active' as const, data: { permissions: [...perms].sort() } })
    }
    return { items, skipped: [] }
  },
  async apply(ctx, item, _current, _refs, note) {
    const role = item.key
    if (!(ROLES as readonly string[]).includes(role)) throw problems.validation([{ field: 'key', message: msg('api.access.neznama_role', { role }) }])
    const permissions = item.data.permissions as string[]
    // Stejné oprávnění jako ruční změna role.
    ctx.asOperation('replaceRolePermissions', { params: { role }, body: { permissions, reason: note } })
    const tx = ctx.db as Tx
    const catalog = ctx.permissionCatalog
    const unknown = permissions.filter((p) => !catalog.has(p))
    if (unknown.length) throw problems.validation(unknown.map((p) => ({ field: 'permissions', message: msg('api.access.nezname_opravneni', { p }) })))
    rejectClientOnly(catalog, permissions)
    const wanted = new Set(permissions)
    if (role === 'admin' && !wanted.has('crm:settings:admin')) throw problems.validation([{ field: 'permissions', message: msg('api.access.roli_admin_nelze_odebrat') }])
    const state = await roleState(tx, catalog, role, true)
    const removed = sortedDiff(state.perms, wanted)
    const queueRemoved = QUEUE_PERMISSIONS.find((p) => removed.includes(p))
    if (queueRemoved && (await roleInUse(tx, role))) throw problems.conflict(msg('api.access.roli_pouziva_pravidlo_slev', { p: queueRemoved }))
    const pending = await tx.selectFrom('access.role_permission_changes').select('id').where('role', '=', role).where('status', '=', 'pending').executeTakeFirst()
    if (pending) throw problems.conflict(msg('api.access.na_roli_uz_ceka'))
    if (!removed.length && !sortedDiff(wanted, state.perms).length) return
    await applyRole(ctx, role, wanted, state.perms, state.version, null, note)
  },
  sensitive(ctx, current, next) {
    const before = new Set((current?.data.permissions ?? []) as string[])
    const after = new Set((next?.data.permissions ?? []) as string[])
    return [...sortedDiff(after, before), ...sortedDiff(before, after)].filter((p) => ctx.permissionCatalog.get(p)?.sensitive === true).sort()
  },
}

export const accessModule: ModuleDefinition = {
  id: 'access',
  category: 'platform',
  dependsOn: ['platform', 'processes'],
  migrations: 'access',
  personalData: false,
  erasurePhase: null,
  // Klasifikace sloupců pro anonymizaci kopie databáze v sandboxu (ADR-213).
  anonymization: {
    personal: {},
    safe: [
      'access.role_permission_changes.added',
      'access.role_permission_changes.decision_comment',
      'access.role_permission_changes.reason',
      'access.role_permission_changes.removed',
      'access.role_permission_changes.role',
      'access.role_permission_changes.status',
    ],
  },
  jobs: [expiryJob],
  configKinds: [roleConfigKind],
  // Opakování podle klíče idempotence čte aktuální stav záznamu (ADR-142).
  replays: {
    decideRolePermissionChange: replayById('getRolePermissionChange'),
    withdrawRolePermissionChange: replayById('getRolePermissionChange'),
  },
  operations: {
    async listRolePermissions(ctx) {
      const items = []
      for (const role of ROLES) items.push(await toRolePermissions(ctx.db, ctx.permissionCatalog, role))
      return { status: 200, body: { items } }
    },

    // Necitlivá část změny se použije hned, citlivá vytvoří žádost pro druhou osobu (ADR-78, ADR-90, ADR-101).
    async replaceRolePermissions(ctx) {
      const tx = ctx.db as Tx
      const role: string = ctx.params.role
      const catalog = ctx.permissionCatalog
      const b = ctx.body
      const unknown = (b.permissions as string[]).filter((p) => !catalog.has(p))
      if (unknown.length) throw problems.validation(unknown.map((p) => ({ field: 'permissions', message: msg('api.access.nezname_opravneni', { p }) })))
      rejectClientOnly(catalog, b.permissions)
      const wanted = new Set<string>(b.permissions)
      if (role === 'admin' && !wanted.has('crm:settings:admin')) throw problems.validation([{ field: 'permissions', message: msg('api.access.roli_admin_nelze_odebrat') }])
      const state = await roleState(tx, catalog, role, true)
      requireVersion(ctx.ifMatch, state.version)
      const added = sortedDiff(wanted, state.perms)
      const removed = sortedDiff(state.perms, wanted)
      // Fronta role v pravidle slev nebo definici potřebuje obě oprávnění práce z fronty (ADR-76, ADR-175).
      const queueRemoved = QUEUE_PERMISSIONS.find((p) => removed.includes(p))
      if (queueRemoved && (await roleInUse(tx, role))) {
        throw problems.conflict(msg('api.access.roli_pouziva_pravidlo_slev', { p: queueRemoved }))
      }
      const sensitive = (p: string) => catalog.get(p)?.sensitive === true
      const plainNext = new Set([...state.perms].filter((p) => !(removed.includes(p) && !sensitive(p))))
      for (const p of added.filter((x) => !sensitive(x))) plainNext.add(p)
      const sensAdded = added.filter(sensitive)
      const sensRemoved = removed.filter(sensitive)
      let version = state.version
      if (added.length + removed.length > sensAdded.length + sensRemoved.length) {
        version = await applyRole(ctx, role, plainNext, state.perms, state.version, null, b.reason)
      }
      if (!sensAdded.length && !sensRemoved.length) {
        return { status: 200, body: await toRolePermissions(tx, catalog, role), headers: { ETag: etag(version) } }
      }
      const id = randomUUID()
      const change = await tx
        .insertInto('access.role_permission_changes')
        .values({ id, role, added: sensAdded, removed: sensRemoved, reason: b.reason, status: 'pending', requested_by: ctx.principal.id, expires_at: new Date(Date.now() + EXPIRY_DAYS * 86_400_000), version: 1 })
        .returningAll()
        .executeTakeFirstOrThrow()
        .catch((e) => {
          if (e?.code === '23505') throw problems.conflict(msg('api.access.na_roli_uz_ceka'))
          throw e
        })
      await ctx.events.write(tx, {
        type: 'settings.role_change_requested',
        aggregateType: 'role_permission_change',
        aggregateId: id,
        aggregateVersion: 1,
        actor: { type: 'user', id: ctx.principal.id },
        correlationId: ctx.correlationId,
        data: { change_id: id, role, added: sensAdded, removed: sensRemoved },
      })
      await writeAudit(tx, { actorType: 'user', actorId: ctx.principal.id, action: 'settings.role_change_requested', entityType: 'role_permission_change', entityId: id, changedFields: [...sensAdded, ...sensRemoved], reason: b.reason, correlationId: ctx.correlationId })
      // 202 nese ETag role, verze žádosti je v těle (ADR-101).
      return { status: 202, body: toChange(change), headers: { ETag: etag(version) } }
    },

    async listRolePermissionChanges(ctx) {
      const limit: number = ctx.query.limit
      const cursor = decodeCursor(ctx.query.cursor)
      let q = ctx.db.selectFrom('access.role_permission_changes').selectAll().select(timeText('requested_at'))
      if (ctx.query.status) q = q.where('status', '=', ctx.query.status)
      if (cursor) {
        const t = cursorTime(cursor.t)
        q = q.where((eb) => eb.or([eb('requested_at', '<', t), eb.and([eb('requested_at', '=', t), eb('id', '<', cursor.id)])]))
      }
      const rows = await q.orderBy('requested_at', 'desc').orderBy('id', 'desc').limit(limit + 1).execute()
      const page = rows.slice(0, limit)
      const last = page.at(-1)
      return { status: 200, body: { items: page.map(toChange), next_cursor: rows.length > limit && last ? encodeCursor({ t: last.cursor_t, id: last.id }) : null } }
    },

    async getRolePermissionChange(ctx) {
      const c = await loadChange(ctx, ctx.params.id, false)
      return { status: 200, body: toChange(c), headers: { ETag: etag(c.version) } }
    },

    // Schvaluje jiný držitel crm:settings:admin než žadatel. Schválení použije citlivou část na aktuální stav role (ADR-78, ADR-90).
    async decideRolePermissionChange(ctx) {
      const tx = ctx.db as Tx
      const c = await loadChange(ctx, ctx.params.id, true)
      requireVersion(ctx.ifMatch, c.version)
      if (c.status !== 'pending') throw problems.invalidTransition(msg('api.access.zadost_je_ukoncena'))
      if (c.requested_by === ctx.principal.id) throw problems.notAllowed(msg('api.access.approver_must_differ'))
      const b = ctx.body
      if (b.decision === 'reject' && !b.comment) throw problems.validation([{ field: 'comment', message: msg('api.access.povinne_pro_reject') }])
      const status = b.decision === 'approve' ? 'approved' : 'rejected'
      if (status === 'approved') {
        const state = await roleState(tx, ctx.permissionCatalog, c.role, true)
        const next = new Set([...state.perms].filter((p) => !c.removed.includes(p)))
        for (const p of c.added) next.add(p)
        if (c.role === 'admin' && !next.has('crm:settings:admin')) throw problems.conflict(msg('api.access.roli_admin_nelze_odebrat'))
        await applyRole(ctx, c.role, next, state.perms, state.version, c.id, c.reason)
      }
      const updated = await tx
        .updateTable('access.role_permission_changes')
        .set({ status, decided_by: ctx.principal.id, decided_at: new Date(), decision_comment: b.comment ?? null, version: c.version + 1 })
        .where('id', '=', c.id)
        .returningAll()
        .executeTakeFirstOrThrow()
      await decided(ctx, tx, c, status, (input) => ctx.events.write(tx, input))
      await writeAudit(tx, { actorType: 'user', actorId: ctx.principal.id, action: `settings.role_change_${status}`, entityType: 'role_permission_change', entityId: c.id, changedFields: [], reason: b.comment ?? null, correlationId: ctx.correlationId })
      return { status: 200, body: toChange(updated), headers: { ETag: etag(updated.version) } }
    },

    async withdrawRolePermissionChange(ctx) {
      const tx = ctx.db as Tx
      const c = await loadChange(ctx, ctx.params.id, true)
      requireVersion(ctx.ifMatch, c.version)
      if (c.requested_by !== ctx.principal.id) throw problems.notAllowed(msg('api.access.only_requester'))
      if (c.status !== 'pending') throw problems.invalidTransition(msg('api.access.zadost_je_ukoncena'))
      const updated = await tx
        .updateTable('access.role_permission_changes')
        .set({ status: 'withdrawn', decision_comment: ctx.body.reason, version: c.version + 1 })
        .where('id', '=', c.id)
        .returningAll()
        .executeTakeFirstOrThrow()
      await decided(ctx, tx, c, 'withdrawn', (input) => ctx.events.write(tx, input))
      await writeAudit(tx, { actorType: 'user', actorId: ctx.principal.id, action: 'settings.role_change_withdrawn', entityType: 'role_permission_change', entityId: c.id, changedFields: [], reason: ctx.body.reason, correlationId: ctx.correlationId })
      return { status: 200, body: toChange(updated), headers: { ETag: etag(updated.version) } }
    },
  },
}
