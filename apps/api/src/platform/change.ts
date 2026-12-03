import type { RequestContext } from './modules.js'
import type { Tx } from './db.js'
import { writeAudit } from './audit.js'

export type ChangeRecord = {
  event: { type: string; aggregateType: string; aggregateId: string; aggregateVersion: number; data: Record<string, unknown> } | null
  audit: { action: string; entityType: string; entityId: string; changedFields: string[]; reason?: string | null }
}

// Událost do outboxu a záznam auditu ve stejné transakci jako změna (ADR-36, ADR-56).
export async function recordChange(ctx: RequestContext, change: ChangeRecord) {
  const tx = ctx.db as Tx
  if (change.event) {
    await ctx.events.write(tx, {
      ...change.event,
      actor: { type: 'user', id: ctx.principal.id },
      correlationId: ctx.correlationId,
    })
  }
  await writeAudit(tx, {
    actorType: 'user',
    actorId: ctx.principal.id,
    action: change.audit.action,
    entityType: change.audit.entityType,
    entityId: change.audit.entityId,
    changedFields: change.audit.changedFields,
    reason: change.audit.reason ?? null,
    correlationId: ctx.correlationId,
  })
}
