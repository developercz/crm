import type { ModuleDefinition } from '../platform/modules.js'
import { coreModule } from './core/index.js'
import { orgModule } from './org/index.js'
import { settingsModule } from './settings/index.js'
import { createLeadsModule } from './leads/index.js'
import { createDealsModule } from './deals/index.js'
import { dealApprovals, leadProcesses, processGates, processesModule } from './processes/index.js'
import { tasksModule } from './tasks/index.js'
import { accessModule } from './access/index.js'
import { activitiesModule } from './activities/index.js'
import { dedupeModule, leadDuplicates } from './dedupe/index.js'

// Registr modulů (ADR-33). Nový modul se přidá sem a do migrací pod svým id.
export const platformModule: ModuleDefinition = {
  id: 'platform',
  category: 'platform',
  dependsOn: [],
  migrations: 'platform',
  personalData: false,
  erasurePhase: null,
  operations: {},
}

export const modules: ModuleDefinition[] = [platformModule, settingsModule, orgModule, coreModule, createDealsModule({ gates: processGates, approvals: dealApprovals }), createLeadsModule(leadProcesses, leadDuplicates), processesModule, tasksModule, accessModule, activitiesModule, dedupeModule]
