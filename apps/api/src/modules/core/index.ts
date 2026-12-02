import type { ModuleDefinition } from '../../platform/modules.js'
import type { Db, Tx } from '../../platform/db.js'
import { accountOperations } from './accounts.js'
import { contactOperations } from './contacts.js'

// Fáze výmazu: moduly, které subjekt dohledávají podle údajů, mají nižší číslo,
// modul vlastnící subjekt je poslední (ADR-67). Jádro vlastní kontakty.
export const CORE_ERASURE_PHASE = 4

export const coreModule: ModuleDefinition = {
  id: 'core',
  category: 'domain',
  dependsOn: ['platform', 'org'],
  migrations: 'core',
  personalData: true,
  erasurePhase: CORE_ERASURE_PHASE,
  operations: { ...accountOperations, ...contactOperations },
}

// Veřejné API jádra pro ostatní moduly (ADR-35). Jiné moduly do schématu core nepíšou.
export type RecordState = { exists: boolean; active: boolean; locked: boolean }

export async function accountState(db: Db | Tx, id: string): Promise<RecordState> {
  const r = await db.selectFrom('core.accounts').select(['status', 'merged_into_id']).where('id', '=', id).executeTakeFirst()
  return { exists: !!r, active: !!r && r.status === 'active' && !r.merged_into_id, locked: false }
}

export async function contactState(db: Db | Tx, id: string): Promise<RecordState> {
  const r = await db.selectFrom('core.contacts').select(['status', 'merged_into_id', 'erasure_pending', 'anonymized_at']).where('id', '=', id).executeTakeFirst()
  return {
    exists: !!r,
    active: !!r && r.status === 'active' && !r.merged_into_id && !r.anonymized_at,
    locked: !!r?.erasure_pending,
  }
}
