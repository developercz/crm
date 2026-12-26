import { sql } from 'kysely'
import type { ReportSource } from '../../platform/reports.js'

// Zdroj reportu úkolů (ADR-183). Rozsah dat stejně jako seznam úkolů: řešitel v rozsahu uživatele nebo úkol, který
// uživatel založil (ADR-28, ADR-104).
export const taskReport: ReportSource = {
  entity: 'task',
  from: (db) => db.selectFrom('tasks.tasks as t'),
  fields: {
    id: sql.ref('t.id'),
    title: sql.ref('t.title'),
    due_at: sql.ref('t.due_at'),
    status: sql.ref('t.status'),
    assignee_id: sql.ref('t.assignee_id'),
    created_by: sql.ref('t.created_by'),
    account_id: sql.ref('t.account_id'),
    deal_id: sql.ref('t.deal_id'),
    lead_id: sql.ref('t.lead_id'),
    created_at: sql.ref('t.created_at'),
  },
  scope: async ({ owners, principal }) =>
    owners === null ? sql<boolean>`true` : sql<boolean>`(t.assignee_id = any(${owners}::uuid[]) or t.created_by = ${principal.id}::uuid)`,
}
