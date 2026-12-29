import type { Db, Tx } from './db.js'
import { msg, problems, type FieldError } from './problem.js'
import { requireVersion } from './http.js'
import { loadCustomFields, type CustomFieldDef } from './custom-fields.js'

// Přenos vlastních polí leadu do nové firmy, kontaktu a obchodu při konverzi (ADR-203). Jeden řádek konfigurace v platform,
// protože ho čte modul leads v transakci konverze a spravuje modul nastavení jen přes funkce tohoto souboru (ADR-139).

export type MappingTarget = 'account' | 'contact' | 'deal'
export type MappingItem = { lead_field: string; target_entity: MappingTarget; target_field: string }
export type Mapping = { items: MappingItem[]; version: number; changedBy: string | null; changedAt: Date | null }

export async function loadMapping(db: Db | Tx, forUpdate = false): Promise<Mapping> {
  let q = db.selectFrom('platform.lead_conversion_mapping').selectAll().where('id', '=', 1)
  if (forUpdate) q = q.forUpdate()
  const row = await q.executeTakeFirstOrThrow()
  return { items: (row.items ?? []) as MappingItem[], version: row.version, changedBy: row.changed_by, changedAt: row.changed_at ? new Date(row.changed_at) : null }
}

export function mappingView(m: Mapping) {
  return { items: m.items, version: m.version, changed_by: m.changedBy, changed_at: m.changedAt ? m.changedAt.toISOString() : null }
}

// Typ zdroje a cíle sedí, když cíl přijme každou platnou hodnotu zdroje beze změny: stejný typ, text do dlouhého textu, číslo
// do čísla s aspoň stejným počtem míst a odkaz na záznam stejné entity. Volby číselníku se ověří až u konkrétní hodnoty.
export function compatible(source: CustomFieldDef, target: CustomFieldDef): boolean {
  if (source.type === 'text' && target.type === 'long_text') return true
  if (source.type !== target.type) return false
  if (source.type === 'number') return (target.scale ?? 0) >= (source.scale ?? 0)
  if (source.type === 'record') return source.refEntity === target.refEntity
  return true
}

export async function replaceMapping(tx: Tx, items: MappingItem[], ifMatch: number | null, actorId: string): Promise<{ mapping: Mapping; changed: boolean }> {
  const current = await loadMapping(tx, true)
  requireVersion(ifMatch, current.version)
  const defs = await loadCustomFields(tx)
  const find = (entity: string, key: string) => defs.find((d) => d.entity === entity && d.key === key)
  const errors: FieldError[] = []
  const targets = new Set<string>()
  items.forEach((it, i) => {
    const source = find('lead', it.lead_field)
    const target = find(it.target_entity, it.target_field)
    if (!source || source.status !== 'active') errors.push({ field: `items.${i}.lead_field`, message: msg('api.conversion_mapping.zdroj_neni_aktivni_pole') })
    if (!target || target.status !== 'active') errors.push({ field: `items.${i}.target_field`, message: msg('api.conversion_mapping.cil_neni_aktivni_pole') })
    // Pole spravované integrací nepatří uživatelům: jako cíl by ho konverze nezapsala (ADR-235), jako zdroj by vznikla kopie
    // údaje integrace v poli, které spravují uživatelé, a údaj by měl dva vlastníky (ADR-224, ADR-254).
    if (source?.ownerClientId) errors.push({ field: `items.${i}.lead_field`, message: msg('api.conversion_mapping.pole_spravuje_integrace') })
    if (target?.ownerClientId) errors.push({ field: `items.${i}.target_field`, message: msg('api.conversion_mapping.pole_spravuje_integrace') })
    if (source && target && !compatible(source, target)) {
      errors.push({ field: `items.${i}.target_field`, message: msg('api.conversion_mapping.typy_nesedi', { source: source.type, target: target.type }) })
    }
    const t = `${it.target_entity}:${it.target_field}`
    if (targets.has(t)) errors.push({ field: `items.${i}.target_field`, message: msg('api.conversion_mapping.cil_ma_vic_zdroju') })
    targets.add(t)
  })
  if (errors.length) throw problems.validation(errors)
  if (JSON.stringify(items) === JSON.stringify(current.items)) return { mapping: current, changed: false }
  const row = await tx
    .updateTable('platform.lead_conversion_mapping')
    .set({ items: JSON.stringify(items), version: current.version + 1, changed_by: actorId, changed_at: new Date() })
    .where('id', '=', 1)
    .returningAll()
    .executeTakeFirstOrThrow()
  return { mapping: { items: row.items as MappingItem[], version: row.version, changedBy: row.changed_by, changedAt: row.changed_at ? new Date(row.changed_at) : null }, changed: true }
}

// Hodnoty vlastních polí leadu rozdělené podle cílové entity podle mapování. Pole leadu bez hodnoty se nepřenáší.
// Archivované nebo neexistující cílové pole hodnotu odmítne při ověření a konverze ho uvede v nepřenesených.
// Uložená položka, jejíž zdroj se mezitím stal polem spravovaným integrací, se nepřenese a vrátí se v skipped (ADR-254).
// Cíl spravovaný integrací odmítne ověření zápisu stejně jako jiný nepřijatý cíl (ADR-235).
export async function mappedCustomValues(db: Db | Tx, leadCustom: Record<string, unknown>): Promise<{ values: Record<MappingTarget, Record<string, unknown>>; skipped: { entity: MappingTarget; key: string }[] }> {
  const { items } = await loadMapping(db)
  const values: Record<MappingTarget, Record<string, unknown>> = { account: {}, contact: {}, deal: {} }
  const skipped: { entity: MappingTarget; key: string }[] = []
  const managed = new Set((await loadCustomFields(db)).filter((d) => d.entity === 'lead' && d.ownerClientId).map((d) => d.key))
  for (const it of items) {
    const value = leadCustom[it.lead_field]
    if (value === undefined || value === null) continue
    if (managed.has(it.lead_field)) {
      skipped.push({ entity: it.target_entity, key: it.target_field })
      continue
    }
    values[it.target_entity][it.target_field] = value
  }
  return { values, skipped }
}
