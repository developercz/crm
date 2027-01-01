import type { TenantTx } from './db.js'

// Zápis auditu bez osobních údajů a bez těla požadavku (ADR-149). Id záznamů jsou pseudonymní identifikátory.
export type AuditEntry = {
  actorType: 'user' | 'client' | 'system' | 'public'
  actorId: string | null
  action: string
  entityType: string
  entityId: string | null
  outcome?: 'success' | 'denied'
  changedFields?: string[]
  correlationId: string | null
  // Kód důvodu z výčtu operace a poznámka bez osobních údajů (ADR-298).
  reasonCode?: string | null
  note?: string | null
}

export async function writeAudit(tx: TenantTx, e: AuditEntry): Promise<void> {
  await tx
    .insertInto('audit.log')
    .values({ tenant_id: tx.tenantId, actor_type: e.actorType, actor_id: e.actorId, action: e.action, entity_type: e.entityType, entity_id: e.entityId, outcome: e.outcome ?? 'success', changed_fields: e.changedFields ?? [], correlation_id: e.correlationId, reason_code: e.reasonCode ?? null, note: e.note ?? null })
    .execute()
}
