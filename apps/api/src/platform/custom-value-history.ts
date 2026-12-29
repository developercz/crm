import { sql } from 'kysely'
import type { Db, Tx } from './db.js'
import type { Job } from './scheduler.js'
import type { CustomEntity } from './custom-fields.js'
import { decodeCursor, encodeCursor } from './http.js'

// Historie změn hodnot vlastních polí (ADR-207). Zapisuje ji platforma v transakci zápisu záznamu, když obsluha úpravy
// ověří hodnoty (prepareCustomValues v režimu update), a sloučení duplicit, když přeživší dostane hodnoty sloučeného záznamu.
// Založení záznamu, import, konverze a výmaz historii nezapisují: založení ukazuje hodnoty na záznamu samém a výmaz hodnoty
// historie anonymizuje. Hodnoty nejdou do auditu, událostí, logu ani metrik (ADR-198).

export type HistorySource = 'user' | 'merge'
// Zápis integračním klientem do pole spravovaného integrací má aktéra client s id klienta z registru (ADR-235).
export type HistoryActorType = 'user' | 'client'
export type HistoryChange = { key: string; oldValue: unknown; newValue: unknown }

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

// Změny mezi stavem před a po zápisu u uvedených klíčů. Klíč bez rozdílu se vynechá.
export function changesBetween(before: Record<string, unknown>, after: Record<string, unknown>, keys: string[]): HistoryChange[] {
  return [...new Set(keys)].filter((k) => !same(before[k], after[k])).map((k) => ({ key: k, oldValue: before[k] ?? null, newValue: after[k] ?? null }))
}

export async function recordCustomValueChanges(
  tx: Db | Tx,
  entry: { entity: CustomEntity; recordId: string; changes: HistoryChange[]; source: HistorySource; actorId: string | null; actorType?: HistoryActorType },
): Promise<number> {
  if (!entry.changes.length) return 0
  const now = new Date()
  await tx
    .insertInto('platform.custom_value_history')
    .values(
      entry.changes.map((c) => ({
        entity: entry.entity,
        record_id: entry.recordId,
        field_key: c.key,
        old_value: c.oldValue === null || c.oldValue === undefined ? null : JSON.stringify(c.oldValue),
        new_value: c.newValue === null || c.newValue === undefined ? null : JSON.stringify(c.newValue),
        source: entry.source,
        actor_type: entry.actorType ?? 'user',
        actor_id: entry.actorId,
        changed_at: now,
        anonymized_at: null,
      })),
    )
    .execute()
  return entry.changes.length
}

// Anonymizace hodnot historie při výmazu ve fázi modulu, který entitu vlastní (ADR-59, ADR-67, ADR-107). Bez keys všech polí
// záznamu (kontakt a lead jsou subjekt výmazu, ADR-198 bod 4), s keys jen uvedených polí (obchod, pole s osobním údajem).
// Kdo, kdy a které pole zůstává. Opakování nic nezmění, obsluha výmazu je idempotentní.
export async function anonymizeCustomValueHistory(tx: Tx, entity: CustomEntity, recordIds: string[], keys?: string[]): Promise<number> {
  if (!recordIds.length || (keys && !keys.length)) return 0
  let q = tx
    .updateTable('platform.custom_value_history')
    .set({ old_value: null, new_value: null, anonymized_at: new Date() })
    .where('entity', '=', entity)
    .where('record_id', 'in', recordIds)
    .where('anonymized_at', 'is', null)
  if (keys) q = q.where('field_key', 'in', keys)
  const r = await q.executeTakeFirst()
  return Number(r.numUpdatedRows)
}

export type HistoryRow = {
  id: number
  fieldKey: string
  oldValue: unknown
  newValue: unknown
  source: HistorySource
  actorType: HistoryActorType
  actorId: string | null
  changedAt: Date
  anonymized: boolean
}

// Stránka historie záznamu od nejnovější změny. Kurzor nese id posledního řádku.
export async function listCustomValueHistory(db: Db | Tx, entity: CustomEntity, recordId: string, limit: number, cursor: string | undefined): Promise<{ items: HistoryRow[]; nextCursor: string | null } | null> {
  const c = decodeCursor(cursor, 'bigint')
  if (cursor && !c) return null
  let q = db.selectFrom('platform.custom_value_history').selectAll().where('entity', '=', entity).where('record_id', '=', recordId)
  if (c) q = q.where('id', '<', c.id)
  const rows = await q.orderBy('id', 'desc').limit(limit + 1).execute()
  const page = rows.slice(0, limit)
  const last = page.at(-1)
  return {
    items: page.map((r) => ({
      id: Number(r.id),
      fieldKey: r.field_key,
      oldValue: r.old_value ?? null,
      newValue: r.new_value ?? null,
      source: r.source as HistorySource,
      actorType: r.actor_type as HistoryActorType,
      actorId: r.actor_id,
      changedAt: new Date(r.changed_at as unknown as string),
      anonymized: r.anonymized_at !== null,
    })),
    nextCursor: rows.length > limit && last ? encodeCursor({ t: '', id: String(last.id) }) : null,
  }
}

// Úklid historie podle politiky custom_value_history_retention_days (ADR-207). Maže po dávkách, aby jedna transakce
// nedržela zámky nad velkým objemem, zbytek smaže další běh.
export const CUSTOM_VALUE_HISTORY_BATCH = 10_000
export const customValueHistoryRetentionJob: Job & { module: string } = {
  module: 'platform',
  name: 'platform.custom_value_history_retention',
  intervalSeconds: 3600,
  async run({ tx, policies }) {
    const days = await policies.get<number>('custom_value_history_retention_days')
    const r = await sql`
      DELETE FROM platform.custom_value_history WHERE id IN (
        SELECT id FROM platform.custom_value_history WHERE changed_at < now() - make_interval(days => ${days}) ORDER BY changed_at LIMIT ${CUSTOM_VALUE_HISTORY_BATCH})`.execute(tx)
    return Number(r.numAffectedRows ?? 0n)
  },
}
