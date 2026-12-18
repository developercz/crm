import type { Selectable } from 'kysely'
import type { ModuleDefinition } from '../../platform/modules.js'
import type { Database } from '../../platform/db.js'
import { cursorTime, decodeCursor, encodeCursor, timeText } from '../../platform/http.js'
import { writeAudit } from '../../platform/audit.js'

type Row = Selectable<Database['platform.audit_events']>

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
      let q = ctx.db.selectFrom('platform.audit_events').selectAll().select(timeText('occurred_at'))
      if (entity_type) q = q.where('entity_type', '=', entity_type)
      if (entity_id) q = q.where('entity_id', '=', entity_id)
      if (action) q = q.where('action', '=', action)
      if (outcome) q = q.where('outcome', '=', outcome)
      if (actor_id) q = q.where('actor_id', '=', actor_id)
      if (from) q = q.where('occurred_at', '>=', new Date(from))
      if (to) q = q.where('occurred_at', '<', new Date(to))
      if (cursor) {
        const t = cursorTime(cursor.t)
        q = q.where((eb) => eb.or([eb('occurred_at', '<', t), eb.and([eb('occurred_at', '=', t), eb('id', '<', cursor.id)])]))
      }
      const rows = await q.orderBy('occurred_at', 'desc').orderBy('id', 'desc').limit(limit + 1).execute()
      const page = rows.slice(0, limit)
      const last = page.at(-1)
      const filters = Object.entries({ entity_type, entity_id, action, outcome, actor_id, from, to }).filter(([, v]) => v !== undefined).map(([k]) => k)
      await writeAudit(ctx.db, { actorType: 'user', actorId: ctx.principal.id, action: 'audit.read', entityType: entity_type ?? 'audit', entityId: entity_id ?? null, changedFields: filters, correlationId: ctx.correlationId })
      return {
        status: 200,
        body: { items: page.map(toAuditEvent), next_cursor: rows.length > limit && last ? encodeCursor({ t: last.cursor_t, id: String(last.id) }) : null },
      }
    },
  },
}
