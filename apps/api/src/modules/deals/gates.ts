import type { RequestContext } from '../../platform/modules.js'
import type { Db, Tx } from '../../platform/db.js'

export type Gate = { process_type: 'presales' | 'discount_approval' | 'legal_review'; required_outcome: 'completed' | 'approved' }
export type StageInfo = { id: string; order: number; is_won: boolean; is_lost: boolean; archived: boolean; gates: Gate[] }

const isOpen = (s: StageInfo) => !s.is_won && !s.is_lost

function unique(gates: Gate[]): Gate[] {
  const seen = new Map<string, Gate>()
  for (const g of gates) seen.set(`${g.process_type}:${g.required_outcome}`, g)
  return [...seen.values()]
}

function openGatesUpTo(stages: StageInfo[], order: number): Gate[] {
  return stages.filter((s) => isOpen(s) && !s.archived && s.order <= order).flatMap((s) => s.gates)
}

// Brány, které se vztahují na přechod (StageGate, ADR-72, ADR-87):
// přechod vpřed do otevřené fáze a znovuotevření kontrolují brány otevřených fází do cílové včetně,
// výhra kontroluje brány všech otevřených fází a fáze výhry, návrat zpět a prohra nekontrolují nic.
export function applicableGates(stages: StageInfo[], from: StageInfo | null, to: StageInfo): Gate[] {
  if (to.is_lost) return []
  if (to.is_won) return unique([...stages.filter((s) => isOpen(s) && !s.archived).flatMap((s) => s.gates), ...to.gates])
  const reopening = from !== null && !isOpen(from)
  const forward = from === null || reopening || to.order > from.order
  return forward ? unique(openGatesUpTo(stages, to.order)) : []
}

// Brány, které platí pro vznik obchodu v dané fázi. Obchod smí vzniknout jen tam, kde je seznam prázdný (ADR-72).
export function gatesForCreation(stages: StageInfo[], stage: StageInfo): Gate[] {
  return isOpen(stage) ? unique(openGatesUpTo(stages, stage.order)) : [{ process_type: 'presales', required_outcome: 'completed' }]
}

// Vyhodnocení splnění bran. Modul podprocesů D8 dodá vlastní vyhodnocení.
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

// convertedDeals dodá modul leadů: obchody z konverze zahrnutých leadů pro výmaz (ADR-89, ADR-98).
// Stav brány pro pruh fází (ADR-119). Čtení bez vedlejších účinků: nic nezamyká a neshodné schválení nezneplatní.
export type GateReason = 'satisfied' | 'not_required' | 'in_progress' | 'missing' | 'approval_mismatch'
export type GateStatus = Gate & { satisfied: boolean; reason: GateReason; process_id: string | null }
export type GateStatusReader = (db: Db | Tx, dealId: string, gates: Gate[]) => Promise<GateStatus[]>

export type DealHooks = {
  gates: GateEvaluator
  gateStatus?: GateStatusReader
  approvals: DealApprovals
  convertedDeals?: (db: Db | Tx, leadIds: string[]) => Promise<string[]>
}

export const noApprovals: DealApprovals = {
  async hasActive() {
    return false
  },
  async invalidate() {
    return false
  },
  async ownerChanged() {
    return false
  },
}

// Bez modulu podprocesů nemůže existovat předprodej ani právní kontrola, takže tyto brány splněné nejsou.
// Schválení slevy splněné je, protože bez pravidel slev ho žádný obchod nevyžaduje (ADR-72).
export const withoutProcesses: GateEvaluator = async (_db, _deal, gates) => gates.filter((g) => g.process_type !== 'discount_approval')

// Totéž pravidlo pro čtení stavu bran bez modulu podprocesů.
export const withoutProcessesStatus: GateStatusReader = async (_db, _dealId, gates) =>
  gates.map((g) => (g.process_type === 'discount_approval' ? { ...g, satisfied: true, reason: 'not_required', process_id: null } : { ...g, satisfied: false, reason: 'missing', process_id: null }))
