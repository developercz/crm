import type { RequestContext } from '../../platform/modules.js'
import { resolveRefValues, type ConfigKind, type ConfigRefResolver } from '../../platform/config-package.js'
import { calendarOperations, toWorkCalendar } from './calendars.js'

// Pracovní kalendáře jako položka balíčku konfigurace (ADR-211). Klíč je neměnný kód kalendáře, rozšiřovaný kalendář
// je odkaz na jeho kód. Kalendář subjektu ani rozšiřovaný kalendář import nearchivuje, protože to nedovolí ani ruční změna.

const call = async (ctx: RequestContext, operationId: string, input: Parameters<RequestContext['asOperation']>[1]) => (await calendarOperations[operationId]!(ctx.asOperation(operationId, input))).body

export const calendarConfigKind: ConfigKind = {
  kind: 'work_calendar',
  order: 10,
  readOperation: 'listWorkCalendars',
  archivable: true,
  label: (i) => String(i.data.name),
  rank: (i) => (i.data.extends ? 1 : 0),
  async export(ctx) {
    const rows = await ctx.db.selectFrom('core.work_calendars').selectAll().orderBy('code').execute()
    const codes = new Map(rows.map((r) => [r.id, r.code]))
    const items = rows.map((r) => {
      const c = toWorkCalendar(r)
      return {
        key: r.code,
        status: r.status as 'active' | 'archived',
        data: {
          name: c.name,
          name_translations: c.name_translations,
          country: c.country,
          region: c.region,
          extends: r.extends_id ? { $ref: 'work_calendar', key: codes.get(r.extends_id)! } : null,
          weekdays: c.weekdays,
          work_start: c.work_start,
          work_end: c.work_end,
          holidays: c.holidays,
        },
      }
    })
    return { items, skipped: [] }
  },
  async apply(ctx, item, current, refs) {
    const { extends: parent, ...rest } = item.data
    const extendsId = parent ? await resolveRefValues(parent, refs, 'extends') : null
    const body = { ...rest, extends_id: extendsId }
    if (!current) {
      await call(ctx, 'createWorkCalendar', { body: { code: item.key, ...body } })
      return
    }
    const row = await ctx.db.selectFrom('core.work_calendars').select(['id', 'version']).where('code', '=', item.key).executeTakeFirstOrThrow()
    await call(ctx, 'replaceWorkCalendar', { params: { id: row.id }, body: { ...body, status: item.status }, ifMatch: row.version })
  },
  async archive(ctx, current) {
    const row = await ctx.db.selectFrom('core.work_calendars').select(['id', 'version', 'extends_id']).where('code', '=', current.key).executeTakeFirstOrThrow()
    const { extends: _parent, ...rest } = current.data
    await call(ctx, 'replaceWorkCalendar', { params: { id: row.id }, body: { ...rest, extends_id: row.extends_id, status: 'archived' }, ifMatch: row.version })
  },
}

export const coreConfigRefs: ConfigRefResolver[] = [
  {
    kind: 'work_calendar',
    async toKeys(db, ids) {
      if (!ids.length) return new Map()
      const rows = await db.selectFrom('core.work_calendars').select(['id', 'code']).where('id', 'in', ids).execute()
      return new Map(rows.map((r) => [r.id, r.code]))
    },
    async toIds(db, keys) {
      if (!keys.length) return new Map()
      const rows = await db.selectFrom('core.work_calendars').select(['id', 'code']).where('code', 'in', keys).execute()
      return new Map(rows.map((r) => [r.code, r.id]))
    },
  },
]
