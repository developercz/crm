import { describe, expect, it } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { emptyRule, type RuleDefinition } from '@crm/scoring'
import { App } from '../src/app/App'
import { parseInteger, validateRuleDraft, withEvent } from '../src/features/scoring/scoringModel'
import { addStep, parsePoints, stepSummary } from '../src/features/sequences/sequenceModel'
import { emptyDefinition } from '@crm/sequences'
import messages from '../../../i18n/marketing/cs-CZ.json'
import { axeViolations } from './axe'
import { fakeApi } from './fakeApi'
import { RULE_ID, SCORED_SUBSCRIBER } from './fakeScoring'

const catalog = messages as Record<string, string>
const t = (key: string, params: Record<string, string | number> = {}) => Object.entries(params).reduce((m, [k, v]) => m.replace(`{${k}}`, String(v)), catalog[key] ?? key)

const open = async (path: string, heading: RegExp | string, opts: { role?: 'admin' | 'analyst' } = {}) => {
  const fake = fakeApi(opts)
  const view = render(<App api={fake.api} logout={() => undefined} initialPath={path} />)
  await screen.findByRole('heading', { level: 1, name: heading })
  return { ...fake, view }
}

const FIELDS = [{ key: 'score', type: 'number' as const, group: 'engagement', label: null, personal: false }]
const LIMITS = { maxNodes: 50, maxDepth: 6, maxList: 100, maxText: 500 }

// Model editoru pravidel bodů (ADR-319): kontrola stejnou funkcí a se stejnými cestami chyb jako API.
describe('model editoru pravidel bodů', () => {
  it('změna události nastaví její filtr a chyby mají cesty API', () => {
    const def: RuleDefinition = withEvent(emptyRule(), 'crm_lead_status')
    expect(def.filter).toEqual({ lead_statuses: ['qualified'] })
    expect(validateRuleDraft({ ...def, filter: { lead_statuses: [] } }, { openMaxPoints: 0, fields: FIELDS, limits: LIMITS, name: 'X' }, t)).toEqual([{ field: 'definition.filter.lead_statuses', message: t('api.scoring.vyberte_stav_leadu') }])
    expect(validateRuleDraft({ ...withEvent(def, 'email_open'), points: 2 }, { openMaxPoints: 0, fields: FIELDS, limits: LIMITS, name: '' }, t).map((e) => e.field)).toEqual(['name', 'definition.points'])
    expect(parseInteger('x')).toBeNaN()
    expect(parseInteger('-5')).toBe(-5)
    expect(parsePoints(' 15 ')).toBe(15)
  })

  it('krok řady zápisu skóre má výchozí body a popisek (ADR-315)', () => {
    const r = addStep(emptyDefinition('newsletter'), { parentId: null, branch: null }, 'score')
    expect(r.def.steps[0]).toEqual({ id: 'score_1', kind: 'score', points: 10 })
    expect(stepSummary(r.def.steps[0]!, t, { template: () => null, form: () => null })).toBe(t('web.sequences.score_summary', { points: 10 }))
  })
})

describe('skórování ve webu', () => {
  it('přehled jen s počty, stav polí v CRM, pravidla a analytik jen čte', async () => {
    const { view } = await open('/scoring', t('web.scoring.title'), { role: 'analyst' })
    expect(await screen.findByRole('link', { name: 'Klik v newsletteru' })).toBeTruthy()
    expect(screen.getByText(t('web.scoring.points_capped', { points: 5, cap: 20, days: 30 }))).toBeTruthy()
    expect(screen.queryByRole('button', { name: t('web.scoring.new_rule') })).toBeNull()
    expect(screen.queryByRole('button', { name: t('web.scoring.recalculate') })).toBeNull()
    const fields = screen.getByRole('region', { name: t('web.scoring.crm_fields') })
    expect(within(fields).getByText(t('web.crm_field_status.missing'))).toBeTruthy()
    expect(await axeViolations(view.container)).toEqual([])
  })

  it('nové pravidlo: kontrola před uložením se stejnými cestami chyb jako API a uložení', async () => {
    const user = userEvent.setup()
    const { calls } = await open('/scoring/rules/new', t('web.scoring.new_rule'))
    await user.type(screen.getByRole('textbox', { name: t('web.scoring.rule_name') }), 'Otevření')
    await user.selectOptions(screen.getByRole('combobox', { name: t('web.scoring.event') }), t('web.scoring_event.email_open'))
    const points = screen.getByRole('textbox', { name: t('web.scoring.points') })
    await user.clear(points)
    await user.type(points, '3')
    await user.click(screen.getByRole('button', { name: t('web.common.save') }))
    expect(await screen.findByText(t('api.scoring.otevreni_nad_strop', { max: 0 }))).toBeTruthy()
    expect(calls.some((c) => c.method === 'POST' && c.path === '/v1/scoring/rules')).toBe(false)
    await user.selectOptions(screen.getByRole('combobox', { name: t('web.scoring.event') }), t('web.scoring_event.email_click'))
    await user.click(screen.getByRole('button', { name: t('web.common.save') }))
    expect(await screen.findByText(t('web.scoring.rule_saved'))).toBeTruthy()
    const post = calls.find((c) => c.method === 'POST' && c.path === '/v1/scoring/rules')
    expect(post?.body).toMatchObject({ name: 'Otevření', definition: { event: 'email_click', filter: {}, points: 3, cap: null, condition: null } })
  })

  it('pravidlo jde archivovat a prahy mění správce s důvodem', async () => {
    const user = userEvent.setup()
    const { calls } = await open(`/scoring/rules/${RULE_ID}`, 'Klik v newsletteru')
    await user.click(screen.getByRole('button', { name: t('web.scoring.rule_archive') }))
    expect(await screen.findByText(t('web.scoring.rule_archived'))).toBeTruthy()
    expect(calls.find((c) => c.method === 'PATCH' && c.path === `/v1/scoring/rules/${RULE_ID}`)?.body).toEqual({ status: 'archived' })
  })

  it('správce změní práh předání s důvodem', async () => {
    const user = userEvent.setup()
    const { calls } = await open('/scoring', t('web.scoring.title'))
    const threshold = await screen.findByRole('textbox', { name: t('web.policy.mql_threshold') })
    await user.clear(threshold)
    await user.type(threshold, '60')
    await user.type(screen.getByRole('textbox', { name: t('web.settings.reason') }), 'Méně předání')
    await user.click(screen.getByRole('button', { name: t('web.common.save') }))
    await waitFor(() => expect(calls.find((c) => c.method === 'PATCH' && c.path === '/v1/settings/policies')?.body).toEqual({ values: { mql_threshold: 60 }, reason: 'Méně předání' }))
  })

  it('přepočet se spouští potvrzením v dialogu', async () => {
    const user = userEvent.setup()
    const { calls } = await open('/scoring', t('web.scoring.title'))
    await user.click(await screen.findByRole('button', { name: t('web.scoring.recalculate') }))
    const dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: t('web.scoring.recalculate_confirm') }))
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/v1/scoring/recalculations')).toBe(true))
  })

  it('detail odběratele ukáže skóre, stav předání a historii bodů', async () => {
    const { view } = await open(`/subscribers/${SCORED_SUBSCRIBER}`, 'jana.novakova@example.com')
    expect(await screen.findByRole('heading', { name: t('web.subscriber_score.title') })).toBeTruthy()
    expect(screen.getByText(t('web.subscriber_score.score_value', { score: 54, threshold: 50 }))).toBeTruthy()
    expect(screen.getByText(t('web.score_source.crm_lead_status'))).toBeTruthy()
    expect(screen.getByText(t('web.handover_state.done'))).toBeTruthy()
    expect(await axeViolations(view.container)).toEqual([])
  })
})
