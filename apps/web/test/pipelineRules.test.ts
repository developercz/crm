import { describe, expect, it } from 'vitest'
import { pipelineIssues, toPipelineWrite, type DraftStage } from '../src/features/settings/pipelineRules'

const st = (over: Partial<DraftStage>): DraftStage => ({ key: Math.random().toString(), name: 'F', probability: 0.1, forecast_category: 'pipeline', is_won: false, is_lost: false, archived: false, gates: [], ...over })
const valid = () => [st({ name: 'Kvalifikace' }), st({ name: 'Nabídka', gates: ['discount_approval'] }), st({ name: 'Výhra', is_won: true }), st({ name: 'Prohra', is_lost: true })]

describe('pravidla pipeline (ADR-72, ADR-87)', () => {
  it('platná pipeline nemá výhrady', () => {
    expect(pipelineIssues(valid())).toEqual([])
  })
  it('první otevřená fáze bez bran, i po archivaci dřívější fáze', () => {
    const stages = valid()
    stages[0]!.archived = true
    expect(pipelineIssues(stages)).toContain('first_open_gated')
  })
  it('prohra bez bran, výhra a prohra zároveň a chybějící fáze', () => {
    expect(pipelineIssues([st({}), st({ is_won: true }), st({ is_lost: true, gates: ['presales'] })])).toEqual(['lost_gated'])
    expect(pipelineIssues([st({}), st({ is_won: true, is_lost: true }), st({ is_lost: true })])).toContain('won_and_lost')
    expect(pipelineIssues([st({}), st({ is_won: true })])).toEqual(['min_stages', 'need_lost'])
  })
  it('zápis pro API: pořadí po desítkách a výsledek brány podle typu podprocesu', () => {
    const body = toPipelineWrite(' Prodej ', undefined, valid())
    expect(body.name).toBe('Prodej')
    expect(body.stages.map((s) => s.order)).toEqual([10, 20, 30, 40])
    expect(body.stages[1]!.gates).toEqual([{ process_type: 'discount_approval', required_outcome: 'approved' }])
  })
})
