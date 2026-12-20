import { definePort } from '../../platform/modules.js'
import type { RequestContext } from '../../platform/modules.js'
import type { Db, Tx } from '../../platform/db.js'
import type { Gate } from './gates.js'
import type { FeatureReader } from '../../platform/features.js'

// Porty obchodů (ADR-139). Vlastní je modul obchodů, implementuje je modul, který chování dodává.

// Vyhodnocení splnění bran. Implementuje modul podprocesů D8 (ADR-49, ADR-72).
export type GateEvaluator = (ctx: RequestContext, deal: { id: string }, gates: Gate[]) => Promise<Gate[]>

export type InvalidationCause = 'amount_changed' | 'list_amount_changed' | 'line_items_changed' | 'currency_changed' | 'owner_changed'

// Schvalování slev z modulu D8 (ADR-65, ADR-72, ADR-86).
export type DealApprovals = {
  hasActive(ctx: RequestContext, dealId: string): Promise<boolean>
  // Synchronně zneplatní aktivní i dokončené schválení obchodu. Vrací true, pokud nějaké zneplatnilo.
  invalidate(ctx: RequestContext, dealId: string, cause: InvalidationCause): Promise<boolean>
  // Přepočet schvalovatelů a řešitelů po změně vlastníka (ADR-86, ADR-97). Vrací true, pokud zneplatnil schválení.
  ownerChanged(ctx: RequestContext, dealId: string, newOwnerId: string): Promise<boolean>
}

// Stav brány pro pruh fází (ADR-119). Čtení bez vedlejších účinků: nic nezamyká a neshodné schválení nezneplatní.
// Čtečka flagů rozhoduje o pravidlech s marží stejně jako při přechodu (ADR-137).
export type GateReason = 'satisfied' | 'not_required' | 'in_progress' | 'missing' | 'approval_mismatch'
export type GateStatus = Gate & { satisfied: boolean; reason: GateReason; process_id: string | null }
export type GateStatusReader = (db: Db | Tx, features: FeatureReader, dealId: string, gates: Gate[]) => Promise<GateStatus[]>

// Obchody z konverze zahrnutých leadů pro výmaz (ADR-89, ADR-98). Implementuje modul leadů.
export type ConvertedDeals = (db: Db | Tx, leadIds: string[]) => Promise<string[]>

export const gateEvaluatorPort = definePort<GateEvaluator>('deals', 'gate_evaluator')
export const gateStatusPort = definePort<GateStatusReader>('deals', 'gate_status')
export const approvalsPort = definePort<DealApprovals>('deals', 'approvals')
export const convertedDealsPort = definePort<ConvertedDeals>('deals', 'converted_deals')

export const allDealPorts = [gateEvaluatorPort, gateStatusPort, approvalsPort, convertedDealsPort]
