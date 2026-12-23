import { describe, expect, it } from 'vitest'
import legalPilot from '../../../docs/provoz/definice/pravni-kontrola-pilot.json'
import presalesPilot from '../../../docs/provoz/definice/predprodej-pilot.json'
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
    expect(definitionIssues('legal_review', stages, pilot.attachable_to, pilot.resolver_roles)).toEqual([])
  })

  it('řešitelem smí být jen posuzovatel smluv (ADR-175)', () => {
    expect(pilot.resolver_roles).toEqual(['legal'])
  })

  it('fáze Posouzení a Podpis mimo CRM mají frontu role legal a žádnou fázi signature', () => {
    expect(pilot.stages.map((s) => [s.name, s.completion, s.assignee_role ?? null])).toEqual([
      ['Posouzení', 'manual', 'legal'],
      ['Podpis mimo CRM', 'manual', 'legal'],
      ['Dokončeno', 'manual', null],
    ])
  })

  it('role legal je v katalogu oprávnění kontraktu s crm:processes:write i citlivým crm:processes:queue, může proto být frontou', () => {
    expect(PERMISSIONS.find((p) => p.name === 'crm:processes:write')!.roles).toContain('legal')
    expect(PERMISSIONS.find((p) => p.name === 'crm:processes:queue')).toMatchObject({ sensitive: true, roles: ['admin', 'manager', 'legal'] })
  })
})

// Pilotní definice předprodeje omezuje řešitele na obchodníky, manažery a adminy, posuzovatelé smluv řešiteli
// předprodeje nejsou (ADR-175).
describe('pilotní definice předprodeje a role řešitelů v editoru', () => {
  const pilot = presalesPilot as ProcessDefinitionWrite
  const stages: DefStage[] = pilot.stages.map((s, i) => ({ ...s, key: String(i) }))

  it('projde pravidly editoru bez role legal', () => {
    expect(definitionIssues('presales', stages, pilot.attachable_to, pilot.resolver_roles)).toEqual([])
    expect(pilot.resolver_roles).not.toContain('legal')
  })

  it('fronta role mimo role řešitelů je chyba, bez rolí řešitelů ne', () => {
    const withQueue = stages.map((s, i) => (i === 0 ? { ...s, assignee_role: 'legal' as const } : s))
    expect(definitionIssues('presales', withQueue, pilot.attachable_to, pilot.resolver_roles)).toEqual(['queue_outside_roles'])
    expect(definitionIssues('presales', withQueue, pilot.attachable_to, [])).toEqual([])
  })
})
