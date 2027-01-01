import { describe, expect, it } from 'vitest'
import { branchTarget, countSteps, emptyDefinition, firstStepId, issueMessageKey, locate, nextAfter, validateDefinition, walk, type BranchStep, type Definition } from '../src/index.js'

const T = '9a200000-0000-4000-8000-000000000001'
const FIELDS = [
  { key: 'attr.segment', type: 'string' as const },
  { key: 'attr.jmeno', type: 'string' as const, personal: true },
  { key: 'consent.newsletter', type: 'enum' as const, values: ['none', 'granted'] },
]
const OPTS = { maxSteps: 50, conditionFields: FIELDS, crmAvailable: true }

function sample(): Definition {
  return {
    purpose_key: 'newsletter',
    trigger: { type: 'manual' },
    goal: { field: 'attr.segment', op: 'eq', value: 'VIP' },
    exit: { on_reply: true, on_lead_statuses: ['converted'] },
    reentry: 'never',
    steps: [
      { id: 'uvod', kind: 'email', template_id: T, template_version: 1, reply_to: 'owner' },
      { id: 'pauza', kind: 'wait', duration: { days: 2, hours: 0, minutes: 0 } },
      {
        id: 'rozcesti',
        kind: 'branch',
        condition: { field: 'attr.segment', op: 'eq', value: 'Velkoobchod' },
        then: [
          { id: 'ukol', kind: 'crm_task', title: 'Zavolat', due_in: { days: 1, hours: 0, minutes: 0 } },
          { id: 'konec', kind: 'exit' },
        ],
        else: [{ id: 'druhy', kind: 'email', template_id: T, template_version: 2, reply_to: 'none' }],
      },
      { id: 'poznamka', kind: 'crm_activity', subject: 'Řada dokončena' },
    ],
  }
}

describe('průchod stromem kroků (ADR-300)', () => {
  it('prochází do hloubky s cestami jako v API', () => {
    const d = sample()
    expect(walk(d).map((l) => [l.step.id, l.path, l.depth])).toEqual([
      ['uvod', 'steps.0', 0],
      ['pauza', 'steps.1', 0],
      ['rozcesti', 'steps.2', 0],
      ['ukol', 'steps.2.then.0', 1],
      ['konec', 'steps.2.then.1', 1],
      ['druhy', 'steps.2.else.0', 1],
      ['poznamka', 'steps.3', 0],
    ])
    expect(countSteps(d)).toBe(7)
    expect(locate(d, 'druhy')?.parent?.branch).toBe('else')
  })

  it('po konci seznamu větve pokračuje krokem za větví a na konci kořene končí', () => {
    const d = sample()
    expect(firstStepId(d)).toBe('uvod')
    expect(nextAfter(d, 'uvod')).toBe('pauza')
    expect(nextAfter(d, 'ukol')).toBe('konec')
    expect(nextAfter(d, 'druhy')).toBe('poznamka')
    expect(nextAfter(d, 'poznamka')).toBeNull()
    const branch = d.steps[2] as BranchStep
    expect(branchTarget(d, branch, 'then')).toBe('ukol')
    expect(branchTarget(d, { ...branch, else: [] }, 'else')).toBe('poznamka')
  })
})

describe('statická kontrola definice (ADR-300)', () => {
  it('platná definice nemá chyby', () => {
    expect(validateDefinition(sample(), { ...OPTS, requireVersions: true })).toEqual([])
  })

  it('hlásí chyby s cestou pole a kódem textu', () => {
    const d = sample() as unknown as Record<string, any>
    d.purpose_key = 'X'
    d.steps[0].template_id = 'neni-uuid'
    d.steps[1].duration = { days: 0, hours: 0, minutes: 0 }
    d.steps[2].then[0].title = ' '
    d.steps[2].else[0].id = 'uvod'
    d.steps[2].then.push({ id: 'navic', kind: 'wait', duration: { days: 1, hours: 0, minutes: 0 } })
    const issues = validateDefinition(d, OPTS)
    expect(issues).toEqual(
      expect.arrayContaining([
        { path: 'draft.purpose_key', code: 'neplatny_ucel' },
        { path: 'draft.steps.0.template_id', code: 'chybi_sablona' },
        { path: 'draft.steps.1.duration', code: 'neplatna_doba' },
        { path: 'draft.steps.2.then.0.title', code: 'prazdny_text' },
        { path: 'draft.steps.2.then.2', code: 'krok_za_koncem' },
        { path: 'draft.steps.2.else.0.id', code: 'id_kroku_dvakrat' },
      ]),
    )
    expect(issueMessageKey('chybi_sablona')).toBe('api.sequences.chybi_sablona')
  })

  it('podmínky ověří jazyk podmínek a osobní údaj jen jako prázdný nebo vyplněný', () => {
    const d = sample()
    d.goal = { field: 'attr.jmeno', op: 'eq', value: 'Jana' }
    ;(d.steps[2] as BranchStep).condition = { field: 'neznamy', op: 'eq', value: 1 }
    const issues = validateDefinition(d, OPTS)
    expect(issues.map((i) => [i.path, i.code])).toEqual([
      ['draft.goal.op', 'condition:personal_value_filter'],
      ['draft.steps.2.condition.field', 'condition:unknown_field'],
    ])
    expect(issueMessageKey('condition:unknown_field')).toBe('api.conditions.unknown_field')
  })

  it('publikovaná verze musí mít připnuté verze šablon a kroky CRM potřebují konektor', () => {
    const d = sample()
    ;(d.steps[0] as { template_version: number | null }).template_version = null
    d.trigger = { type: 'crm_lead_status', statuses: ['qualified'] }
    const issues = validateDefinition(d, { ...OPTS, requireVersions: true, crmAvailable: false })
    expect(issues.map((i) => [i.path, i.code])).toEqual([
      ['draft.trigger.type', 'crm_neni_pripojeno'],
      ['draft.steps.0.template_version', 'chybi_verze_sablony'],
      ['draft.steps.2.then.0', 'crm_neni_pripojeno'],
      ['draft.steps.3', 'crm_neni_pripojeno'],
    ])
    // Web konektor nezná, kontrolu vynechá.
    expect(validateDefinition(d, { ...OPTS, crmAvailable: null })).toEqual([])
  })

  it('čekání na odpověď nejde, když odpověď řadu ukončí, a strop kroků a hloubky platí', () => {
    const d = sample()
    d.steps.splice(1, 0, { id: 'odpoved', kind: 'wait_event', event: 'crm_reply', timeout: { days: 3, hours: 0, minutes: 0 }, on_timeout: 'continue' })
    expect(validateDefinition(d, OPTS).map((i) => [i.path, i.code])).toEqual([['draft.steps.1.event', 'odpoved_ukoncuje_radu']])
    expect(validateDefinition(d, { ...OPTS, maxSteps: 5 }).map((i) => i.code)).toContain('prilis_mnoho_kroku')
    let list = [{ id: 'z', kind: 'exit' }] as Definition['steps']
    for (let i = 0; i < 5; i++) list = [{ id: `v${i}`, kind: 'branch', condition: { field: 'attr.segment', op: 'is_empty' }, then: list, else: [] }]
    expect(validateDefinition({ ...sample(), steps: list }, OPTS).map((i) => i.code)).toContain('prilis_hluboke_vetveni')
  })

  it('prázdná definice editoru hlásí chybějící účel a kroky', () => {
    expect(validateDefinition(emptyDefinition(), OPTS).map((i) => [i.path, i.code])).toEqual([
      ['draft.purpose_key', 'neplatny_ucel'],
      ['draft.steps', 'zadne_kroky'],
    ])
    expect(validateDefinition(null, OPTS)).toEqual([{ path: 'draft', code: 'neplatna_struktura' }])
  })
})

describe('krok zápisu skóre (ADR-315)', () => {
  it('body jsou nenulové celé číslo v mezích', () => {
    const def = (points: number) => ({ ...emptyDefinition('newsletter'), steps: [{ id: 'body', kind: 'score' as const, points }] })
    expect(validateDefinition(def(10), OPTS)).toEqual([])
    expect(validateDefinition(def(-100), OPTS)).toEqual([])
    expect(validateDefinition(def(0), OPTS)).toEqual([{ path: 'draft.steps.0.points', code: 'neplatne_body', params: { max: 100 } }])
    expect(validateDefinition(def(101), OPTS)).toEqual([{ path: 'draft.steps.0.points', code: 'neplatne_body', params: { max: 100 } }])
    expect(validateDefinition(def(1.5), OPTS)).toEqual([{ path: 'draft.steps.0.points', code: 'neplatne_body', params: { max: 100 } }])
  })
})
