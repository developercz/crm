import { randomUUID } from 'node:crypto'
import { reportsConfigKinds, reportsConfigRefs } from './config.js'
import type { Selectable } from 'kysely'
import { refById, type ModuleDefinition, type PortResolver, type ReplayRef, type ReplaySpec, type RequestContext } from '../../platform/modules.js'
import type { Database, Tx } from '../../platform/db.js'
import { msg, problems } from '../../platform/problem.js'
import { etag, requireVersion } from '../../platform/http.js'
import { LOCKED_MODULES } from '../../platform/features.js'
import { withCustomFields, type ReportLookup, type ReportSource } from '../../platform/reports.js'
import type { OperationHandler } from '../../platform/modules.js'
import { isActiveTeam } from '../org/index.js'
import { ADMIN, SHARE, auditShared, checkNewOwner, listCondition, myTeam, ownerOf, readable, requireManage, requireTransfer, visible } from './access.js'
import { checkTranslations } from '../settings/index.js'
import { checkDefinition, type Definition, type ReportFilter } from './definition.js'
import { evaluate, resolveLabels, type EvalSources } from './evaluate.js'
import { dashboardOperations } from './dashboards.js'
import { exportAdmission, reportAdmission } from './admission.js'
import { exportReport } from './export.js'

// Reporty nad sémantickou vrstvou (ADR-183 až ADR-186). Rozšíření podle ADR-38: nad daty doménových modulů nic nevlastní
// kromě uložených definic a jde vypnout kill switchem module.reports. Zdroje entit a popisky dodávají moduly, které data
// vlastní, a registr je sem předá jako data (stejně jako poskytovatele hledání, ADR-112), takže modul reports nečte žádné
// cizí schéma (ADR-37, ADR-139). Na nevypnutelných modulech zdrojů závisí, zdroj vypnutelného modulu (aktivity, úkoly)
// je volitelný: katalog ho bez zapnutého modulu vynechá a spuštění vrátí 503 module-disabled, vypnutí modulu ale neblokuje.
// Přepočet měn jde přes volitelný port platformy, který implementuje konektor fx, takže reports na fx nezávisí (ADR-162).

type Row = Selectable<Database['reports.reports']>

function toReport(r: Row) {
  return {
    id: r.id,
    name: r.name,
    name_translations: (r.name_translations ?? {}) as Record<string, string>,
    description: r.description,
    visibility: r.visibility,
    team_id: r.team_id,
    definition: r.definition as Definition,
    created_by: r.created_by,
    owner_id: ownerOf(r),
    status: r.status,
    version: r.version,
    created_at: new Date(r.created_at).toISOString(),
    updated_at: new Date(r.updated_at).toISOString(),
  }
}

async function load(ctx: RequestContext, id: string, forUpdate: boolean): Promise<Row> {
  let q = ctx.db.selectFrom('reports.reports').selectAll().where('id', '=', id)
  if (forUpdate) q = q.forUpdate()
  const r = await q.executeTakeFirst()
  const team = await myTeam(ctx)
  // Změna jen u viditelného záznamu, čtení i u soukromého záznamu neaktivního vlastníka pro správce (ADR-194).
  if (!r || !(forUpdate ? visible(ctx, r, team) : await readable(ctx, r, team))) throw problems.notFound()
  return r
}

async function readReport(ctx: RequestContext, ref: ReplayRef) {
  const r = await load(ctx, ref.resourceId!, false)
  return { status: 200, body: toReport(r), headers: { ETag: etag(r.version) } }
}
const replayReport: ReplaySpec = { ref: refById, read: readReport }

const auditReport = (ctx: RequestContext, r: Row, action: string, fields: string[]) => auditShared(ctx, r, 'report', action, fields)

export function createReportsModule(modules: ModuleDefinition[], ports: PortResolver): ModuleDefinition {
  const deps: EvalSources = { sources: new Map(), lookups: new Map(), ports }
  const optional: string[] = []
  for (const m of modules) {
    for (const s of m.reportSources ?? []) {
      deps.sources.set(s.entity, { module: m.id, source: s as ReportSource })
      if (!LOCKED_MODULES.includes(m.id) && !optional.includes(m.id)) optional.push(m.id)
    }
    for (const l of m.reportLookups ?? []) deps.lookups.set(l.kind, l as ReportLookup)
  }
  const required = [...new Set(modules.filter((m) => (m.reportSources?.length || m.reportLookups?.length) && LOCKED_MODULES.includes(m.id)).map((m) => m.id))]

  const check = (ctx: RequestContext, def: Definition, extra: ReportFilter[], saved: boolean, path: string, extraPath = 'filters') => {
    if (!ctx.reportCatalog.entities.has(def.entity)) throw problems.validation([{ field: `${path}.entity`, message: msg('api.reports.entita_neni_v_katalogu') }])
    return checkDefinition(ctx, ctx.reportCatalog, def, extra, { saved, path, extraPath })
  }

  const dashboards = dashboardOperations(deps, check)
  // Souběh vyhodnocení v podu omezuje brána podle velikosti poolu reportů, před transakcí operace (ADR-191).
  const gate = reportAdmission()

  // Každá operace reportů pracuje s katalogem doplněným o vlastní pole z metadat v cache podu (ADR-199). Katalog kontraktu
  // zůstává pevnou částí, vlastní pole se přidají jen u entit, jejichž zdroj nese sloupec custom.
  const plainSources = new Map([...deps.sources].map(([k, v]) => [k, v.source]))
  const withCustom = (ops: Record<string, OperationHandler>): Record<string, OperationHandler> =>
    Object.fromEntries(
      Object.entries(ops).map(([id, fn]) => [
        id,
        async (ctx: RequestContext) => {
          ctx.reportCatalog = withCustomFields(ctx.reportCatalog, await ctx.customFields.definitions(), plainSources)
          return fn(ctx)
        },
      ]),
    )

  const module: ModuleDefinition = {
    id: 'reports',
    category: 'extension',
    dependsOn: [...new Set(['platform', 'org', 'settings', 'core', ...required])],
    migrations: 'reports',
    // Definice nenesou osobní údaje: filtr s hodnotou nad osobním údajem se neuloží (ADR-186).
    personalData: false,
    erasurePhase: null,
    // Klasifikace sloupců pro anonymizaci kopie databáze v sandboxu (ADR-213).
    anonymization: {
      personal: {},
      safe: [
        'reports.dashboards.components',
        'reports.dashboards.config_key',
        'reports.dashboards.description',
        'reports.dashboards.filter',
        'reports.dashboards.name',
        'reports.dashboards.name_translations',
        'reports.dashboards.status',
        'reports.dashboards.visibility',
        'reports.reports.config_key',
        'reports.reports.definition',
        'reports.reports.description',
        'reports.reports.entity',
        'reports.reports.name',
        'reports.reports.name_translations',
        'reports.reports.status',
        'reports.reports.visibility',
      ],
    },
    replays: { createReport: replayReport, archiveReport: replayReport, copyReport: replayReport, transferReport: replayReport, ...dashboards.replays },
    admission: { runReport: gate.admission, previewReport: gate.admission, runDashboardComponent: gate.admission, exportReport: exportAdmission(gate.admission) },
    operations: withCustom({
      ...dashboards.operations,

      // Popisky záznamů z uložených filtrů (ADR-192): jen v rozsahu dat a s oprávněním ke čtení entity, jinak restricted.
      async getReportRefLabels(ctx) {
        const kind = ctx.query.kind as string
        const ids = [...new Set(String(ctx.query.ids).split(',').map((s) => s.toLowerCase()))]
        const labels = await resolveLabels(ctx.db, ctx, deps.lookups, new Map([[kind, new Set(ids)]]), await ctx.visibleOwners())
        const items = String(ctx.query.ids)
          .split(',')
          .map((raw) => {
            const id = raw.toLowerCase()
            const l = labels.get(`${kind}|${id}`)
            if (!l || l.restricted) return { id, label: null, restricted: true }
            return { id, label: l.label, ...(l.translations && Object.keys(l.translations).length ? { label_translations: l.translations } : {}), ...(l.anonymized ? { anonymized: true } : {}) }
          })
        return { status: 200, headers: { 'Cache-Control': 'no-store' }, body: { items } }
      },

      async getReportCatalog(ctx) {
        const catalog = ctx.reportCatalog
        const entities = []
        // Entity, které uživatel smí číst a jejichž modul je zapnutý. Jen přes odkaz na ně nabídne katalog filtr (ADR-187).
        const available = new Set<string>()
        for (const e of catalog.entities.values()) {
          if (ctx.principal.has(e.permission) && (await ctx.features.moduleEnabled(deps.sources.get(e.entity)!.module))) available.add(e.entity)
        }
        for (const e of catalog.entities.values()) {
          if (!available.has(e.entity)) continue
          const fields = [...e.fields.values()]
            .filter((f) => ctx.principal.has(f.permission))
            .map((f) => {
              const t = catalog.types.get(f.type)!
              return {
                key: f.key,
                type: f.type,
                ref: f.ref,
                ...(f.values ? { values: f.values } : {}),
                personal: f.personal,
                groupable: f.groupable,
                filter_through: f.filterThrough && available.has(f.ref!),
                operators: t.operators,
                aggregations: t.aggregations,
                ...(t.periods.length ? { periods: t.periods } : {}),
                // Popisek a volby vlastního pole z metadat, klient je nemá v katalogu textů (ADR-199).
                ...(f.custom
                  ? {
                      custom: {
                        key: f.custom.key,
                        label: f.custom.def.label,
                        label_translations: f.custom.def.labelTranslations,
                        archived: f.custom.def.status === 'archived',
                        options: f.custom.def.options,
                      },
                    }
                  : {}),
              }
            })
          // Filtr dashboardu jen nad poli, která uživatel smí číst (ADR-190).
          const dashboard = Object.fromEntries(Object.entries(e.dashboardFilters).filter(([, key]) => ctx.principal.has(e.fields.get(key)!.permission)))
          entities.push({ entity: e.entity, fields, dashboard_filters: dashboard })
        }
        return {
          status: 200,
          body: {
            entities,
            time_zone: await ctx.policies.get<string>('company_timezone'),
            limits: { max_rows: await ctx.policies.get<number>('report_max_rows'), statement_timeout_ms: await ctx.policies.get<number>('report_statement_timeout_ms') },
          },
        }
      },

      async listReports(ctx) {
        const team = await myTeam(ctx)
        let q = ctx.db
          .selectFrom('reports.reports')
          .selectAll()
          .where('status', '=', 'active')
          .where(await listCondition(ctx, team))
        if (ctx.query.entity) q = q.where('entity', '=', ctx.query.entity)
        if (ctx.query.visibility) q = q.where('visibility', '=', ctx.query.visibility)
        const rows = await q.orderBy('name').orderBy('id').limit(500).execute()
        return { status: 200, body: { items: rows.map(toReport) } }
      },

      async getReport(ctx) {
        const r = await load(ctx, ctx.params.id, false)
        return { status: 200, body: toReport(r), headers: { ETag: etag(r.version) } }
      },

      async createReport(ctx) {
        const b = ctx.body as { name: string; name_translations?: Record<string, string>; description?: string | null; visibility: Row['visibility']; team_id?: string | null; definition: Definition }
        if (b.visibility === 'company' && !ctx.principal.has(ADMIN)) throw problems.forbidden([ADMIN])
        if (b.visibility === 'team') {
          if (!ctx.principal.has(SHARE)) throw problems.forbidden([SHARE])
          if (!b.team_id || !(await isActiveTeam(ctx.db, b.team_id))) throw problems.validation([{ field: 'team_id', message: msg('api.reports.tym_neexistuje') }])
          if (!ctx.principal.has(ADMIN) && b.team_id !== (await myTeam(ctx))) throw problems.validation([{ field: 'team_id', message: msg('api.reports.tym_jen_vlastni') }])
        } else if (b.team_id) {
          throw problems.validation([{ field: 'team_id', message: msg('api.reports.tym_jen_u_reportu_tymu') }])
        }
        check(ctx, b.definition, [], true, 'definition')
        await checkTranslations(ctx, 'name_translations', b.name_translations)
        const row = await (ctx.db as Tx)
          .insertInto('reports.reports')
          .values({
            id: randomUUID(),
            entity: b.definition.entity,
            name: b.name,
            name_translations: JSON.stringify(b.name_translations ?? {}),
            description: b.description ?? null,
            visibility: b.visibility,
            team_id: b.visibility === 'team' ? b.team_id! : null,
            definition: JSON.stringify(b.definition),
            created_by: ctx.principal.id,
            owned_by: ctx.principal.id,
            status: 'active',
            version: 1,
            updated_at: new Date(),
          })
          .returningAll()
          .executeTakeFirstOrThrow()
        await auditReport(ctx, row, 'report.created', Object.keys(b))
        return { status: 201, body: toReport(row), headers: { ETag: etag(1) } }
      },

      async updateReport(ctx) {
        const r = await load(ctx, ctx.params.id, true)
        requireManage(ctx, r)
        requireVersion(ctx.ifMatch, r.version)
        if (r.status === 'archived') throw problems.conflict(msg('api.reports.report_je_archivovany'))
        const b = ctx.body as { name?: string; name_translations?: Record<string, string>; description?: string | null; definition?: Definition }
        if (b.definition) {
          if (b.definition.entity !== r.entity) throw problems.validation([{ field: 'definition.entity', message: msg('api.reports.entita_se_nemeni') }])
          check(ctx, b.definition, [], true, 'definition')
        }
        await checkTranslations(ctx, 'name_translations', b.name_translations)
        const changes: Record<string, unknown> = {}
        if (b.name !== undefined && b.name !== r.name) changes.name = b.name
        if (b.description !== undefined && b.description !== r.description) changes.description = b.description
        for (const k of ['name_translations', 'definition'] as const) {
          if (b[k] !== undefined && JSON.stringify(b[k]) !== JSON.stringify(r[k])) changes[k] = JSON.stringify(b[k])
        }
        const changed = Object.keys(changes)
        if (!changed.length) return { status: 200, body: toReport(r), headers: { ETag: etag(r.version) } }
        const updated = await (ctx.db as Tx)
          .updateTable('reports.reports')
          .set({ ...changes, version: r.version + 1, updated_at: new Date() })
          .where('id', '=', r.id)
          .returningAll()
          .executeTakeFirstOrThrow()
        await auditReport(ctx, updated, 'report.updated', changed)
        return { status: 200, body: toReport(updated), headers: { ETag: etag(updated.version) } }
      },

      async archiveReport(ctx) {
        const r = await load(ctx, ctx.params.id, true)
        requireManage(ctx, r)
        requireVersion(ctx.ifMatch, r.version)
        if (r.status === 'archived') throw problems.conflict(msg('api.reports.report_je_archivovany'))
        const updated = await (ctx.db as Tx)
          .updateTable('reports.reports')
          .set({ status: 'archived', version: r.version + 1, updated_at: new Date() })
          .where('id', '=', r.id)
          .returningAll()
          .executeTakeFirstOrThrow()
        await auditReport(ctx, updated, 'report.archived', ['status'])
        return { status: 200, body: toReport(updated), headers: { ETag: etag(updated.version) } }
      },

      // Uložený report se vyhodnotí s oprávněními a rozsahem dat spouštějícího, ne autora (ADR-185).
      async runReport(ctx) {
        const r = await load(ctx, ctx.params.id, false)
        if (r.status === 'archived') throw problems.conflict(msg('api.reports.report_je_archivovany'))
        const body = (ctx.body ?? {}) as { filters?: ReportFilter[]; limit?: number }
        const checked = check(ctx, r.definition as Definition, body.filters ?? [], false, 'definition')
        return evaluate(ctx, deps, { checked, limit: body.limit, reportId: r.id })
      },

      // Export do CSV nebo XLSX s oprávněními a rozsahem dat exportujícího (ADR-193).
      async exportReport(ctx) {
        const r = await load(ctx, ctx.params.id, false)
        if (r.status === 'archived') throw problems.conflict(msg('api.reports.report_je_archivovany'))
        const body = ctx.body as { format: 'csv' | 'xlsx'; filters?: ReportFilter[] }
        const checked = check(ctx, r.definition as Definition, body.filters ?? [], false, 'definition')
        return exportReport(ctx, deps, { reportId: r.id, name: r.name, checked, format: body.format })
      },

      // Kopie jako vlastní soukromý report (ADR-194). Definice se ověří jako při uložení s oprávněními kopírujícího.
      async copyReport(ctx) {
        const r = await load(ctx, ctx.params.id, false)
        const b = (ctx.body ?? {}) as { name?: string; name_translations?: Record<string, string> }
        const definition = r.definition as Definition
        check(ctx, definition, [], true, 'definition')
        await checkTranslations(ctx, 'name_translations', b.name_translations)
        const row = await (ctx.db as Tx)
          .insertInto('reports.reports')
          .values({
            id: randomUUID(),
            entity: r.entity,
            name: b.name ?? r.name,
            name_translations: JSON.stringify(b.name_translations ?? r.name_translations ?? {}),
            description: r.description,
            visibility: 'private',
            team_id: null,
            definition: JSON.stringify(definition),
            created_by: ctx.principal.id,
            owned_by: ctx.principal.id,
            status: 'active',
            version: 1,
            updated_at: new Date(),
          })
          .returningAll()
          .executeTakeFirstOrThrow()
        return { status: 201, body: toReport(row), headers: { ETag: etag(1) } }
      },

      // Předání vlastnictví (ADR-194). Soukromý report neaktivního vlastníka předá správce, jinak pravidla správy.
      async transferReport(ctx) {
        const r = await ctx.db.selectFrom('reports.reports').selectAll().where('id', '=', ctx.params.id).forUpdate().executeTakeFirst()
        if (!r) throw problems.notFound()
        await requireTransfer(ctx, r, await myTeam(ctx))
        requireVersion(ctx.ifMatch, r.version)
        if (r.status === 'archived') throw problems.conflict(msg('api.reports.report_je_archivovany'))
        const owner = (ctx.body as { owner_id: string }).owner_id
        if (owner === ownerOf(r)) return { status: 200, body: toReport(r), headers: { ETag: etag(r.version) } }
        await checkNewOwner(ctx, r, owner)
        const updated = await (ctx.db as Tx)
          .updateTable('reports.reports')
          .set({ owned_by: owner, version: r.version + 1, updated_at: new Date() })
          .where('id', '=', r.id)
          .returningAll()
          .executeTakeFirstOrThrow()
        await auditShared(ctx, updated, 'report', 'report.transferred', ['owner_id'], true)
        return { status: 200, body: toReport(updated), headers: { ETag: etag(updated.version) } }
      },

      async previewReport(ctx) {
        const body = ctx.body as { definition: Definition; filters?: ReportFilter[] }
        const checked = check(ctx, body.definition, body.filters ?? [], false, 'definition')
        return evaluate(ctx, deps, { checked, limit: undefined, reportId: null })
      },
    }),
  }
  // Firemní reporty a nástěnky v balíčku konfigurace, zápis přes operace modulu (ADR-211).
  module.configKinds = reportsConfigKinds(module.operations)
  module.configRefs = reportsConfigRefs
  return module
}
