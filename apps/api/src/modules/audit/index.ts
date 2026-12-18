import type { ModuleDefinition } from '../../platform/modules.js'
import { decodeCursor, encodeCursor } from '../../platform/http.js'
import { readAuditEvents, writeAudit, type AuditRow } from '../../platform/audit.js'

type Row = AuditRow

function toAuditEvent(a: Row) {
  return {
    id: Number(a.id),
    occurred_at: new Date(a.occurred_at).toISOString(),
    actor_type: a.actor_type,
    actor_id: a.actor_id,
    action: a.action,
    outcome: a.outcome,
    entity_type: a.entity_type,
    entity_id: a.entity_id,
    changed_fields: a.changed_fields,
    reason: a.reason,
    correlation_id: a.correlation_id,
  }
}

// Čtení auditu (crm:audit:read). Audit nese jen názvy polí, ne hodnoty. Každé čtení se samo zapíše do auditu
// s použitými filtry, protože auditní záznamy prozrazují, kdo s jakým záznamem pracoval.
export const auditModule: ModuleDefinition = {
  id: 'audit',
  category: 'platform',
  dependsOn: ['platform'],
  migrations: null,
  personalData: false,
  erasurePhase: null,
  operations: {
    async listAuditEvents(ctx) {
      const { limit, entity_type, entity_id, action, outcome, actor_id, from, to } = ctx.query
      const cursor = decodeCursor(ctx.query.cursor, 'bigint')
      const rows = await readAuditEvents(ctx.db, { entity_type, entity_id, action, outcome, actor_id, from, to }, cursor, limit)
      const page = rows.slice(0, limit)
      const last = page.at(-1)
      const filters = Object.entries({ entity_type, entity_id, action, outcome, actor_id, from, to }).filter(([, v]) => v !== undefined).map(([k]) => k)
      await writeAudit(ctx.db, { actorType: 'user', actorId: ctx.principal.id, action: 'audit.read', entityType: entity_type ?? 'audit', entityId: entity_id ?? null, changedFields: filters, correlationId: ctx.correlationId })
      return {
        status: 200,
        body: { items: page.map(toAuditEvent), next_cursor: rows.length > limit && last ? encodeCursor({ t: new Date(last.occurred_at).toISOString(), id: String(last.id) }) : null },
      }
    },
  },
}
