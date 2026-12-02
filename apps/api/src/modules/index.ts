import type { ModuleDefinition } from '../platform/modules.js'
import { accountsModule } from './accounts/index.js'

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

// Organizace zatím jen se schématem pro rozsah dat týmu (ADR-58, ADR-104). API přibude s modulem.
export const orgModule: ModuleDefinition = {
  id: 'org',
  category: 'domain',
  dependsOn: ['platform'],
  migrations: 'org',
  personalData: false,
  erasurePhase: null,
  operations: {},
}

export const modules: ModuleDefinition[] = [platformModule, orgModule, accountsModule]
