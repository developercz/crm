import type { Deal, Pipeline, Stage } from '../../api/types'

// Fáze pipeline pro pruh fází (UX 6.4). Archivované fáze se nenabízí, uzavření je jeden krok na konci.
export const openStages = (p: Pipeline): Stage[] => p.stages.filter((s) => !s.is_won && !s.is_lost && !s.archived).sort((a, b) => a.order - b.order)
export const wonStage = (p: Pipeline): Stage | undefined => p.stages.find((s) => s.is_won && !s.archived)
export const lostStage = (p: Pipeline): Stage | undefined => p.stages.find((s) => s.is_lost && !s.archived)

export type StageState = 'done' | 'current' | 'future'

// Stav fáze vůči obchodu. U uzavřeného obchodu jsou všechny otevřené fáze dokončené.
export function stageState(deal: Deal, stages: Stage[], stage: Stage): StageState {
  if (deal.status !== 'open') return 'done'
  if (stage.id === deal.stage_id) return 'current'
  const current = stages.find((s) => s.id === deal.stage_id)
  return current && stage.order < current.order ? 'done' : 'future'
}

// Dnešní datum v časovém pásmu firmy jako výchozí datum uzavření (ADR-46).
export function today(timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
}
