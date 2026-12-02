import type { ModuleDefinition } from '../../platform/modules.js'
import { pipelineOperations } from './pipelines.js'
import { dealOperations } from './deals.js'
import { noApprovals, withoutProcesses, type DealHooks } from './gates.js'

// Obchody a pipeline. Vyhodnocení bran dodá modul podprocesů D8, do té doby platí withoutProcesses.
export function createDealsModule(hooks: DealHooks = { gates: withoutProcesses, approvals: noApprovals }): ModuleDefinition {
  return {
    id: 'deals',
    category: 'domain',
    dependsOn: ['platform', 'org', 'settings', 'core'],
    migrations: 'deals',
    // Obchod nese poznámky a důvody, které mohou obsahovat osobní údaje. Volný text anonymizuje ve své fázi (ADR-89, ADR-98).
    personalData: true,
    erasurePhase: 3,
    operations: { ...pipelineOperations, ...dealOperations(hooks) },
  }
}

export { insertDeal, dealInfo, dealForApproval, type DealForApproval } from './deals.js'
export { teamPipeline, firstOpenStage } from './pipelines.js'
