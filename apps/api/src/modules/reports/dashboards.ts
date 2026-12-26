import { randomUUID } from 'node:crypto'
import type { Selectable } from 'kysely'
import { refById, type OperationHandler, type ReplaySpec, type RequestContext } from '../../platform/modules.js'
import type { Database, Tx } from '../../platform/db.js'
import { msg, ProblemError, problems, type FieldError } from '../../platform/problem.js'
import { etag, requireVersion } from '../../platform/http.js'
import { writeAudit } from '../../platform/audit.js'
import type { CatalogEntity, DashboardFilterKey } from '../../platform/reports.js'
import { isActiveTeam } from '../org/index.js'
import { checkTranslations } from '../settings/index.js'
import { ADMIN, SHARE, auditShared, checkNewOwner, listCondition, myTeam, ownerOf, readable, requireManage, requireTransfer, visible } from './access.js'
import { dateRangeValid, type CheckedDefinition, type Definition, type ReportFilter } from './definition.js'
import { evaluate, type EvalSources } from './evaluate.js'

// Dashboardy (ADR-190, ADR-191). Dashboard je záznam modulu reports: rozložení komponent nad uloženými reporty a výchozí
// filtr, bez dat. Každá komponenta se vyhodnocuje samostatným požadavkem s oprávněními a rozsahem dat spouštějícího
// a s kvótou jako spuštění reportu, takže dashboard s N komponentami stojí stejně jako N spuštění a kvótu neobejde.

type DashRow = Selectable<Database['reports.dashboards']>
type ReportRow = Selectable<Database['reports.reports']>
// Relativní období, nebo pevné období od a do (ADR-195).
type Period = { unit: 'day' | 'week' | 'month' | 'quarter' | 'year'; offset: number } | { from: string; to: string }
type RecordKind = 'account' | 'contact' | 'lead' | 'deal'
export type DashboardFilter = { period?: Period | null; team_id?: string | null; owner?: string | null; legal_entity_id?: string | null; record?: { kind: RecordKind; id: string } | null }
export type Component = { id: string; report_id: string; x: number; y: number; w: number; h: number; period_field?: string | null }
type FilterPart = 'period' | 'team' | 'owner' | 'legal_entity' | 'record'
type Check = (ctx: RequestContext, def: Definition, extra: ReportFilter[], saved: boolean, path: string, extraPath?: string) => CheckedDefinition

const GRID_COLUMNS = 12

// Filtr dashboardu jako dodatečné filtry spuštění podle dashboard_filters entity v katalogu. Část filtru, pro kterou
// entita pole nemá, se nepoužije a výsledek ji uvede v ignored_filters. Dodatečné filtry rozsah dat nerozšíří (ADR-185).
export function dashboardFilters(entity: CatalogEntity, filter: DashboardFilter, component: Pick<Component, 'period_field'>) {
  const df = entity.dashboardFilters
  const filters: ReportFilter[] = []
  const applied: FilterPart[] = []
  const ignored: FilterPart[] = []
  const use = (part: FilterPart, field: string | null | undefined, f: Omit<ReportFilter, 'field'>) => {
    if (!field) return void ignored.push(part)
    filters.push({ field, ...f })
    applied.push(part)
  }
  if (filter.period) use('period', component.period_field === undefined ? df.period : component.period_field, { operator: 'in_period', value: filter.period })
  if (filter.team_id) use('team', df.owner, { operator: 'in_team', value: filter.team_id })
  if (filter.owner) use('owner', df.owner, filter.owner === 'current_user' ? { operator: 'is_current_user' } : { operator: 'eq', value: filter.owner })
  if (filter.legal_entity_id) use('legal_entity', df.legal_entity, { operator: 'eq', value: filter.legal_entity_id })
  if (filter.record) use('record', df[filter.record.kind as DashboardFilterKey], { operator: 'eq', value: filter.record.id })
  return { filters, applied, ignored }
}

const reportInfo = (r: ReportRow | undefined, readable: boolean) => {
  if (!r || !readable) return { available: false, reason: 'not_found' }
  if (r.status === 'archived') return { available: false, reason: 'archived' }
  const def = r.definition as Definition
  return { available: true, reason: null, name: r.name, name_translations: (r.name_translations ?? {}) as Record<string, string>, entity: def.entity, display: def.display ?? { type: 'table' } }
}

export function dashboardOperations(deps: EvalSources, check: Check): { operations: Record<string, OperationHandler>; replays: Record<string, ReplaySpec> } {
  // Reporty komponent, jak je vidí čtenář: nedostupný report nese jen důvod, ne název, aby dashboard neprozradil cizí report.
  async function toDashboard(ctx: RequestContext, d: DashRow, team: string | null) {
    const components = d.components as Component[]
    const ids = [...new Set(components.map((c) => c.report_id))]
    const reports = ids.length ? await ctx.db.selectFrom('reports.reports').selectAll().where('id', 'in', ids).execute() : []
    const byId = new Map(reports.map((r) => [r.id, r]))
    return {
      id: d.id,
      name: d.name,
      name_translations: (d.name_translations ?? {}) as Record<string, string>,
      description: d.description,
      visibility: d.visibility,
      team_id: d.team_id,
      filter: d.filter as DashboardFilter,
      components: components.map((c) => {
        const r = byId.get(c.report_id)
        return { ...c, report: reportInfo(r, !!r && visible(ctx, r, team)) }
      }),
      created_by: d.created_by,
      owner_id: ownerOf(d),
      status: d.status,
      version: d.version,
      created_at: new Date(d.created_at).toISOString(),
      updated_at: new Date(d.updated_at).toISOString(),
    }
  }

  async function load(ctx: RequestContext, id: string, forUpdate: boolean): Promise<{ row: DashRow; team: string | null }> {
    let q = ctx.db.selectFrom('reports.dashboards').selectAll().where('id', '=', id)
    if (forUpdate) q = q.forUpdate()
    const row = await q.executeTakeFirst()
    const team = await myTeam(ctx)
    if (!row || !(forUpdate ? visible(ctx, row, team) : await readable(ctx, row, team))) throw problems.notFound()
    return { row, team }
  }

  const read = async (ctx: RequestContext, id: string, status = 200) => {
    const { row, team } = await load(ctx, id, false)
    return { status, body: await toDashboard(ctx, row, team), headers: { ETag: etag(row.version) } }
  }
  const replay: ReplaySpec = { ref: refById, read: (ctx, ref) => read(ctx, ref.resourceId!) }

  // Rozložení a reporty komponent. Report musí uvidět každý čtenář dashboardu, jinak by mu komponenta byla vždy nedostupná.
  async function checkComponents(ctx: RequestContext, audience: { visibility: DashRow['visibility']; team_id: string | null }, input: Component[], previousCount: number | null): Promise<Component[]> {
    const errors: FieldError[] = []
    const max = await ctx.policies.get<number>('dashboard_max_components')
    // Snížení politiky nepůsobí zpětně: úprava dashboardu nad stropem projde, když počet komponent nezvyšuje.
    if (input.length > max && (previousCount === null || input.length > previousCount)) errors.push({ field: 'components', message: msg('api.reports.prilis_mnoho_komponent', { max }) })
    const seen = new Set<string>()
    const components = input.map((c, i) => {
      const id = c.id ?? randomUUID()
      if (seen.has(id)) errors.push({ field: `components.${i}.id`, message: msg('api.reports.komponenta_dvakrat') })
      seen.add(id)
      if (c.x + c.w > GRID_COLUMNS) errors.push({ field: `components.${i}.w`, message: msg('api.reports.komponenta_mimo_mrizku', { columns: GRID_COLUMNS }) })
      return { ...c, id }
    })
    components.forEach((a, i) => {
      for (let j = 0; j < i; j++) {
        const b = components[j]!
        if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h) {
          errors.push({ field: `components.${i}`, message: msg('api.reports.komponenty_se_prekryvaji') })
          break
        }
      }
    })
    const ids = [...new Set(components.map((c) => c.report_id))]
    const reports = ids.length ? await ctx.db.selectFrom('reports.reports').selectAll().where('id', 'in', ids).execute() : []
    const byId = new Map(reports.map((r) => [r.id, r]))
    const team = await myTeam(ctx)
    components.forEach((c, i) => {
      const r = byId.get(c.report_id)
      const at = `components.${i}`
      if (!r || !visible(ctx, r, team)) return void errors.push({ field: `${at}.report_id`, message: msg('api.reports.report_komponenty_neexistuje') })
      if (r.status === 'archived') return void errors.push({ field: `${at}.report_id`, message: msg('api.reports.report_je_archivovany') })
      const forAudience = audience.visibility === 'private' || r.visibility === 'company' || (audience.visibility === 'team' && r.visibility === 'team' && r.team_id === audience.team_id)
      if (!forAudience) errors.push({ field: `${at}.report_id`, message: msg('api.reports.report_neuvidi_publikum') })
      if (c.period_field !== undefined && c.period_field !== null) {
        const entity = ctx.reportCatalog.entities.get((r.definition as Definition).entity)!
        const f = entity.fields.get(c.period_field)
        if (!f || !ctx.reportCatalog.types.get(f.type)!.operators.includes('in_period')) errors.push({ field: `${at}.period_field`, message: msg('api.reports.pole_obdobi_neplatne', { field: c.period_field }) })
      }
    })
    if (errors.length) throw problems.validation(errors)
    return components
  }

  async function checkFilter(ctx: RequestContext, filter: DashboardFilter | undefined) {
    if (filter?.period && 'from' in filter.period && !dateRangeValid(filter.period)) throw problems.validation([{ field: 'filter.period', message: msg('api.reports.obdobi_od_do') }])
    if (filter?.team_id && !(await isActiveTeam(ctx.db, filter.team_id))) throw problems.validation([{ field: 'filter.team_id', message: msg('api.reports.tym_neexistuje') }])
  }

  // Nedostupná komponenta je stav, ne chyba stránky (ADR-190). Odmítnutí kvůli oprávnění se audituje jako každé 403 (ADR-149).
  const unavailable = (componentId: string, reason: 'not_found' | 'archived' | 'forbidden' | 'module_disabled', missing: string[] = []) => ({
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    body: { component_id: componentId, status: 'unavailable', reason, missing_permissions: missing, applied_filters: [], ignored_filters: [], result: null },
  })

  const operations: Record<string, OperationHandler> = {
    async listDashboards(ctx) {
      const team = await myTeam(ctx)
      let q = ctx.db
        .selectFrom('reports.dashboards')
        .selectAll()
        .where('status', '=', 'active')
        .where(await listCondition(ctx, team))
      if (ctx.query.visibility) q = q.where('visibility', '=', ctx.query.visibility)
      const rows = await q.orderBy('name').orderBy('id').limit(500).execute()
      const items = []
      for (const r of rows) items.push(await toDashboard(ctx, r, team))
      return { status: 200, body: { items } }
    },

    async getDashboard(ctx) {
      return read(ctx, ctx.params.id)
    },

    async createDashboard(ctx) {
      const b = ctx.body as { name: string; name_translations?: Record<string, string>; description?: string | null; visibility: DashRow['visibility']; team_id?: string | null; filter?: DashboardFilter; components: Component[] }
      if (b.visibility === 'company' && !ctx.principal.has(ADMIN)) throw problems.forbidden([ADMIN])
      if (b.visibility === 'team') {
        if (!ctx.principal.has(SHARE)) throw problems.forbidden([SHARE])
        if (!b.team_id || !(await isActiveTeam(ctx.db, b.team_id))) throw problems.validation([{ field: 'team_id', message: msg('api.reports.tym_neexistuje') }])
        if (!ctx.principal.has(ADMIN) && b.team_id !== (await myTeam(ctx))) throw problems.validation([{ field: 'team_id', message: msg('api.reports.dashboard_tym_jen_vlastni') }])
      } else if (b.team_id) {
        throw problems.validation([{ field: 'team_id', message: msg('api.reports.tym_jen_u_tymu') }])
      }
      const audience = { visibility: b.visibility, team_id: b.visibility === 'team' ? b.team_id! : null }
      const components = await checkComponents(ctx, audience, b.components, null)
      await checkFilter(ctx, b.filter)
      await checkTranslations(ctx, 'name_translations', b.name_translations)
      const row = await (ctx.db as Tx)
        .insertInto('reports.dashboards')
        .values({
          id: randomUUID(),
          name: b.name,
          name_translations: JSON.stringify(b.name_translations ?? {}),
          description: b.description ?? null,
          visibility: b.visibility,
          team_id: audience.team_id,
          filter: JSON.stringify(b.filter ?? {}),
          components: JSON.stringify(components),
          created_by: ctx.principal.id,
          owned_by: ctx.principal.id,
          status: 'active',
          version: 1,
          updated_at: new Date(),
        })
        .returningAll()
        .executeTakeFirstOrThrow()
      await auditShared(ctx, row, 'dashboard', 'dashboard.created', Object.keys(b))
      return { status: 201, body: await toDashboard(ctx, row, await myTeam(ctx)), headers: { ETag: etag(1) } }
    },

    async updateDashboard(ctx) {
      const { row: d, team } = await load(ctx, ctx.params.id, true)
      requireManage(ctx, d)
      requireVersion(ctx.ifMatch, d.version)
      if (d.status === 'archived') throw problems.conflict(msg('api.reports.dashboard_je_archivovany'))
      const b = ctx.body as { name?: string; name_translations?: Record<string, string>; description?: string | null; filter?: DashboardFilter; components?: Component[] }
      const changes: Record<string, unknown> = {}
      if (b.components) {
        const components = await checkComponents(ctx, d, b.components, (d.components as Component[]).length)
        if (JSON.stringify(components) !== JSON.stringify(d.components)) changes.components = JSON.stringify(components)
      }
      await checkFilter(ctx, b.filter)
      await checkTranslations(ctx, 'name_translations', b.name_translations)
      if (b.name !== undefined && b.name !== d.name) changes.name = b.name
      if (b.description !== undefined && b.description !== d.description) changes.description = b.description
      for (const k of ['name_translations', 'filter'] as const) if (b[k] !== undefined && JSON.stringify(b[k]) !== JSON.stringify(d[k])) changes[k] = JSON.stringify(b[k])
      const changed = Object.keys(changes)
      if (!changed.length) return { status: 200, body: await toDashboard(ctx, d, team), headers: { ETag: etag(d.version) } }
      const updated = await (ctx.db as Tx)
        .updateTable('reports.dashboards')
        .set({ ...changes, version: d.version + 1, updated_at: new Date() })
        .where('id', '=', d.id)
        .returningAll()
        .executeTakeFirstOrThrow()
      await auditShared(ctx, updated, 'dashboard', 'dashboard.updated', changed)
      return { status: 200, body: await toDashboard(ctx, updated, team), headers: { ETag: etag(updated.version) } }
    },

    async archiveDashboard(ctx) {
      const { row: d, team } = await load(ctx, ctx.params.id, true)
      requireManage(ctx, d)
      requireVersion(ctx.ifMatch, d.version)
      if (d.status === 'archived') throw problems.conflict(msg('api.reports.dashboard_je_archivovany'))
      const updated = await (ctx.db as Tx)
        .updateTable('reports.dashboards')
        .set({ status: 'archived', version: d.version + 1, updated_at: new Date() })
        .where('id', '=', d.id)
        .returningAll()
        .executeTakeFirstOrThrow()
      await auditShared(ctx, updated, 'dashboard', 'dashboard.archived', ['status'])
      return { status: 200, body: await toDashboard(ctx, updated, team), headers: { ETag: etag(updated.version) } }
    },

    // Předání vlastnictví (ADR-194). Komponenty se nemění, nový vlastník soukromého dashboardu uvidí jen reporty, které vidí sám.
    async transferDashboard(ctx) {
      const row = await ctx.db.selectFrom('reports.dashboards').selectAll().where('id', '=', ctx.params.id).forUpdate().executeTakeFirst()
      if (!row) throw problems.notFound()
      const team = await myTeam(ctx)
      await requireTransfer(ctx, row, team)
      requireVersion(ctx.ifMatch, row.version)
      if (row.status === 'archived') throw problems.conflict(msg('api.reports.dashboard_je_archivovany'))
      const owner = (ctx.body as { owner_id: string }).owner_id
      if (owner === ownerOf(row)) return { status: 200, body: await toDashboard(ctx, row, team), headers: { ETag: etag(row.version) } }
      await checkNewOwner(ctx, row, owner)
      const updated = await (ctx.db as Tx)
        .updateTable('reports.dashboards')
        .set({ owned_by: owner, version: row.version + 1, updated_at: new Date() })
        .where('id', '=', row.id)
        .returningAll()
        .executeTakeFirstOrThrow()
      await auditShared(ctx, updated, 'dashboard', 'dashboard.transferred', ['owner_id'], true)
      return { status: 200, body: await toDashboard(ctx, updated, team), headers: { ETag: etag(updated.version) } }
    },

    // Komponenta se vyhodnotí jako uložený report s filtrem dashboardu, s oprávněními a rozsahem dat spouštějícího (ADR-185).
    async runDashboardComponent(ctx) {
      const { row: d, team } = await load(ctx, ctx.params.id, false)
      if (d.status === 'archived') throw problems.conflict(msg('api.reports.dashboard_je_archivovany'))
      const component = (d.components as Component[]).find((c) => c.id === ctx.params.component_id)
      if (!component) throw problems.notFound()
      const filter = ((ctx.body as { filter?: DashboardFilter } | undefined)?.filter ?? d.filter) as DashboardFilter
      await checkFilter(ctx, filter)
      const r = await ctx.db.selectFrom('reports.reports').selectAll().where('id', '=', component.report_id).executeTakeFirst()
      if (!r || !visible(ctx, r, team)) return unavailable(component.id, 'not_found')
      if (r.status === 'archived') return unavailable(component.id, 'archived')
      const def = r.definition as Definition
      const parts = dashboardFilters(ctx.reportCatalog.entities.get(def.entity)!, filter, component)
      try {
        const checked = check(ctx, def, parts.filters, false, 'definition', 'filter')
        const res = await evaluate(ctx, deps, { checked, limit: undefined, reportId: r.id })
        if (res.status !== 200) return res
        return {
          status: 200,
          headers: { 'Cache-Control': 'no-store' },
          body: { component_id: component.id, status: 'ok', reason: null, missing_permissions: [], applied_filters: parts.applied, ignored_filters: parts.ignored, result: res.body },
        }
      } catch (err) {
        if (err instanceof ProblemError && err.status === 403) {
          await writeAudit(ctx.db, { actorType: 'user', actorId: ctx.principal.id, action: 'permission.denied', outcome: 'denied', entityType: 'report', entityId: r.id, changedFields: err.missing, correlationId: ctx.correlationId })
          return unavailable(component.id, 'forbidden', err.missing)
        }
        if (err instanceof ProblemError && err.slug === 'module-disabled') return unavailable(component.id, 'module_disabled')
        throw err
      }
    },
  }
  return { operations, replays: { createDashboard: replay, archiveDashboard: replay, transferDashboard: replay } }
}
