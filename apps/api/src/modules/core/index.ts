import type { ModuleDefinition } from '../../platform/modules.js'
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
