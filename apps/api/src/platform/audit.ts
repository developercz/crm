import type { Tx, Db } from './db.js'

export type AuditEntry = {
  actorType: 'user' | 'system' | 'integration'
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
      actor_type: e.actorType,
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
