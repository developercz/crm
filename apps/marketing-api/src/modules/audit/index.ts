import { sql } from 'kysely'
import type { ModuleDefinition } from '../../platform/modules.js'
import { decodeCursor, encodeCursor } from '../cursor.js'

// Čtení auditu (ADR-149). Zápis dělá platforma funkcí writeAudit v transakci operace.
export function auditModule(): ModuleDefinition {
  return {
    id: 'audit',
    category: 'platform',
    dependsOn: ['tenants'],
    schema: 'audit',
    operations: {
      async listAudit(ctx) {
        const limit = Number(ctx.query.limit ?? 50)
        const cursor = decodeCursor(ctx.query.cursor)
        let q = ctx.tx.selectFrom('audit.log').select(['id', 'actor_type', 'actor_id', 'action', 'entity_type', 'entity_id', 'outcome', 'correlation_id', 'reason_code', 'note', 'created_at'])
        if (cursor) q = q.where(sql<boolean>`(created_at, id) < (${cursor.t}::timestamptz, ${cursor.id}::uuid)`)
        const rows = await q.orderBy('created_at', 'desc').orderBy('id', 'desc').limit(limit + 1).execute()
        const page = rows.slice(0, limit)
        return {
          status: 200,
          body: {
            items: page.map((r) => ({ ...r, created_at: r.created_at.toISOString() })),
            next_cursor: rows.length > limit ? encodeCursor(page[page.length - 1]!.created_at, page[page.length - 1]!.id) : null,
          },
        }
      },
    },
  }
}
