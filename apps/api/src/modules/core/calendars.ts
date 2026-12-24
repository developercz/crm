import { randomUUID } from 'node:crypto'
import type { Selectable } from 'kysely'
import type { OperationHandler, RequestContext } from '../../platform/modules.js'
import type { Database, Db, Tx } from '../../platform/db.js'
import { msg, problems, type FieldError } from '../../platform/problem.js'
import { etag, requireVersion } from '../../platform/http.js'
import { writeAudit } from '../../platform/audit.js'
import { daysInMonth, holidaysIn, validDate, type CalendarSpec, type DeadlineCalendar, type HolidayRule } from '../../platform/business-time.js'
import { registeredLocales } from '../i18n/index.js'

// Pracovní kalendáře (ADR-178). Kalendář je konfigurace v nastavení, kterou spravuje admin: pracovní dny v týdnu,
// pracovní doba a pravidla svátků. Vlastní je jádro, protože na kalendář vede cizí klíč právního subjektu (ADR-35,
// ADR-176). Kalendář může rozšiřovat jeden celostátní kalendář o regionální nebo firemní dny. Výpočet lhůt dostane
// kalendář jako snapshot se zděděnými svátky, takže pozdější změna kalendáře běžící lhůty nemění (ADR-62, ADR-74).

type Row = Selectable<Database['core.work_calendars']>

// Kalendář výchozího subjektu po migraci. ČNB vyhlašuje kurzy v české pracovní dny, proto ho čte i konektor kurzů (ADR-177).
export const CZECH_CALENDAR_ID = 'c0000000-0000-4000-8000-000000000001'

const RULE_FIELDS = ['name', 'name_translations', 'kind', 'month', 'day', 'offset', 'weekday', 'n', 'date', 'observed', 'from_year', 'to_year'] as const

// Pravidlo jen s poli platnými pro jeho druh, aby uložená data i snapshot měly jeden tvar.
function normalizeRule(r: HolidayRule): HolidayRule {
  const out: HolidayRule = { name: r.name, kind: r.kind }
  if (r.name_translations && Object.keys(r.name_translations).length) out.name_translations = r.name_translations
  if (r.kind === 'fixed') Object.assign(out, { month: r.month, day: r.day })
  if (r.kind === 'easter') out.offset = r.offset ?? 0
  if (r.kind === 'nth_weekday') Object.assign(out, { month: r.month, weekday: r.weekday, n: r.n })
  if (r.kind === 'date') out.date = r.date ?? null
  if (r.observed && r.observed !== 'none' && r.kind !== 'easter') out.observed = r.observed
  if (r.from_year != null) out.from_year = r.from_year
  if (r.to_year != null) out.to_year = r.to_year
  return out
}

export function toWorkCalendar(r: Row) {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    name_translations: (r.name_translations as Record<string, string>) ?? {},
    country: r.country,
    region: r.region,
    extends_id: r.extends_id,
    weekdays: [...r.weekdays].sort(),
    work_start: r.work_start,
    work_end: r.work_end,
    holidays: (r.holidays as HolidayRule[]).map(normalizeRule),
    status: r.status,
    version: r.version,
    changed_by: r.changed_by,
    changed_at: new Date(r.updated_at).toISOString(),
  }
}

// Kontroly, které schéma kontraktu nevyjádří: pole podle druhu pravidla, platné datum a rozsah let.
export function holidayErrors(rules: HolidayRule[]): FieldError[] {
  const errors: FieldError[] = []
  rules.forEach((r, i) => {
    const field = (name: string) => `holidays[${i}].${name}`
    const need = (name: (typeof RULE_FIELDS)[number]) => {
      if (r[name] == null) errors.push({ field: field(name), message: msg('api.core.svatek_pole_povinne') })
    }
    if (r.kind === 'fixed') {
      need('month')
      need('day')
      // Únor připouští 29. den, svátek pak připadne jen na přestupný rok.
      if (r.month && r.day && r.day > daysInMonth(2024, r.month)) errors.push({ field: field('day'), message: msg('api.core.svatek_den_neexistuje') })
    }
    if (r.kind === 'easter') need('offset')
    if (r.kind === 'nth_weekday') {
      need('month')
      need('weekday')
      need('n')
      if (r.n === 0) errors.push({ field: field('n'), message: msg('api.core.svatek_poradi_dne') })
    }
    if (r.kind === 'date') {
      need('date')
      if (r.date && !validDate(r.date)) errors.push({ field: field('date'), message: msg('api.core.svatek_den_neexistuje') })
    }
    if (r.kind === 'easter' && r.observed && r.observed !== 'none') errors.push({ field: field('observed'), message: msg('api.core.svatek_nahradni_den_velikonoce') })
    if (r.from_year != null && r.to_year != null && r.from_year > r.to_year) errors.push({ field: field('to_year'), message: msg('api.core.svatek_rozsah_let') })
  })
  return errors
}

async function loadRow(db: Db | Tx, id: string, forUpdate = false): Promise<Row | undefined> {
  let q = db.selectFrom('core.work_calendars').selectAll().where('id', '=', id)
  if (forUpdate) q = q.forUpdate()
  return q.executeTakeFirst()
}

// Kalendář pro výpočet včetně svátků nadřazeného kalendáře. Rozšíření je jen jednoúrovňové.
export async function calendarSpec(db: Db | Tx, id: string): Promise<CalendarSpec> {
  const row = await loadRow(db, id)
  if (!row) throw new Error(`Kalendář ${id} neexistuje`)
  const parent = row.extends_id ? await loadRow(db, row.extends_id) : null
  return {
    id: row.id,
    version: row.version,
    weekdays: [...row.weekdays].sort(),
    work_start: row.work_start,
    work_end: row.work_end,
    holidays: [...((parent?.holidays as HolidayRule[] | undefined) ?? []), ...(row.holidays as HolidayRule[])].map(normalizeRule),
  }
}

// Kalendář lhůt subjektu: kalendář subjektu a pásmo subjektu (ADR-176, ADR-178).
export async function legalEntityCalendar(db: Db | Tx, legalEntityId: string): Promise<DeadlineCalendar> {
  const entity = await db.selectFrom('core.legal_entities').select(['calendar_id', 'time_zone']).where('id', '=', legalEntityId).executeTakeFirstOrThrow()
  return { spec: await calendarSpec(db, entity.calendar_id), time_zone: entity.time_zone }
}

type CalendarWrite = {
  code?: string
  name: string
  name_translations?: Record<string, string>
  country?: string | null
  region?: string | null
  extends_id?: string | null
  weekdays: number[]
  work_start: string
  work_end: string
  holidays: HolidayRule[]
  status?: 'active' | 'archived'
}

// Kontroly zápisu kalendáře proti ostatním kalendářům. Rozšiřovaný kalendář musí existovat, být aktivní a sám nic
// nerozšiřovat, aby snapshot měl jen jednu úroveň zděděných svátků.
async function checkWrite(ctx: RequestContext, b: CalendarWrite, id: string | null) {
  const errors: FieldError[] = []
  const known = await registeredLocales(ctx.db)
  for (const k of Object.keys(b.name_translations ?? {})) if (!known.includes(k)) errors.push({ field: `name_translations.${k}`, message: msg('api.core.jazyk_neni_registrovany') })
  b.holidays.forEach((h, i) => {
    for (const k of Object.keys(h.name_translations ?? {})) if (!known.includes(k)) errors.push({ field: `holidays[${i}].name_translations.${k}`, message: msg('api.core.jazyk_neni_registrovany') })
  })
  if (new Set(b.weekdays).size !== b.weekdays.length) errors.push({ field: 'weekdays', message: msg('api.core.kalendar_dny_opakovane') })
  if (b.work_start >= b.work_end) errors.push({ field: 'work_end', message: msg('api.core.kalendar_konec_pracovni_doby') })
  errors.push(...holidayErrors(b.holidays))
  if (b.extends_id) {
    const parent = await loadRow(ctx.db, b.extends_id)
    if (!parent || parent.status !== 'active' || parent.extends_id || b.extends_id === id) errors.push({ field: 'extends_id', message: msg('api.core.kalendar_rozsireni') })
    if (id && parent) {
      const children = await ctx.db.selectFrom('core.work_calendars').select('id').where('extends_id', '=', id).executeTakeFirst()
      if (children) errors.push({ field: 'extends_id', message: msg('api.core.kalendar_rozsireni') })
    }
  }
  if (errors.length) throw problems.validation(errors)
}

const columns = (b: CalendarWrite) => ({
  name: b.name,
  name_translations: JSON.stringify(b.name_translations ?? {}),
  country: b.country ?? null,
  region: b.region ?? null,
  extends_id: b.extends_id ?? null,
  weekdays: [...b.weekdays].sort(),
  work_start: b.work_start,
  work_end: b.work_end,
  holidays: JSON.stringify(b.holidays.map(normalizeRule)),
})

export const calendarOperations: Record<string, OperationHandler> = {
  async listWorkCalendars(ctx) {
    let q = ctx.db.selectFrom('core.work_calendars').selectAll()
    if (!ctx.query.include_archived) q = q.where('status', '=', 'active')
    const rows = await q.orderBy('code').execute()
    return { status: 200, body: { items: rows.map(toWorkCalendar) } }
  },

  async getWorkCalendar(ctx) {
    const row = await loadRow(ctx.db, ctx.params.id)
    if (!row) throw problems.notFound()
    return { status: 200, body: toWorkCalendar(row), headers: { ETag: etag(row.version) } }
  },

  async createWorkCalendar(ctx) {
    const tx = ctx.db as Tx
    const b = ctx.body as CalendarWrite & { code: string }
    await checkWrite(ctx, b, null)
    const row = await tx
      .insertInto('core.work_calendars')
      .values({ id: randomUUID(), code: b.code, ...columns(b), status: 'active', version: 1, changed_by: ctx.principal.id, updated_at: new Date() })
      .returningAll()
      .executeTakeFirstOrThrow()
      .catch((e) => {
        if (e?.code === '23505') throw problems.conflict(msg('api.core.kalendar_kod_existuje'))
        throw e
      })
    await writeAudit(tx, { actorType: 'user', actorId: ctx.principal.id, action: 'settings.work_calendar_created', entityType: 'work_calendar', entityId: row.id, changedFields: Object.keys(b), correlationId: ctx.correlationId })
    return { status: 201, body: toWorkCalendar(row), headers: { ETag: etag(1) } }
  },

  // Úprava nahrazuje celý kalendář. Lhůty spočítané dřív ani snapshot běžících podprocesů se nemění (ADR-178).
  // Kalendář subjektu ani rozšiřovaný kalendář nejde archivovat, protože by lhůty nebo dědění ztratily základ.
  async replaceWorkCalendar(ctx) {
    const tx = ctx.db as Tx
    const current = await loadRow(tx, ctx.params.id, true)
    if (!current) throw problems.notFound()
    requireVersion(ctx.ifMatch, current.version)
    const b = ctx.body as CalendarWrite
    await checkWrite(ctx, b, current.id)
    const status = b.status ?? current.status
    if (status === 'archived' && current.status !== 'archived') {
      const entity = await tx.selectFrom('core.legal_entities').select('id').where('calendar_id', '=', current.id).executeTakeFirst()
      const child = await tx.selectFrom('core.work_calendars').select('id').where('extends_id', '=', current.id).where('status', '=', 'active').executeTakeFirst()
      if (entity || child) throw problems.conflict(msg('api.core.kalendar_se_pouziva'))
    }
    const next = columns(b)
    const before = toWorkCalendar(current) as Record<string, unknown>
    const after = toWorkCalendar({ ...current, ...next, name_translations: b.name_translations ?? {}, holidays: b.holidays.map(normalizeRule), status }) as Record<string, unknown>
    const changed = ['name', 'name_translations', 'country', 'region', 'extends_id', 'weekdays', 'work_start', 'work_end', 'holidays', 'status'].filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]))
    if (!changed.length) return { status: 200, body: toWorkCalendar(current), headers: { ETag: etag(current.version) } }
    const row = await tx
      .updateTable('core.work_calendars')
      .set({ ...next, status, version: current.version + 1, changed_by: ctx.principal.id, updated_at: new Date() })
      .where('id', '=', current.id)
      .returningAll()
      .executeTakeFirstOrThrow()
    await writeAudit(tx, { actorType: 'user', actorId: ctx.principal.id, action: 'settings.work_calendar_changed', entityType: 'work_calendar', entityId: row.id, changedFields: changed, correlationId: ctx.correlationId })
    return { status: 200, body: toWorkCalendar(row), headers: { ETag: etag(row.version) } }
  },

  // Svátky kalendáře v roce včetně zděděných a náhradních dnů, pro kontrolu pravidel v nastavení.
  async listWorkCalendarDays(ctx) {
    const row = await loadRow(ctx.db, ctx.params.id)
    if (!row) throw problems.notFound()
    const spec = await calendarSpec(ctx.db, row.id)
    const year = Number(ctx.query.year)
    const items = [...holidaysIn(spec, year).values()].map((d) => ({ date: d.date, name: d.name, name_translations: d.name_translations, observed: d.observed }))
    return { status: 200, body: { calendar_id: row.id, year, items } }
  },
}
