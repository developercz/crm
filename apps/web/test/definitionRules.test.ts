import { describe, expect, it } from 'vitest'
import legalPilot from '../../../docs/provoz/definice/pravni-kontrola-pilot.json'
import type { ProcessDefinitionWrite } from '../src/api/types'
import { definitionIssues, type DefStage } from '../src/features/settings/definitionRules'

// Pilotní definice právní kontroly z provozní dokumentace (docs/provoz/docusign-pilot.md). Admin ji v editoru uloží
// bez výhrad a fáze Podpis mimo CRM má stejně jako ukázková fáze Posouzení frontu role sales, takže po posouzení
// podproces nezůstane bez řešitele.
describe('pilotní definice právní kontroly v editoru', () => {
  const pilot = legalPilot as ProcessDefinitionWrite
  const stages: DefStage[] = pilot.stages.map((s, i) => ({ ...s, key: String(i) }))

  it('projde pravidly editoru', () => {
    expect(definitionIssues('legal_review', stages, pilot.attachable_to)).toEqual([])
  })

  it('fáze Podpis mimo CRM má frontu role sales a žádnou fázi signature', () => {
    expect(pilot.stages.map((s) => [s.name, s.completion, s.assignee_role ?? null])).toEqual([
      ['Posouzení', 'manual', null],
      ['Podpis mimo CRM', 'manual', 'sales'],
      ['Dokončeno', 'manual', null],
    ])
  })
})
