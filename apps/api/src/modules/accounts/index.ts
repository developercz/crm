import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import type { ModuleDefinition, RequestContext } from '../../platform/modules.js'
import type { Database, Tx } from '../../platform/db.js'
import { visibleOwners } from '../../platform/permissions.js'
import { problems } from '../../platform/problem.js'
import { decodeCursor, encodeCursor, etag, requireVersion } from '../../platform/http.js'
import { writeAudit } from '../../platform/audit.js'

type Row = Database['core.accounts'] extends infer T ? { [K in keyof T]: any } : never

function toAccount(r: Row) {
  return {
    id: r.id,
    name: r.name,
    ico: r.ico,
    dic: r.dic,
    erp_id: r.erp_id,
    owner_id: r.owner_id,
    status: r.status,
    merged_into_id: r.merged_into_id,
    custom: r.custom ?? {},
    version: r.version,
    created_at: new Date(r.created_at).toISOString(),
    updated_at: new Date(r.updated_at).toISOString(),
  }
}

const actor = (ctx: RequestContext) => ({ type: 'user' as const, id: ctx.principal.id })

// Záznam mimo rozsah dat se tváří jako neexistující (ADR-28).
async function loadVisible(ctx: RequestContext, id: string, forUpdate: boolean): Promise<Row> {
  let q = ctx.db.selectFrom('core.accounts').selectAll().where('id', '=', id)
  if (forUpdate) q = q.forUpdate()
  const row = (await q.executeTakeFirst()) as Row | undefined
  if (!row) throw problems.notFound()
  const owners = await visibleOwners(ctx.db, ctx.principal, await ctx.policies.today())
  if (owners && !owners.includes(row.owner_id)) throw problems.notFound()
  return row
}

function assertWritable(row: Row) {
  if (row.merged_into_id) throw problems.conflict('Firma je sloučená do jiné firmy (ADR-68)')
  if (row.status === 'archived') throw problems.conflict('Firma je archivovaná')
}

export const accountsModule: ModuleDefinition = {
  id: 'core',
  category: 'domain',
  dependsOn: ['platform', 'org'],
  migrations: 'core',
  personalData: false,
  erasurePhase: null,
  operations: {
    async listAccounts(ctx) {
      const limit: number = ctx.query.limit
      const cursor = decodeCursor(ctx.query.cursor)
      const owners = await visibleOwners(ctx.db, ctx.principal, await ctx.policies.today())
      let q = ctx.db.selectFrom('core.accounts').selectAll()
      if (owners) q = q.where('owner_id', 'in', owners)
      if (ctx.query.q) {
        const term = String(ctx.query.q)
        q = q.where((eb) =>
          eb.or([eb(sql`lower(name)`, 'like', `${term.toLowerCase().replace(/[%_\\]/g, '\\$&')}%`), eb('ico', '=', term)]),
        )
      }
      if (cursor) {
        q = q.where((eb) =>
          eb.or([
            eb('created_at', '<', new Date(cursor.t)),
            eb.and([eb('created_at', '=', new Date(cursor.t)), eb('id', '<', cursor.id)]),
          ]),
        )
      }
      const rows = (await q.orderBy('created_at', 'desc').orderBy('id', 'desc').limit(limit + 1).execute()) as Row[]
      const page = rows.slice(0, limit)
      const last = page.at(-1)
      return {
        status: 200,
        body: {
          items: page.map(toAccount),
          next_cursor: rows.length > limit && last ? encodeCursor({ t: new Date(last.created_at).toISOString(), id: last.id }) : null,
        },
      }
    },

    async createAccount(ctx) {
      const tx = ctx.db as Tx
      const id = randomUUID()
      const b = ctx.body
      const row = (await tx
        .insertInto('core.accounts')
        .values({
          id,
          name: b.name,
          ico: b.ico ?? null,
          dic: null,
          erp_id: null,
          owner_id: b.owner_id,
          status: 'active',
          merged_into_id: null,
          custom: JSON.stringify(b.custom ?? {}),
          version: 1,
        })
        .returningAll()
        .executeTakeFirstOrThrow()
        .catch((e) => {
          if (e?.code === '23505') throw problems.conflict('Aktivní firma se stejným IČO už existuje (ADR-55)')
          throw e
        })) as Row
      await ctx.events.write(tx, {
        type: 'account.created',
        aggregateType: 'account',
        aggregateId: id,
        aggregateVersion: 1,
        actor: actor(ctx),
        correlationId: ctx.correlationId,
        data: { account_id: id, owner_id: row.owner_id },
      })
      await writeAudit(tx, {
        actorType: 'user',
        actorId: ctx.principal.id,
        action: 'account.created',
        entityType: 'account',
        entityId: id,
        changedFields: Object.keys(b),
        correlationId: ctx.correlationId,
      })
      return { status: 201, body: toAccount(row), headers: { ETag: etag(1) } }
    },

    async getAccount(ctx) {
      const row = await loadVisible(ctx, ctx.params.id, false)
      return { status: 200, body: toAccount(row), headers: { ETag: etag(row.version) } }
    },

    async updateAccount(ctx) {
      const tx = ctx.db as Tx
      const row = await loadVisible(ctx, ctx.params.id, true)
      requireVersion(ctx.ifMatch, row.version)
      assertWritable(row)
      const b = ctx.body
      const changes: Record<string, unknown> = {}
      if (b.name !== undefined && b.name !== row.name) changes.name = b.name
      if (b.owner_id !== undefined && b.owner_id !== row.owner_id) changes.owner_id = b.owner_id
      if (b.custom !== undefined && JSON.stringify(b.custom) !== JSON.stringify(row.custom)) changes.custom = JSON.stringify(b.custom)
      const changed = Object.keys(changes)
      if (!changed.length) return { status: 200, body: toAccount(row), headers: { ETag: etag(row.version) } }
      const version = row.version + 1
      const updated = (await tx
        .updateTable('core.accounts')
        .set({ ...changes, version, updated_at: new Date() })
        .where('id', '=', row.id)
        .returningAll()
        .executeTakeFirstOrThrow()) as Row
      await ctx.events.write(tx, {
        type: 'account.updated',
        aggregateType: 'account',
        aggregateId: row.id,
        aggregateVersion: version,
        actor: actor(ctx),
        correlationId: ctx.correlationId,
        data: { account_id: row.id, changed_fields: changed },
      })
      await writeAudit(tx, {
        actorType: 'user',
        actorId: ctx.principal.id,
        action: 'account.updated',
        entityType: 'account',
        entityId: row.id,
        changedFields: changed,
        correlationId: ctx.correlationId,
      })
      return { status: 200, body: toAccount(updated), headers: { ETag: etag(version) } }
    },

    async archiveAccount(ctx) {
      const tx = ctx.db as Tx
      const row = await loadVisible(ctx, ctx.params.id, true)
      requireVersion(ctx.ifMatch, row.version)
      if (row.status === 'archived') throw problems.invalidTransition('Firma už je archivovaná')
      const version = row.version + 1
      const updated = (await tx
        .updateTable('core.accounts')
        .set({ status: 'archived', version, updated_at: new Date() })
        .where('id', '=', row.id)
        .returningAll()
        .executeTakeFirstOrThrow()) as Row
      await ctx.events.write(tx, {
        type: 'account.archived',
        aggregateType: 'account',
        aggregateId: row.id,
        aggregateVersion: version,
        actor: actor(ctx),
        correlationId: ctx.correlationId,
        data: { account_id: row.id },
      })
      await writeAudit(tx, {
        actorType: 'user',
        actorId: ctx.principal.id,
        action: 'account.archived',
        entityType: 'account',
        entityId: row.id,
        changedFields: ['status'],
        correlationId: ctx.correlationId,
      })
      return { status: 200, body: toAccount(updated), headers: { ETag: etag(version) } }
    },
  },
}
