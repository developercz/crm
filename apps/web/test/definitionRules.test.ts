import { describe, expect, it } from 'vitest'
import legalPilot from '../../../docs/provoz/definice/pravni-kontrola-pilot.json'
import type { ProcessDefinitionWrite } from '../src/api/types'
import { definitionIssues, type DefStage } from '../src/features/settings/definitionRules'
import { PERMISSIONS } from '../src/api/catalog'

// Pilotní definice právní kontroly z provozní dokumentace (docs/provoz/docusign-pilot.md). Admin ji v editoru uloží
// bez výhrad. Fáze Posouzení i Podpis mimo CRM mají frontu role legal, smlouvu tak po dobu kontroly vidí jen
// posuzovatelé smluv, ne každý obchodník (ADR-174).
describe('pilotní definice právní kontroly v editoru', () => {
  const pilot = legalPilot as ProcessDefinitionWrite
  const stages: DefStage[] = pilot.stages.map((s, i) => ({ ...s, key: String(i) }))

  it('projde pravidly editoru', () => {
    expect(definitionIssues('legal_review', stages, pilot.attachable_to)).toEqual([])
  })

  it('fáze Posouzení a Podpis mimo CRM mají frontu role legal a žádnou fázi signature', () => {
    expect(pilot.stages.map((s) => [s.name, s.completion, s.assignee_role ?? null])).toEqual([
      ['Posouzení', 'manual', 'legal'],
      ['Podpis mimo CRM', 'manual', 'legal'],
      ['Dokončeno', 'manual', null],
    ])
  })

  it('role legal je v katalogu oprávnění kontraktu s crm:processes:write, editor ji proto nabízí jako frontu', () => {
    expect(PERMISSIONS.find((p) => p.name === 'crm:processes:write')!.roles).toContain('legal')
  })
})
