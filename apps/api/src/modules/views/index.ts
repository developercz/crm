import { randomUUID } from 'node:crypto'
import type { Selectable } from 'kysely'
import { refById, type ModuleDefinition, type ReplayRef, type ReplaySpec, type RequestContext } from '../../platform/modules.js'
import type { Database, Tx } from '../../platform/db.js'
import type { FieldError } from '../../platform/problem.js'
import { msg, problems } from '../../platform/problem.js'
import { etag, requireVersion } from '../../platform/http.js'
import { writeAudit } from '../../platform/audit.js'
import { currentTeam, isActiveTeam } from '../org/index.js'
import { checkTranslations } from '../settings/index.js'

type Row = Selectable<Database['views.views']>
type Entity = Row['entity_type']

// Filtry pohledu jsou parametry operace seznamu daného typu (ADR-121). Nový filtr seznamu je tak hned použitelný v pohledu.
const LIST_OPERATION: Record<Entity, string> = { account: 'listAccounts', contact: 'listContacts', lead: 'listLeads', deal: 'listDeals' }
// Stránkování do pohledu nepatří a volný text by do nastavení zanesl osobní údaje.
const NOT_STORED = new Set(['limit', 'cursor', 'q'])
const ADMIN = 'crm:settings:admin'

function toView(r: Row) {
  return {
    id: r.id,
    entity_type: r.entity_type,
    name: r.name,
    name_translations: (r.name_translations ?? {}) as Record<string, string>,
    visibility: r.visibility,
    team_id: r.team_id,
    filters: (r.filters ?? {}) as Record<string, unknown>,
    columns: (r.columns ?? []) as string[],
    created_by: r.created_by,
    status: r.status,
    version: r.version,
  }
}

function checkFilters(ctx: RequestContext, entity: Entity, filters: Record<string, unknown> | undefined): void {
  if (!filters) return
  const operation = LIST_OPERATION[entity]
  const allowed = new Set(ctx.queryParams.names(operation).filter((n) => !NOT_STORED.has(n)))
  const errors: FieldError[] = Object.keys(filters)
    .filter((k) => !allowed.has(k))
    .map((k) => ({ field: `filters.${k}`, message: msg('api.views.filtr_neni_parametrem_seznamu') }))
  // Validuje se kopie, protože validátor parametrů převádí typy a doplňuje výchozí hodnoty. Uloží se hodnoty, jak přišly.
  const known = Object.fromEntries(Object.entries(filters).filter(([k]) => allowed.has(k)))
  for (const e of ctx.queryParams.validate(operation, structuredClone(known))) errors.push({ ...e, field: `filters.${e.field}` })
  if (errors.length) throw problems.validation(errors)
}

// Soukromý pohled vidí jen autor, pohled týmu členové týmu k dnešnímu dni a správci. Ostatní dostanou 404.
function visible(ctx: RequestContext, r: Row, team: string | null): boolean {
  if (r.visibility === 'private') return r.created_by === ctx.principal.id
  return ctx.principal.has(ADMIN) || r.team_id === team
}

// Pohled týmu spravuje jen správce, soukromý jen autor.
async function loadForChange(ctx: RequestContext, id: string): Promise<Row> {
  const r = await ctx.db.selectFrom('views.views').selectAll().where('id', '=', id).forUpdate().executeTakeFirst()
  if (!r || !visible(ctx, r, await myTeam(ctx))) throw problems.notFound()
  if (r.visibility === 'team' && !ctx.principal.has(ADMIN)) throw problems.forbidden([ADMIN])
  return r
}

const myTeam = async (ctx: RequestContext) => currentTeam(ctx.db, ctx.principal.id, await ctx.policies.today())

// Pohled pro opakování createView a archiveView (ADR-142). Kontrakt nemá čtení jednoho pohledu, viditelnost je stejná
// jako u seznamu, včetně archivovaného pohledu, který opakování archivace vrací.
async function readView(ctx: RequestContext, ref: ReplayRef) {
  const r = await ctx.db.selectFrom('views.views').selectAll().where('id', '=', ref.resourceId!).executeTakeFirst()
  if (!r || !visible(ctx, r, await myTeam(ctx))) throw problems.notFound()
  return { status: 200, body: toView(r), headers: { ETag: etag(r.version) } }
}
const replayView: ReplaySpec = { ref: refById, read: readView }

// Změny pohledů týmu se auditují, soukromé pohledy jsou osobní nastavení.
async function auditTeam(ctx: RequestContext, r: Row, action: string, fields: string[]) {
  if (r.visibility !== 'team') return
  await writeAudit(ctx.db, { actorType: 'user', actorId: ctx.principal.id, action, entityType: 'view', entityId: r.id, changedFields: fields, correlationId: ctx.correlationId })
}

export const viewsModule: ModuleDefinition = {
  id: 'views',
  category: 'domain',
  dependsOn: ['platform', 'org', 'settings'],
  migrations: 'views',
  personalData: false,
  erasurePhase: null,
  // Klasifikace sloupců pro anonymizaci kopie databáze v sandboxu (ADR-213).
  anonymization: {
    personal: {
      'views.views.filters': 'reset_object',
      'views.views.name': 'text',
    },
    safe: [
      'views.views.columns',
      'views.views.entity_type',
      'views.views.name_translations',
      'views.views.status',
      'views.views.visibility',
    ],
  },
  replays: { createView: replayView, archiveView: replayView },
  operations: {
    async listViews(ctx) {
      const entity = ctx.query.entity_type as Entity
      const team = await myTeam(ctx)
      const admin = ctx.principal.has(ADMIN)
      const rows = await ctx.db
        .selectFrom('views.views')
        .selectAll()
        .where('entity_type', '=', entity)
        .where('status', '=', 'active')
        .where((eb) =>
          eb.or([
            eb.and([eb('visibility', '=', 'private'), eb('created_by', '=', ctx.principal.id)]),
            ...(admin ? [eb('visibility', '=', 'team')] : team ? [eb.and([eb('visibility', '=', 'team'), eb('team_id', '=', team)])] : []),
          ]),
        )
        .orderBy('name')
        .orderBy('id')
        .execute()
      return { status: 200, body: { items: rows.map(toView) } }
    },

    async createView(ctx) {
      const b = ctx.body
      if (b.visibility === 'team') {
        if (!ctx.principal.has(ADMIN)) throw problems.forbidden([ADMIN])
        if (!b.team_id || !(await isActiveTeam(ctx.db, b.team_id))) throw problems.validation([{ field: 'team_id', message: msg('api.views.tym_neexistuje_nebo_neni') }])
      } else if (b.team_id) {
        throw problems.validation([{ field: 'team_id', message: msg('api.views.tym_jen_u_pohledu_tymu') }])
      }
      checkFilters(ctx, b.entity_type, b.filters)
      await checkTranslations(ctx, 'name_translations', b.name_translations)
      const row = await (ctx.db as Tx)
        .insertInto('views.views')
        .values({
          id: randomUUID(),
          entity_type: b.entity_type,
          name: b.name,
          name_translations: JSON.stringify(b.name_translations ?? {}),
          visibility: b.visibility,
          team_id: b.visibility === 'team' ? b.team_id : null,
          filters: JSON.stringify(b.filters ?? {}),
          columns: JSON.stringify(b.columns ?? []),
          created_by: ctx.principal.id,
          status: 'active',
          version: 1,
        })
        .returningAll()
        .executeTakeFirstOrThrow()
      await auditTeam(ctx, row, 'view.created', Object.keys(b))
      return { status: 201, body: toView(row), headers: { ETag: etag(1) } }
    },

    async updateView(ctx) {
      const r = await loadForChange(ctx, ctx.params.id)
      requireVersion(ctx.ifMatch, r.version)
      if (r.status === 'archived') throw problems.conflict(msg('api.views.pohled_je_archivovany'))
      const b = ctx.body
      checkFilters(ctx, r.entity_type, b.filters)
      await checkTranslations(ctx, 'name_translations', b.name_translations)
      const changes: Record<string, unknown> = {}
      if (b.name !== undefined && b.name !== r.name) changes.name = b.name
      for (const k of ['name_translations', 'filters', 'columns'] as const) {
        if (b[k] !== undefined && JSON.stringify(b[k]) !== JSON.stringify(r[k])) changes[k] = JSON.stringify(b[k])
      }
      const changed = Object.keys(changes)
      if (!changed.length) return { status: 200, body: toView(r), headers: { ETag: etag(r.version) } }
      const updated = await (ctx.db as Tx)
        .updateTable('views.views')
        .set({ ...changes, version: r.version + 1, updated_at: new Date() })
        .where('id', '=', r.id)
        .returningAll()
        .executeTakeFirstOrThrow()
      await auditTeam(ctx, updated, 'view.updated', changed)
      return { status: 200, body: toView(updated), headers: { ETag: etag(updated.version) } }
    },

    async archiveView(ctx) {
      const r = await loadForChange(ctx, ctx.params.id)
      requireVersion(ctx.ifMatch, r.version)
      if (r.status === 'archived') throw problems.conflict(msg('api.views.pohled_je_archivovany'))
      const updated = await (ctx.db as Tx)
        .updateTable('views.views')
        .set({ status: 'archived', version: r.version + 1, updated_at: new Date() })
        .where('id', '=', r.id)
        .returningAll()
        .executeTakeFirstOrThrow()
      await auditTeam(ctx, updated, 'view.archived', ['status'])
      return { status: 200, body: toView(updated), headers: { ETag: etag(updated.version) } }
    },
  },
}
