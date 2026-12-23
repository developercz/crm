import { describe, expect, it } from 'vitest'
import legalPilot from '../../../docs/provoz/definice/pravni-kontrola-pilot.json'
import type { ProcessDefinitionWrite } from '../src/api/types'
import { definitionIssues, type DefStage } from '../src/features/settings/definitionRules'

// Pilotní definice právní kontroly z provozní dokumentace (docs/provoz/docusign-pilot.md). Admin ji v editoru uloží
// bez výhrad. Fáze Posouzení i Podpis mimo CRM mají frontu role sales, takže podproces nezůstane bez řešitele.
describe('pilotní definice právní kontroly v editoru', () => {
  const pilot = legalPilot as ProcessDefinitionWrite
  const stages: DefStage[] = pilot.stages.map((s, i) => ({ ...s, key: String(i) }))

  it('projde pravidly editoru', () => {
    expect(definitionIssues('legal_review', stages, pilot.attachable_to)).toEqual([])
  })

  it('fáze Posouzení a Podpis mimo CRM mají frontu role sales a žádnou fázi signature', () => {
    expect(pilot.stages.map((s) => [s.name, s.completion, s.assignee_role ?? null])).toEqual([
      ['Posouzení', 'manual', 'sales'],
      ['Podpis mimo CRM', 'manual', 'sales'],
      ['Dokončeno', 'manual', null],
    ])
  })
})
