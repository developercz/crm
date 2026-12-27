import { sql } from 'kysely'
import { personalCustomKeys, withoutKeys } from '../../platform/custom-fields.js'
import { anonymizeCustomValueHistory } from '../../platform/custom-value-history.js'
import { replayById, type ModuleDefinition, type PortResolver } from '../../platform/modules.js'
import { pipelineOperations } from './pipelines.js'
import { dealsConfigRefs, pipelineConfigKind } from './config.js'
import { dealOperations } from './deals.js'
import { clearAuditReasons } from '../../platform/audit.js'
import { allDealPorts, convertedDealsPort } from './ports.js'
import type { Job } from '../../platform/scheduler.js'
import type { Db, Tx } from '../../platform/db.js'
import { dealSearch } from './search.js'
import { dealLookup, dealReport, pipelineLookup, stageLookup } from './report.js'

// Obchody a pipeline. Vyhodnocení bran, schválení a stavu bran dodá přes porty modul podprocesů D8 (ADR-139).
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

export function createDealsModule(ports: PortResolver): ModuleDefinition {
  return {
    id: 'deals',
    category: 'domain',
    dependsOn: ['platform', 'org', 'settings', 'core'],
    migrations: 'deals',
    search: [dealSearch],
    reportSources: [dealReport],
    reportLookups: [dealLookup, stageLookup, pipelineLookup],
    ports: allDealPorts,
    // Obchod nese poznámky a důvody, které mohou obsahovat osobní údaje. Volný text anonymizuje ve své fázi (ADR-89, ADR-98).
    personalData: true,
    erasurePhase: 3,
    // Klasifikace sloupců pro anonymizaci kopie databáze v sandboxu (ADR-213).
    anonymization: {
      personal: {
        'deals.deals.custom': { custom: 'deal' },
        'deals.deals.hold_reason': 'text',
        'deals.deals.loss_note': 'text',
        'deals.deals.name': 'text',
        'deals.history.reason': 'text',
      },
      safe: [
        'deals.deals.currency',
        'deals.history.currency',
        'deals.deals.forecast_category',
        'deals.deals.loss_reason_code',
        'deals.deals.origin_id',
        'deals.deals.origin_object',
        'deals.deals.origin_system',
        'deals.history.cause',
        'deals.history.change_type',
        'deals.history.forecast_category',
        'deals.history.from_status',
        'deals.history.loss_reason_code',
        'deals.history.to_status',
        'deals.pipelines.config_key',
        'deals.pipelines.name',
        'deals.pipelines.name_translations',
        'deals.stages.config_key',
        'deals.stages.forecast_category',
        'deals.stages.gates',
        'deals.stages.name',
        'deals.stages.name_translations',
      ],
    },
    // Volný text obchodů, jejichž primary_contact_id je zahrnutý kontakt, a obchodů z konverze zahrnutého leadu (ADR-89, ADR-98).
    async erase(tx, scope) {
      const fromContacts = await dealIdsOfContacts(tx, scope.contactIds)
      const fromLeads = await ports.get(convertedDealsPort)(tx, scope.leadIds)
      const ids = [...new Set([...fromContacts, ...fromLeads])]
      if (!ids.length) return { deals: 0, deal_history: 0, deal_custom: 0, deal_custom_history: 0 }
      const deals = await tx
        .updateTable('deals.deals')
        .set((eb) => ({ loss_note: null, hold_reason: null, version: eb('version', '+', 1), updated_at: new Date() }))
        .where('id', 'in', ids)
        .where((eb) => eb.or([eb('loss_note', 'is not', null), eb('hold_reason', 'is not', null)]))
        .executeTakeFirst()
      const history = await tx.updateTable('deals.history').set({ reason: null }).where('deal_id', 'in', ids).where('reason', 'is not', null).executeTakeFirst()
      await clearAuditReasons(tx, 'deal', ids)
      // Hodnoty vlastních polí s příznakem osobního údaje včetně archivovaných polí (ADR-198). Ostatní vlastní pole zůstávají.
      const personal = await personalCustomKeys(tx, 'deal')
      const custom = personal.length
        ? await tx
            .updateTable('deals.deals')
            .set((eb) => ({ custom: withoutKeys('custom', personal), version: eb('version', '+', 1), updated_at: new Date() }))
            .where('id', 'in', ids)
            .where(sql<boolean>`custom ?| ${personal}::text[]`)
            .executeTakeFirst()
        : { numUpdatedRows: 0n }
      // Historie vlastních polí obchodů: hodnoty polí s osobním údajem včetně archivovaných, ostatní zůstávají (ADR-207).
      const customHistory = await anonymizeCustomValueHistory(tx, 'deal', ids, personal)
      return { deals: Number(deals.numUpdatedRows), deal_history: Number(history.numUpdatedRows), deal_custom: Number(custom.numUpdatedRows), deal_custom_history: customHistory }
    },
    // Opakování podle klíče idempotence čte aktuální stav záznamu (ADR-142).
    replays: {
      createPipeline: replayById('getPipeline'),
      createDeal: replayById('getDeal'),
      changeDealStage: replayById('getDeal'),
      changeDealPipeline: replayById('getDeal'),
      setDealHold: replayById('getDeal'),
    },
    operations: { ...pipelineOperations, ...dealOperations(ports) },
    configKinds: [pipelineConfigKind],
    configRefs: dealsConfigRefs,
    jobs: [holdExpiryJob],
    // Obchody sloučené firmy přejdou na přeživší s historií merged_account a událostí deal.account_changed (ADR-82).
    async mergeParticipant(ctx, entity, mergedId, survivorId) {
      const tx = ctx.db as Tx
      if (entity === 'contact') {
        await tx.updateTable('deals.deals').set({ primary_contact_id: survivorId }).where('primary_contact_id', '=', mergedId).execute()
        return
      }
      if (entity !== 'account') return
      const moved = await tx.updateTable('deals.deals').set((eb) => ({ account_id: survivorId, version: eb('version', '+', 1), updated_at: new Date() })).where('account_id', '=', mergedId).returningAll().execute()
      for (const d of moved) {
        await tx
          .insertInto('deals.history')
          .values({ deal_id: d.id, actor_id: ctx.principal.id, change_type: 'merged_account', cause: 'account_merged', currency: d.currency, amount: d.amount, probability: d.probability, forecast_category: d.forecast_category, on_hold: d.on_hold, on_hold_until: d.on_hold_until, actual_amount: d.actual_amount, closed_at: d.closed_at, loss_reason_code: d.loss_reason_code, from_account_id: mergedId } as never)
          .execute()
        await ctx.events.write(tx, { type: 'deal.account_changed', aggregateType: 'deal', aggregateId: d.id, aggregateVersion: d.version, actor: { type: 'user', id: ctx.principal.id }, correlationId: ctx.correlationId, data: { deal_id: d.id, from_account_id: mergedId, to_account_id: survivorId, cause: 'account_merged' } })
      }
    },
  }
}

// Obchody, jejichž hlavním kontaktem je některý z kontaktů. Výmaz anonymizuje jejich volný text i navázaná data (ADR-89, ADR-128).
export async function dealIdsOfContacts(db: Db | Tx, contactIds: string[]): Promise<string[]> {
  if (!contactIds.length) return []
  return (await db.selectFrom('deals.deals').select('id').where('primary_contact_id', 'in', contactIds).execute()).map((r) => r.id)
}

export { insertDeal, importDeal, dealsByOrigin, stageTargets, dealInfo, dealForApproval, heldDealsDue, type DealForApproval } from './deals.js'
export { teamPipeline, firstOpenStage } from './pipelines.js'
