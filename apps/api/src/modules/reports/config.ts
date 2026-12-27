import type { OperationHandler, RequestContext } from '../../platform/modules.js'
import type { Db, Tx } from '../../platform/db.js'
import { msg, problems } from '../../platform/problem.js'
import { containsUuid, resolveRefValues, toRefValue, type ConfigItem, type ConfigKind, type ConfigRefResolver, type ConfigRefs, type ConfigSkip } from '../../platform/config-package.js'
import type { Definition, ReportFilter } from './definition.js'
import type { Component } from './dashboards.js'

// Firemní reporty a nástěnky jako položky balíčku konfigurace (ADR-211). Soukromé reporty a reporty týmu patří uživatelům
// a týmům prostředí, proto se nepřenášejí. Fáze a pipeline ve filtrech jsou odkazy na klíče, jiný odkaz na data prostředí
// (uživatel, tým, záznam, subjekt) položku nepřenese.

type Ops = Record<string, OperationHandler>
type Data = Record<string, unknown>

const call = async (ctx: RequestContext, ops: Ops, operationId: string, input: Parameters<RequestContext['asOperation']>[1]) => (await ops[operationId]!(ctx.asOperation(operationId, input))).body as Data
const keyOf = (r: { id: string; config_key: string | null }) => r.config_key ?? r.id

// Druh odkazu pole filtru včetně pole přes odkaz (ref_field).
function refKind(ctx: RequestContext, entity: string, f: ReportFilter): string | null {
  const e = ctx.reportCatalog.entities.get(entity)
  let field = e?.fields.get(f.field)
  if (field && f.ref_field) field = ctx.reportCatalog.entities.get(field.ref ?? '')?.fields.get(f.ref_field)
  return field?.ref ?? null
}

async function definitionToPackage(ctx: RequestContext, def: Definition, refs: ConfigRefs): Promise<Definition | null> {
  const filters: ReportFilter[] = []
  for (const f of def.filters ?? []) {
    const kind = refKind(ctx, def.entity, f)
    if ((kind === 'stage' || kind === 'pipeline') && f.value !== undefined && f.operator !== 'in_team') {
      const values = Array.isArray(f.value) ? f.value : [f.value]
      const mapped = []
      for (const v of values) {
        const r = await toRefValue(refs, kind, v)
        if (!r) return null
        mapped.push(r)
      }
      filters.push({ ...f, value: Array.isArray(f.value) ? mapped : mapped[0] })
    } else if (containsUuid(f.value)) return null
    else filters.push(f)
  }
  return def.filters ? { ...def, filters } : def
}

async function reportRow(db: Db | Tx, key: string) {
  return (await db.selectFrom('reports.reports').select(['id', 'config_key', 'version', 'status']).where('visibility', '=', 'company').execute()).find((r) => keyOf(r) === key) ?? null
}

async function dashboardRow(db: Db | Tx, key: string) {
  return (await db.selectFrom('reports.dashboards').select(['id', 'config_key', 'version', 'status']).where('visibility', '=', 'company').execute()).find((r) => keyOf(r) === key) ?? null
}

function changed(current: Data, next: Data, allowed: string[]): Data {
  const out: Data = {}
  for (const k of allowed) if (JSON.stringify(current[k] ?? null) !== JSON.stringify(next[k] ?? null)) out[k] = next[k] ?? null
  return out
}

export function reportsConfigKinds(ops: Ops): ConfigKind[] {
  const report: ConfigKind = {
    kind: 'report',
    order: 70,
    readOperation: 'listReports',
    archivable: true,
    label: (i) => String(i.data.name),
    async export(ctx, refs) {
      const items: ConfigItem[] = []
      const skipped: ConfigSkip[] = []
      for (const r of await ctx.db.selectFrom('reports.reports').selectAll().where('visibility', '=', 'company').orderBy('created_at').execute()) {
        const definition = await definitionToPackage(ctx, r.definition as Definition, refs)
        if (!definition) {
          skipped.push({ key: keyOf(r), reason: 'environment_reference' })
          continue
        }
        items.push({ key: keyOf(r), status: r.status, data: { name: r.name, name_translations: r.name_translations ?? {}, description: r.description, definition } })
      }
      return { items, skipped }
    },
    async apply(ctx, item, current, refs) {
      const definition = await resolveRefValues(item.data.definition, refs, 'definition')
      const data = { ...item.data, definition }
      if (!current) {
        const created = await call(ctx, ops, 'createReport', { body: { ...data, visibility: 'company', team_id: null } })
        if (created.id !== item.key) await (ctx.db as Tx).updateTable('reports.reports').set({ config_key: item.key }).where('id', '=', String(created.id)).execute()
        return
      }
      const row = (await reportRow(ctx.db, item.key))!
      if (row.status === 'archived' && item.status === 'active') throw problems.conflict(msg('api.config.archivovany_nelze_obnovit'))
      const resolvedCurrent = { ...current.data, definition: await resolveRefValues(current.data.definition, refs, 'definition') }
      const body = changed(resolvedCurrent, data, ['name', 'name_translations', 'description', 'definition'])
      let version = row.version
      if (Object.keys(body).length) version = Number((await call(ctx, ops, 'updateReport', { params: { id: row.id }, body, ifMatch: version })).version)
      if (item.status === 'archived' && row.status === 'active') await call(ctx, ops, 'archiveReport', { params: { id: row.id }, ifMatch: version })
    },
    async archive(ctx, current) {
      const row = (await reportRow(ctx.db, current.key))!
      await call(ctx, ops, 'archiveReport', { params: { id: row.id }, ifMatch: row.version })
    },
    incompatible: (current, next) => ((current.data.definition as Definition).entity !== (next.data.definition as Definition).entity ? ['entity_change'] : []),
  }

  const dashboard: ConfigKind = {
    kind: 'dashboard',
    order: 75,
    readOperation: 'listDashboards',
    archivable: true,
    label: (i) => String(i.data.name),
    async export(ctx, refs) {
      const items: ConfigItem[] = []
      const skipped: ConfigSkip[] = []
      for (const d of await ctx.db.selectFrom('reports.dashboards').selectAll().where('visibility', '=', 'company').orderBy('created_at').execute()) {
        const filter = (d.filter ?? {}) as Data
        const components = []
        let portable = !containsUuid(filter)
        for (const c of [...(d.components as Component[])].sort((a, b) => a.y - b.y || a.x - b.x)) {
          const report = await toRefValue(refs, 'report', c.report_id)
          if (!report) portable = false
          components.push({ report, x: c.x, y: c.y, w: c.w, h: c.h, period_field: c.period_field ?? null })
        }
        if (!portable) skipped.push({ key: keyOf(d), reason: 'environment_reference' })
        else items.push({ key: keyOf(d), status: d.status, data: { name: d.name, name_translations: d.name_translations ?? {}, description: d.description, filter, components } })
      }
      return { items, skipped }
    },
    async apply(ctx, item, current, refs) {
      const components = ((await resolveRefValues(item.data.components, refs, 'components')) as Data[]).map(({ report, period_field, ...c }) => ({ report_id: report, ...c, ...(period_field ? { period_field } : {}) }))
      const data = { name: item.data.name, name_translations: item.data.name_translations, description: item.data.description, filter: item.data.filter, components }
      if (!current) {
        const created = await call(ctx, ops, 'createDashboard', { body: { ...data, visibility: 'company', team_id: null } })
        if (created.id !== item.key) await (ctx.db as Tx).updateTable('reports.dashboards').set({ config_key: item.key }).where('id', '=', String(created.id)).execute()
        return
      }
      const row = (await dashboardRow(ctx.db, item.key))!
      if (row.status === 'archived' && item.status === 'active') throw problems.conflict(msg('api.config.archivovany_nelze_obnovit'))
      const body = changed(current.data, item.data, ['name', 'name_translations', 'description', 'filter', 'components'])
      if (body.components) body.components = components
      let version = row.version
      if (Object.keys(body).length) version = Number((await call(ctx, ops, 'updateDashboard', { params: { id: row.id }, body, ifMatch: version })).version)
      if (item.status === 'archived' && row.status === 'active') await call(ctx, ops, 'archiveDashboard', { params: { id: row.id }, ifMatch: version })
    },
    async archive(ctx, current) {
      const row = (await dashboardRow(ctx.db, current.key))!
      await call(ctx, ops, 'archiveDashboard', { params: { id: row.id }, ifMatch: row.version })
    },
  }

  return [report, dashboard]
}

// Odkaz komponenty nástěnky na report přes klíč reportu.
export const reportsConfigRefs: ConfigRefResolver[] = [
  {
    kind: 'report',
    async toKeys(db, ids) {
      if (!ids.length) return new Map()
      const rows = await db.selectFrom('reports.reports').select(['id', 'config_key']).where('id', 'in', ids).execute()
      return new Map(rows.map((r) => [r.id, keyOf(r)]))
    },
    async toIds(db, keys) {
      const rows = await db.selectFrom('reports.reports').select(['id', 'config_key']).execute()
      return new Map(rows.filter((r) => keys.includes(keyOf(r))).map((r) => [keyOf(r), r.id]))
    },
  },
]
