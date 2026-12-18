import type { ModuleDefinition } from '../platform/modules.js'
import type { ObjectStorage } from '../platform/storage.js'
import type { ShippedMessages } from '../platform/messages.js'
import { createI18nModule } from './i18n/index.js'
import { auditModule } from './audit/index.js'
import { createAttachmentsModule } from './attachments/index.js'
import { coreModule } from './core/index.js'
import { orgModule } from './org/index.js'
import { settingsModule } from './settings/index.js'
import { convertedDealIds, createLeadsModule } from './leads/index.js'
import { createDealsModule } from './deals/index.js'
import { dealApprovals, leadProcesses, processGates, processGateStatus, processesModule } from './processes/index.js'
import { tasksModule } from './tasks/index.js'
import { accessModule } from './access/index.js'
import { activitiesModule } from './activities/index.js'
import { dedupeModule, leadDuplicates } from './dedupe/index.js'
import { createPrivacyModule } from './privacy/index.js'
import { createSearchModule } from './search/index.js'
import { viewsModule } from './views/index.js'
import { notificationsModule } from './notifications/index.js'
import { createInboundModule, defaultInboundSources } from './inbound/index.js'
import type { InboundSource } from '../platform/inbound.js'
import { erasurePlan } from '../platform/erasure.js'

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

// inbound nahrazuje výchozí ověřovače, které odmítají vše. Používá se v testech a pro konektory (ADR-141).
export type ModuleDeps = { storage: ObjectStorage; messages: ShippedMessages; inbound?: InboundSource[] }

export function createModules(deps: ModuleDeps): ModuleDefinition[] {
  const domain = [
    platformModule,
    auditModule,
    createI18nModule(deps.messages),
    settingsModule,
    orgModule,
    coreModule,
    createDealsModule({ gates: processGates, gateStatus: processGateStatus, approvals: dealApprovals, convertedDeals: convertedDealIds }),
    createLeadsModule(leadProcesses, leadDuplicates),
    processesModule,
    tasksModule,
    accessModule,
    activitiesModule,
    dedupeModule,
    createAttachmentsModule(deps.storage),
    viewsModule,
    notificationsModule,
    createInboundModule([...defaultInboundSources.filter((d) => !(deps.inbound ?? []).some((o) => o.operationId === d.operationId)), ...(deps.inbound ?? [])]),
  ]
  // Hledání spojí poskytovatele modulů (ADR-112). Modul soukromí řídí fáze výmazu podle registru ostatních modulů (ADR-67).
  return [...domain, createSearchModule(domain), createPrivacyModule(erasurePlan(domain), deps.storage)]
}

// Úložiště pro nástroje, které moduly jen registrují, například migrace.
export const noStorage: ObjectStorage = {
  presignPut: () => Promise.reject(new Error('Úložiště není nakonfigurované')),
  presignGet: () => Promise.reject(new Error('Úložiště není nakonfigurované')),
  head: () => Promise.reject(new Error('Úložiště není nakonfigurované')),
  copy: () => Promise.reject(new Error('Úložiště není nakonfigurované')),
  putText: () => Promise.reject(new Error('Úložiště není nakonfigurované')),
  getText: () => Promise.reject(new Error('Úložiště není nakonfigurované')),
  list: () => Promise.reject(new Error('Úložiště není nakonfigurované')),
  delete: () => Promise.reject(new Error('Úložiště není nakonfigurované')),
}

// Texty pro nástroje, které moduly jen registrují. Aplikace načte balíčky z nasazení (ADR-108).
export const noMessages: ShippedMessages = { source: 'cs-CZ', bundles: new Map([['cs-CZ', {}]]) }

export const modules = createModules({ storage: noStorage, messages: noMessages })
