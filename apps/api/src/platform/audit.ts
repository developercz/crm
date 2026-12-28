import type { Selectable } from 'kysely'
import type { Database, Tx, Db } from './db.js'
import { cursorTime, timeText } from './http.js'
import { actorTypeOf } from './integration-clients.js'

export type AuditEntry = {
  actorType: 'user' | 'system' | 'integration' | 'client'
  actorId: string | null
  action: string
  outcome?: 'success' | 'denied' | 'failed'
  entityType: string
  entityId: string | null
  changedFields?: string[]
  reason?: string | null
  correlationId?: string | null
}

// Audit nese jen názvy polí, ne hodnoty. Zápis je ve stejné transakci jako změna.
export async function writeAudit(tx: Tx | Db, e: AuditEntry) {
  await tx
    .insertInto('platform.audit_events')
    .values({
      // Uživatel s id integračního klienta požadavku se zapíše jako aktér client (ADR-214).
      actor_type: actorTypeOf(e.actorType, e.actorId),
      actor_id: e.actorId,
      action: e.action,
      outcome: e.outcome ?? 'success',
      entity_type: e.entityType,
      entity_id: e.entityId,
      changed_fields: e.changedFields ?? [],
      reason: e.reason ?? null,
      correlation_id: e.correlationId ?? null,
    })
    .execute()
}

// Výmaz osobních údajů: důvod v auditu je volný text, u záznamů subjektu se smaže (ADR-89).
// Kdo, kdy a co změnil zůstává, hodnoty audit nikdy nenese.
export async function clearAuditReasons(tx: Tx, entityType: string, ids: string[]): Promise<number> {
  if (!ids.length) return 0
  const r = await tx.updateTable('platform.audit_events').set({ reason: null }).where('entity_type', '=', entityType).where('entity_id', 'in', ids).where('reason', 'is not', null).executeTakeFirst()
  return Number(r.numUpdatedRows)
}

export type AuditRow = Selectable<Database['platform.audit_events']> & { cursor_t: string }

export type AuditFilter = {
  entity_type?: string
  entity_id?: string
  action?: string
  outcome?: string
  actor_id?: string
  from?: string
  to?: string
}

// Čtení auditních záznamů od nejnovějších podle filtrů, kurzoru (čas a id posledního záznamu) a limitu (ADR-139).
// Vrací o jeden záznam navíc, aby volající poznal další stránku.
export async function readAuditEvents(db: Db | Tx, filter: AuditFilter, cursor: { t: string; id: string } | null, limit: number): Promise<AuditRow[]> {
  let q = db.selectFrom('platform.audit_events').selectAll().select(timeText('occurred_at'))
  if (filter.entity_type) q = q.where('entity_type', '=', filter.entity_type)
  if (filter.entity_id) q = q.where('entity_id', '=', filter.entity_id)
  if (filter.action) q = q.where('action', '=', filter.action)
  if (filter.outcome) q = q.where('outcome', '=', filter.outcome as never)
  if (filter.actor_id) q = q.where('actor_id', '=', filter.actor_id)
  if (filter.from) q = q.where('occurred_at', '>=', new Date(filter.from))
  if (filter.to) q = q.where('occurred_at', '<', new Date(filter.to))
  if (cursor) {
    const t = cursorTime(cursor.t)
    q = q.where((eb) => eb.or([eb('occurred_at', '<', t), eb.and([eb('occurred_at', '=', t), eb('id', '<', cursor.id as never)])]))
  }
  return q.orderBy('occurred_at', 'desc').orderBy('id', 'desc').limit(limit + 1).execute()
}
