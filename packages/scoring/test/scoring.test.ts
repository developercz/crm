import { describe, expect, it } from 'vitest'
import { addPoints, decayFactor, decayedValue, defaultFilter, emptyRule, filterKeys, issueMessageKey, scoreOf, validateRule, type RuleDefinition } from '../src/index.js'

const FIELDS = [
  { key: 'attr.segment', type: 'string' as const },
  { key: 'attr.jmeno', type: 'string' as const, personal: true },
  { key: 'score', type: 'number' as const },
]
const OPTS = { openMaxPoints: 0, conditionFields: FIELDS, crmAvailable: true }
const rule = (over: Partial<RuleDefinition> = {}): RuleDefinition => ({ ...emptyRule(), ...over })

describe('kontrola pravidla bodů (ADR-310)', () => {
  it('platné pravidlo projde', () => {
    expect(validateRule(rule(), OPTS)).toEqual([])
    expect(validateRule(rule({ event: 'crm_lead_status', filter: { lead_statuses: ['qualified'] }, points: 20, cap: { points: 40, days: 30 }, condition: { field: 'attr.segment', op: 'eq', value: 'VIP' } }), OPTS)).toEqual([])
    expect(validateRule(rule({ event: 'crm_deal_lost', points: -10 }), OPTS)).toEqual([])
    expect(validateRule(rule({ event: 'form_confirmed', filter: { form_id: null } }), OPTS)).toEqual([])
  })

  it('body za otevření omezuje politika, kliky ne (rozhodnutí vlastníka k ADR-292 až ADR-299)', () => {
    expect(validateRule(rule({ event: 'email_open', points: 1 }), OPTS)).toEqual([{ path: 'definition.points', code: 'otevreni_nad_strop', params: { max: 0 } }])
    expect(validateRule(rule({ event: 'email_open', points: 1 }), { ...OPTS, openMaxPoints: 2 })).toEqual([])
    expect(validateRule(rule({ event: 'email_click', points: 50 }), OPTS)).toEqual([])
  })

  it('body, strop, filtr a událost mají cestu a kód', () => {
    expect(validateRule(rule({ points: 0 }), OPTS)[0]).toMatchObject({ path: 'definition.points', code: 'neplatne_body' })
    expect(validateRule(rule({ points: 101 }), OPTS)[0]).toMatchObject({ path: 'definition.points', code: 'neplatne_body' })
    expect(validateRule(rule({ points: -5, cap: { points: 10, days: 7 } }), OPTS)).toEqual([{ path: 'definition.cap', code: 'strop_jen_pro_kladne_body' }])
    expect(validateRule(rule({ points: 20, cap: { points: 10, days: 7 } }), OPTS)).toEqual([{ path: 'definition.cap.points', code: 'strop_mensi_nez_body' }])
    expect(validateRule(rule({ cap: { points: 10, days: 0 } }), OPTS)[0]).toMatchObject({ path: 'definition.cap', code: 'neplatny_strop' })
    expect(validateRule(rule({ event: 'crm_lead_status', filter: { lead_statuses: [] } }), OPTS)).toEqual([{ path: 'definition.filter.lead_statuses', code: 'vyberte_stav_leadu' }])
    expect(validateRule(rule({ event: 'crm_lead_status', filter: { lead_statuses: ['disqualified' as never] } }), OPTS)).toEqual([{ path: 'definition.filter.lead_statuses.0', code: 'neplatna_hodnota' }])
    expect(validateRule(rule({ event: 'email_click', filter: { direction: 'any' } }), OPTS)).toEqual([{ path: 'definition.filter.direction', code: 'nadbytecna_hodnota' }])
    expect(validateRule(rule({ event: 'form_confirmed', filter: { form_id: 'x' } }), OPTS)).toEqual([{ path: 'definition.filter.form_id', code: 'neplatna_hodnota' }])
    expect(validateRule(rule({ event: 'nic' as never }), OPTS)[0]).toMatchObject({ path: 'definition.event', code: 'neplatna_udalost' })
    expect(validateRule(null, OPTS)).toEqual([{ path: 'definition', code: 'neplatna_struktura' }])
  })

  it('signály CRM bez konektoru a podmínka s osobním údajem hodnotou', () => {
    expect(validateRule(rule({ event: 'crm_deal_won', points: 30 }), { ...OPTS, crmAvailable: false })).toEqual([{ path: 'definition.event', code: 'crm_neni_pripojeno' }])
    expect(validateRule(rule({ event: 'crm_deal_won', points: 30 }), { ...OPTS, crmAvailable: null })).toEqual([])
    const issues = validateRule(rule({ condition: { field: 'attr.jmeno', op: 'eq', value: 'Jana' } }), OPTS)
    expect(issues[0]?.code.startsWith('condition:')).toBe(true)
    expect(issueMessageKey(issues[0]!.code)).toMatch(/^api\.conditions\./)
    expect(issueMessageKey('neplatne_body')).toBe('api.scoring.neplatne_body')
    expect(validateRule(rule({ condition: { field: 'attr.jmeno', op: 'eq', value: 'Jana' } }), { ...OPTS, conditionFields: null })).toEqual([])
  })

  it('filtr podle události pro editor', () => {
    expect(filterKeys('crm_activity')).toEqual(['direction'])
    expect(defaultFilter('crm_lead_status')).toEqual({ lead_statuses: ['qualified'] })
    expect(validateRule(rule({ event: 'crm_activity', filter: defaultFilter('crm_activity') }), OPTS)).toEqual([])
  })
})

describe('rozpad bodů (ADR-311)', () => {
  const at = new Date('2027-01-01T00:00:00Z')
  it('poločas sníží hodnotu na polovinu', () => {
    expect(decayFactor(90 * 86_400_000, 90)).toBeCloseTo(0.5, 12)
    expect(decayedValue(40, at, new Date('2027-04-01T00:00:00Z'), 90)).toBeCloseTo(20, 10)
    expect(decayFactor(-1, 90)).toBe(1)
  })
  it('přičtení bodů stárne od okamžiku přičtení a skóre není záporné', () => {
    const v = addPoints(40, at, new Date('2027-04-01T00:00:00Z'), 90, 10)
    expect(scoreOf(v)).toBe(30)
    expect(addPoints(5, at, at, 90, -20)).toBe(0)
    expect(scoreOf(2.5)).toBe(3)
    expect(scoreOf(-1)).toBe(0)
  })
})
