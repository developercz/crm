import type { ModuleDefinition } from '../../platform/modules.js'
import { pipelineOperations } from './pipelines.js'
import { dealOperations } from './deals.js'
import { withoutProcesses, type GateEvaluator } from './gates.js'

// Obchody a pipeline. Vyhodnocení bran dodá modul podprocesů D8, do té doby platí withoutProcesses.
export function createDealsModule(gates: GateEvaluator = withoutProcesses): ModuleDefinition {
  return {
    id: 'deals',
    category: 'domain',
    dependsOn: ['platform', 'org', 'settings', 'core'],
    migrations: 'deals',
    // Obchod nese poznámky a důvody, které mohou obsahovat osobní údaje. Volný text anonymizuje ve své fázi (ADR-89, ADR-98).
    personalData: true,
    erasurePhase: 3,
    operations: { ...pipelineOperations, ...dealOperations(gates) },
  }
}

export { insertDeal, dealInfo } from './deals.js'
export { teamPipeline, firstOpenStage } from './pipelines.js'
