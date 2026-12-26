import { randomUUID } from 'node:crypto'
import { sql, type Selectable } from 'kysely'
import type { Database, Db, Tx } from '../../platform/db.js'
import { msg, problems, type FieldError } from '../../platform/problem.js'
import { requireVersion } from '../../platform/http.js'
import type { PolicyReader } from '../../platform/policies.js'
import { loadCustomFields, CUSTOM_ENTITIES, type CustomEntity } from '../../platform/custom-fields.js'
import type { RecordFieldCatalog } from '../../platform/contract.js'

// Rozložení detailu a formulářů záznamu (ADR-202). Rozložení je jen ovládání: neskrývá data v API, nemění oprávnění a nepůsobí
// zpětně na data. Čte a zapisuje ho jen modul nastavení ve vlastním schématu.

export type LayoutItem = { field: string; required?: boolean }
export type LayoutSection = { key: string; label: string; label_translations?: Record<string, string>; columns: 1 | 2; fields: LayoutItem[] }

export type PageLayoutDef = {
  id: string
  entity: CustomEntity
  name: string
  status: 'active' | 'archived'
  isDefault: boolean
  roles: string[]
  priority: number
  sections: LayoutSection[]
  version: number
  createdAt: Date
  changedBy: string | null
  changedAt: Date | null
}

type Row = Selectable<Database['settings.page_layouts']>

function toDef(r: Row): PageLayoutDef {
  return {
    id: r.id,
    entity: r.entity as CustomEntity,
    name: r.name,
    status: r.status as 'active' | 'archived',
    isDefault: r.is_default,
    roles: [...r.roles].sort(),
    priority: r.priority,
    sections: r.sections as LayoutSection[],
    version: r.version,
    createdAt: new Date(r.created_at),
    changedBy: r.changed_by,
    changedAt: r.changed_at ? new Date(r.changed_at) : null,
  }
}

export function pageLayoutView(d: PageLayoutDef) {
  return {
    id: d.id,
    entity: d.entity,
    name: d.name,
    status: d.status,
    is_default: d.isDefault,
    roles: d.roles,
    priority: d.priority,
    sections: d.sections,
    version: d.version,
    created_at: d.createdAt.toISOString(),
    changed_by: d.changedBy,
    changed_at: d.changedAt ? d.changedAt.toISOString() : null,
  }
}

export async function listPageLayouts(db: Db | Tx, entity?: CustomEntity): Promise<PageLayoutDef[]> {
  let q = db.selectFrom('settings.page_layouts').selectAll()
  if (entity) q = q.where('entity', '=', entity)
  return (await q.execute()).map(toDef).sort((a, b) => a.entity.localeCompare(b.entity) || Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name, 'cs') || a.id.localeCompare(b.id))
}

export async function getPageLayout(db: Db | Tx, id: string): Promise<PageLayoutDef | null> {
  const row = await db.selectFrom('settings.page_layouts').selectAll().where('id', '=', id).executeTakeFirst()
  return row ? toDef(row) : null
}

// Pravidla obsahu rozložení proti standardním polím z x-record-fields a vlastním polím entity. Archivované vlastní pole smí
// zůstat, jen nejde nově umístit, aby archivace pole nepůsobila zpětně na uložené rozložení.
async function sectionErrors(tx: Tx, catalog: RecordFieldCatalog, entity: CustomEntity, sections: LayoutSection[], before: LayoutSection[] | null): Promise<FieldError[]> {
  const errors: FieldError[] = []
  const standard = new Map(catalog[entity].map((f) => [f.key, f]))
  const custom = new Map((await loadCustomFields(tx, entity)).map((d) => [`custom.${d.key}`, d]))
  const kept = new Set((before ?? []).flatMap((s) => s.fields.map((f) => f.field)))
  const seenFields = new Set<string>()
  const seenSections = new Set<string>()
  sections.forEach((section, si) => {
    if (seenSections.has(section.key)) errors.push({ field: `sections.${si}.key`, message: msg('api.page_layouts.sekce_se_opakuje') })
    seenSections.add(section.key)
    section.fields.forEach((item, fi) => {
      const at = `sections.${si}.fields.${fi}`
      const s = standard.get(item.field)
      const c = custom.get(item.field)
      if (!s && !c) errors.push({ field: `${at}.field`, message: msg('api.page_layouts.nezname_pole', { field: item.field }) })
      else if (c && c.status === 'archived' && !kept.has(item.field)) errors.push({ field: `${at}.field`, message: msg('api.page_layouts.pole_je_archivovane') })
      if (seenFields.has(item.field)) errors.push({ field: `${at}.field`, message: msg('api.page_layouts.pole_se_opakuje') })
      seenFields.add(item.field)
      if (item.required && s && s.form === 'none') errors.push({ field: `${at}.required`, message: msg('api.page_layouts.povinne_jen_ve_formulari') })
    })
  })
  const missing = catalog[entity].filter((f) => f.createRequired && !seenFields.has(f.key)).map((f) => f.key)
  if (missing.length) errors.push({ field: 'sections', message: msg('api.page_layouts.chybi_povinna_pole', { fields: missing }) })
  return errors
}

export type LayoutInput = {
  entity?: CustomEntity
  name?: string
  status?: 'active' | 'archived'
  is_default?: boolean
  roles?: string[]
  priority?: number
  sections?: LayoutSection[]
}

type Deps = { policies: Pick<PolicyReader, 'get'>; catalog: RecordFieldCatalog }

// Změny rozložení entity se řadí zámkem entity: strop počtu, výchozí rozložení a přiřazení rolí se tak čtou a mění bez souběhu.
async function lockEntity(tx: Tx, entity: CustomEntity) {
  await sql`SELECT pg_advisory_xact_lock(815200300, ${CUSTOM_ENTITIES.indexOf(entity)})`.execute(tx)
}

async function assignRoles(tx: Tx, layout: PageLayoutDef, roles: string[]) {
  const taken = await tx
    .selectFrom('settings.page_layout_roles as r')
    .innerJoin('settings.page_layouts as l', 'l.id', 'r.layout_id')
    .select(['r.role', 'l.name'])
    .where('r.entity', '=', layout.entity)
    .where('r.role', 'in', roles.length ? roles : ['-'])
    .where('r.layout_id', '<>', layout.id)
    .execute()
  if (taken.length) throw problems.conflict(msg('api.page_layouts.role_ma_jine_rozlozeni', { roles: taken.map((t) => t.role).sort(), layout: taken[0]!.name }))
  await tx.deleteFrom('settings.page_layout_roles').where('layout_id', '=', layout.id).execute()
  if (roles.length) await tx.insertInto('settings.page_layout_roles').values(roles.map((role) => ({ entity: layout.entity, role, layout_id: layout.id }))).execute()
}

async function activeCount(tx: Tx, entity: CustomEntity): Promise<number> {
  const r = await tx.selectFrom('settings.page_layouts').select((eb) => eb.fn.countAll<string>().as('n')).where('entity', '=', entity).where('status', '=', 'active').executeTakeFirstOrThrow()
  return Number(r.n)
}

// Nové výchozí rozložení převezme roli výchozího v téže transakci, takže entita má vždy nejvýš jedno.
async function clearDefault(tx: Tx, entity: CustomEntity, exceptId: string): Promise<string[]> {
  const rows = await tx
    .updateTable('settings.page_layouts')
    .set({ is_default: false, version: sql`version + 1`, changed_at: new Date() })
    .where('entity', '=', entity)
    .where('is_default', '=', true)
    .where('id', '<>', exceptId)
    .returning('id')
    .execute()
  return rows.map((r) => r.id)
}

export async function createPageLayout(tx: Tx, b: LayoutInput, actorId: string, deps: Deps): Promise<{ def: PageLayoutDef; undefaulted: string[] }> {
  const entity = b.entity!
  await lockEntity(tx, entity)
  const errors = await sectionErrors(tx, deps.catalog, entity, b.sections!, null)
  const max = await deps.policies.get<number>('page_layouts_max_per_entity')
  if ((await activeCount(tx, entity)) >= max) errors.push({ field: 'entity', message: msg('api.page_layouts.prilis_mnoho_rozlozeni', { max }) })
  if (errors.length) throw problems.validation(errors)
  const id = randomUUID()
  const undefaulted = b.is_default ? await clearDefault(tx, entity, id) : []
  const now = new Date()
  const row = await tx
    .insertInto('settings.page_layouts')
    .values({
      id,
      entity,
      name: b.name!,
      status: 'active',
      is_default: b.is_default ?? false,
      roles: [...new Set(b.roles ?? [])].sort(),
      priority: b.priority ?? 0,
      sections: JSON.stringify(b.sections),
      version: 1,
      created_by: actorId,
      changed_by: actorId,
      changed_at: now,
    })
    .returningAll()
    .executeTakeFirstOrThrow()
  const def = toDef(row)
  await assignRoles(tx, def, def.roles)
  return { def, undefaulted }
}

export async function updatePageLayout(tx: Tx, id: string, b: LayoutInput, ifMatch: number | null, actorId: string, deps: Deps): Promise<{ def: PageLayoutDef; changed: string[]; undefaulted: string[] }> {
  const found = await getPageLayout(tx, id)
  if (!found) throw problems.notFound()
  await lockEntity(tx, found.entity)
  const row = await tx.selectFrom('settings.page_layouts').selectAll().where('id', '=', id).forUpdate().executeTakeFirstOrThrow()
  requireVersion(ifMatch, row.version)
  const before = toDef(row)
  const next: PageLayoutDef = {
    ...before,
    ...(b.name !== undefined ? { name: b.name } : {}),
    ...(b.status !== undefined ? { status: b.status } : {}),
    ...(b.is_default !== undefined ? { isDefault: b.is_default } : {}),
    ...(b.roles !== undefined ? { roles: [...new Set(b.roles)].sort() } : {}),
    ...(b.priority !== undefined ? { priority: b.priority } : {}),
    ...(b.sections !== undefined ? { sections: b.sections } : {}),
  }
  const errors: FieldError[] = []
  if (next.status === 'archived') {
    // Archivace odebere role a výchozí příznak, pokud je změna výslovně nenastavuje znovu.
    if (b.is_default === true || (b.roles?.length ?? 0) > 0) errors.push({ field: 'status', message: msg('api.page_layouts.archivovane_bez_roli') })
    next.isDefault = false
    next.roles = []
  }
  if (b.sections !== undefined) errors.push(...(await sectionErrors(tx, deps.catalog, before.entity, next.sections, before.sections)))
  if (before.status === 'archived' && next.status === 'active') {
    const max = await deps.policies.get<number>('page_layouts_max_per_entity')
    if ((await activeCount(tx, before.entity)) >= max) errors.push({ field: 'status', message: msg('api.page_layouts.prilis_mnoho_rozlozeni', { max }) })
  }
  if (errors.length) throw problems.validation(errors)
  const columns: [keyof PageLayoutDef, string][] = [['name', 'name'], ['status', 'status'], ['isDefault', 'is_default'], ['roles', 'roles'], ['priority', 'priority'], ['sections', 'sections']]
  const changed = columns.filter(([k]) => JSON.stringify(before[k]) !== JSON.stringify(next[k])).map(([, c]) => c)
  if (!changed.length) return { def: before, changed, undefaulted: [] }
  const undefaulted = next.isDefault && !before.isDefault ? await clearDefault(tx, before.entity, id) : []
  const updated = await tx
    .updateTable('settings.page_layouts')
    .set({
      name: next.name,
      status: next.status,
      is_default: next.isDefault,
      roles: next.roles,
      priority: next.priority,
      sections: JSON.stringify(next.sections),
      version: before.version + 1,
      changed_by: actorId,
      changed_at: new Date(),
    })
    .where('id', '=', id)
    .returningAll()
    .executeTakeFirstOrThrow()
  const def = toDef(updated)
  if (changed.includes('roles')) await assignRoles(tx, def, def.roles)
  return { def, changed, undefaulted }
}

export type EffectiveLayout = { entity: CustomEntity; source: 'role' | 'default' | 'builtin'; layout_id: string | null; sections: LayoutSection[] }

// Rozložení pro uživatele s danými rolemi: přiřazené některé z rolí s nejvyšší prioritou (při shodě podle názvu), jinak výchozí
// rozložení entity, jinak vestavěné se všemi standardními poli v pořadí kontraktu.
export async function effectiveLayout(db: Db | Tx, catalog: RecordFieldCatalog, entity: CustomEntity, roles: string[], builtinLabel: string): Promise<EffectiveLayout> {
  const assigned = roles.length
    ? await db
        .selectFrom('settings.page_layout_roles as r')
        .innerJoin('settings.page_layouts as l', 'l.id', 'r.layout_id')
        .selectAll('l')
        .where('r.entity', '=', entity)
        .where('r.role', 'in', roles)
        .where('l.status', '=', 'active')
        .execute()
    : []
  const best = assigned.map(toDef).sort((a, b) => b.priority - a.priority || a.name.localeCompare(b.name, 'cs') || a.id.localeCompare(b.id))[0]
  if (best) return { entity, source: 'role', layout_id: best.id, sections: best.sections }
  const fallback = await db.selectFrom('settings.page_layouts').selectAll().where('entity', '=', entity).where('is_default', '=', true).executeTakeFirst()
  if (fallback) return { entity, source: 'default', layout_id: fallback.id, sections: toDef(fallback).sections }
  return { entity, source: 'builtin', layout_id: null, sections: [{ key: 'details', label: builtinLabel, label_translations: {}, columns: 2, fields: catalog[entity].map((f) => ({ field: f.key })) }] }
}
