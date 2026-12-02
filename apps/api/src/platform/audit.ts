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
