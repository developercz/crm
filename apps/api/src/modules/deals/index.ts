import type { ModuleDefinition } from '../../platform/modules.js'
import { pipelineOperations } from './pipelines.js'
import { dealOperations } from './deals.js'
import { noApprovals, withoutProcesses, type DealHooks } from './gates.js'
import type { Job } from '../../platform/scheduler.js'

// Obchody a pipeline. Vyhodnocení bran dodá modul podprocesů D8, do té doby platí withoutProcesses.
// Konec pozastavení s politikou auto_resume obnoví obchod systémovou změnou (ADR-69, ADR-84).
// Hodnotu reminder_task obsluhuje modul úkolů.
const holdExpiryJob: Job = {
  name: 'deals.hold_expiry',
  intervalSeconds: 300,
  async run(job) {
    if ((await job.policies.get<string>('deal_hold_expiry_action')) !== 'auto_resume') return 0
    const today = await job.policies.today()
    const due = await job.tx
      .selectFrom('deals.deals as d')
      .innerJoin('deals.stages as s', 's.id', 'd.stage_id')
      .selectAll('d')
      .select('s.forecast_category as stage_forecast')
      .where('d.on_hold', '=', true)
      .where('d.on_hold_until', '<=', today)
      .forUpdate('d')
      .skipLocked()
      .execute()
    for (const d of due) {
      const version = d.version + 1
      const resumed = await job.tx
        .updateTable('deals.deals')
        .set({ on_hold: false, on_hold_until: null, hold_reason: null, forecast_category: d.stage_forecast, version, updated_at: new Date() })
        .where('id', '=', d.id)
        .returningAll()
        .executeTakeFirstOrThrow()
      await job.tx
        .insertInto('deals.history')
        .values({
          deal_id: d.id,
          actor_id: null,
          change_type: 'hold_changed',
          cause: 'hold_expired',
          currency: resumed.currency,
          amount: resumed.amount,
          probability: resumed.probability,
          forecast_category: resumed.forecast_category,
          on_hold: false,
          on_hold_until: null,
          actual_amount: resumed.actual_amount,
          closed_at: resumed.closed_at,
          loss_reason_code: resumed.loss_reason_code,
        } as never)
        .execute()
      await job.event({ type: 'deal.hold_changed', aggregateType: 'deal', aggregateId: d.id, aggregateVersion: version, data: { deal_id: d.id, on_hold: false, on_hold_until: null, cause: 'hold_expired' } })
      await job.audit('deal.hold_expired', 'deal', d.id, ['on_hold'])
    }
    return due.length
  },
}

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
    jobs: [holdExpiryJob],
  }
}

export { insertDeal, dealInfo, dealForApproval, heldDealsDue, type DealForApproval } from './deals.js'
export { teamPipeline, firstOpenStage } from './pipelines.js'
