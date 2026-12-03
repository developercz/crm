import type { PipelineWrite } from '../../api/types'

export type GateType = 'presales' | 'discount_approval' | 'legal_review'
export type DraftStage = {
  key: string
  id?: string
  name: string
  probability: number
  forecast_category: 'pipeline' | 'best_case' | 'commit' | 'omitted' | 'closed'
  is_won: boolean
  is_lost: boolean
  archived: boolean
  gates: GateType[]
}

export const GATE_TYPES: GateType[] = ['presales', 'discount_approval', 'legal_review']
// Výsledek, který brána vyžaduje, plyne z typu podprocesu (StageGate).
export const GATE_OUTCOME: Record<GateType, 'completed' | 'approved'> = { presales: 'completed', discount_approval: 'approved', legal_review: 'completed' }

export type Issue = 'min_stages' | 'need_open' | 'need_won' | 'need_lost' | 'won_and_lost' | 'first_open_gated' | 'lost_gated' | 'empty_name'

// Pravidla PipelineWrite, ADR-72 a ADR-87. Editor je hlídá hned, API je kontroluje znovu.
export function pipelineIssues(stages: DraftStage[]): Issue[] {
  const issues = new Set<Issue>()
  const live = stages.filter((s) => !s.archived)
  if (stages.length < 3) issues.add('min_stages')
  if (stages.some((s) => !s.name.trim())) issues.add('empty_name')
  if (stages.some((s) => s.is_won && s.is_lost)) issues.add('won_and_lost')
  const open = live.filter((s) => !s.is_won && !s.is_lost)
  if (!open.length) issues.add('need_open')
  if (!live.some((s) => s.is_won)) issues.add('need_won')
  if (!live.some((s) => s.is_lost)) issues.add('need_lost')
  if (open[0]?.gates.length) issues.add('first_open_gated')
  if (stages.some((s) => s.is_lost && s.gates.length)) issues.add('lost_gated')
  return [...issues]
}

// Pořadí v API je order. Editor ho bere z pozice v seznamu po desítkách, aby šla fáze později vložit mezi.
export function toPipelineWrite(name: string, teamId: string | null | undefined, stages: DraftStage[]): PipelineWrite {
  return {
    name: name.trim(),
    ...(teamId !== undefined ? { team_id: teamId } : {}),
    stages: stages.map((s, i) => ({
      ...(s.id ? { id: s.id } : {}),
      name: s.name.trim(),
      probability: s.probability,
      forecast_category: s.forecast_category,
      order: (i + 1) * 10,
      is_won: s.is_won,
      is_lost: s.is_lost,
      archived: s.archived,
      gates: s.gates.map((g) => ({ process_type: g, required_outcome: GATE_OUTCOME[g] })),
    })),
  }
}
