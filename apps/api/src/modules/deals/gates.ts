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
export type GateEvaluator = (db: Db | Tx, deal: { id: string }, gates: Gate[]) => Promise<Gate[]>

// Bez modulu podprocesů nemůže existovat předprodej ani právní kontrola, takže tyto brány splněné nejsou.
// Schválení slevy splněné je, protože bez pravidel slev ho žádný obchod nevyžaduje (ADR-72).
export const withoutProcesses: GateEvaluator = async (_db, _deal, gates) => gates.filter((g) => g.process_type !== 'discount_approval')
