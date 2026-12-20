import type { ModuleDefinition } from '../../platform/modules.js'
import { decodeCursor, encodeCursor } from '../../platform/http.js'
import { clearAuditReasons, readAuditEvents, writeAudit, type AuditRow } from '../../platform/audit.js'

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

// Fáze výmazu auditu: po obchodech a podprocesech, před vlastníky subjektu (ADR-89, ADR-107).
export const AUDIT_ERASURE_PHASE = 4

// Čtení auditu (crm:audit:read). Audit nese jen názvy polí, ne hodnoty. Každé čtení se samo zapíše do auditu
// s použitými filtry, protože auditní záznamy prozrazují, kdo s jakým záznamem pracoval.
export const auditModule: ModuleDefinition = {
  id: 'audit',
  category: 'platform',
  dependsOn: ['platform'],
  migrations: null,
  // Důvod auditního záznamu je volný text a může nést osobní údaje subjektu.
  personalData: true,
  erasurePhase: AUDIT_ERASURE_PHASE,
  // Důvody u kontaktů a leadů z výmazu smaže ve vlastní fázi před modulem vlastnícím subjekt (ADR-89).
  // Důvody u obchodů, podprocesů a úkolů mažou ty moduly samy, protože množinu zasažených záznamů určují ony (ADR-128).
  // Opakování nic nezdvojí, maže se jen neprázdný důvod.
  async erase(tx, scope) {
    const contacts = await clearAuditReasons(tx, 'contact', scope.contactIds)
    const leads = await clearAuditReasons(tx, 'lead', scope.leadIds)
    return { audit_reasons: contacts + leads }
  },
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
        body: { items: page.map(toAuditEvent), next_cursor: rows.length > limit && last ? encodeCursor({ t: last.cursor_t, id: String(last.id) }) : null },
      }
    },
  },
}
