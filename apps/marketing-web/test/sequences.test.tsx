import { describe, expect, it } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { emptyDefinition, type Definition } from '@crm/sequences'
import { App } from '../src/app/App'
import { addStep, errorsByStep, moveStep, removeStep, validateDraft } from '../src/features/sequences/sequenceModel'
import messages from '../../../i18n/marketing/cs-CZ.json'
import { axeViolations } from './axe'
import { fakeApi } from './fakeApi'
import { RUN_ID, SEQ_ID } from './fakeSequences'

const catalog = messages as Record<string, string>
const t = (key: string, params: Record<string, string | number> = {}) => Object.entries(params).reduce((m, [k, v]) => m.replace(`{${k}}`, String(v)), catalog[key] ?? key)

const open = async (path: string, heading: RegExp | string, opts: { role?: 'admin' | 'analyst' } = {}) => {
  const fake = fakeApi(opts)
  const view = render(<App api={fake.api} logout={() => undefined} initialPath={path} />)
  await screen.findByRole('heading', { level: 1, name: heading })
  return { ...fake, view }
}

// Model editoru řad (ADR-307): úpravy stromu a kontrola stejnou funkcí a se stejnými cestami chyb jako API.
describe('model editoru řad', () => {
  it('přidání, posun a odebrání kroků ve stromu s větvemi', () => {
    let d: Definition = { ...emptyDefinition('newsletter') }
    d = addStep(d, { parentId: null, branch: null }, 'email').def
    d = addStep(d, { parentId: null, branch: null }, 'exit').def
    // Nový krok jde před krok konec.
    const b = addStep(d, { parentId: null, branch: null }, 'branch')
    d = b.def
    expect(d.steps.map((s) => s.id)).toEqual(['email_1', 'branch_1', 'exit_1'])
    d = addStep(d, { parentId: b.id, branch: 'then' }, 'wait').def
    d = addStep(d, { parentId: b.id, branch: 'else' }, 'crm_task').def
    expect(d.steps[1]).toMatchObject({ then: [{ id: 'wait_1' }], else: [{ id: 'crm_task_1' }] })
    expect(moveStep(d, 'email_1', -1)).toBeNull()
    d = moveStep(d, 'email_1', 1)!
    expect(d.steps.map((s) => s.id)).toEqual(['branch_1', 'email_1', 'exit_1'])
    d = removeStep(d, 'wait_1')
    expect(d.steps[0]).toMatchObject({ then: [] })
  })

  it('chyby mají cesty API a patří krokům, i ve větvích', () => {
    let d: Definition = { ...emptyDefinition('newsletter') }
    const b = addStep(d, { parentId: null, branch: null }, 'branch')
    d = addStep(b.def, { parentId: b.id, branch: 'then' }, 'crm_task').def
    d = { ...d, steps: [{ ...d.steps[0]!, condition: { all: [{ field: 'locale', op: 'eq', value: 'cs-CZ' }] } } as Definition['steps'][number]] }
    const errors = validateDraft(d, { fields: [{ key: 'locale', type: 'string', group: 'subscriber', label: null, personal: false }], limits: { maxNodes: 50, maxDepth: 6, maxList: 100, maxText: 500 }, maxSteps: 50 }, t, (x) => x.join(', '))
    expect(errors).toEqual([{ field: 'draft.steps.0.then.0.title', message: t('api.sequences.prazdny_text') }])
    expect([...errorsByStep(d, errors).keys()]).toEqual(['crm_task_1'])
  })
})

describe('řady ve webu', () => {
  it('seznam řad se stavem a počty a analytik jen čte', async () => {
    const { view } = await open('/sequences', t('web.sequences.title'), { role: 'analyst' })
    expect(await screen.findByRole('link', { name: 'Uvítání nových odběratelů' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: t('web.sequences.new') })).toBeNull()
    expect(await axeViolations(view.container)).toEqual([])
  })

  it('editor: kroky s větvemi, vlastnosti, chyba u kroku před uložením a uložení konceptu', async () => {
    const user = userEvent.setup()
    const { view, calls } = await open('/sequences/new', t('web.sequences.new'))
    await user.type(screen.getByRole('textbox', { name: /Název/ }), 'Péče o nové zájemce')
    await user.selectOptions(screen.getByRole('combobox', { name: t('web.sequences.purpose') }), 'newsletter')
    const root = screen.getByRole('combobox', { name: t('web.sequences.add_kind', { where: t('web.sequences.add_root') }) })
    await user.selectOptions(root, 'crm_task')
    await user.click(screen.getAllByRole('button', { name: t('web.sequences.add') }).at(-1)!)
    expect(screen.getByRole('heading', { level: 3, name: t('web.sequences.properties_of', { step: 'crm_task_1', kind: t('web.sequence_step.crm_task') }) })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: t('web.sequences.save_draft') }))
    const summary = await screen.findByText(t('web.sequences.errors_title', { count: 1 }))
    expect(summary).toBeTruthy()
    expect(within(summary.closest('div')!).getByRole('button', { name: t('web.sequences.error_in_step', { step: 'crm_task_1', message: t('api.sequences.prazdny_text') }) })).toBeTruthy()
    expect(calls.some((c) => c.method === 'POST' && c.path === '/v1/sequences')).toBe(false)
    await user.type(screen.getByRole('textbox', { name: t('web.sequences.task_title') }), 'Zavolat zájemci')
    await user.click(screen.getByRole('button', { name: t('web.sequences.save_draft') }))
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/v1/sequences')).toBe(true))
    const posted = calls.find((c) => c.method === 'POST' && c.path === '/v1/sequences')!.body as { draft: Definition }
    expect(posted.draft.steps).toEqual([{ id: 'crm_task_1', kind: 'crm_task', title: 'Zavolat zájemci', due_in: { days: 1, hours: 0, minutes: 0 } }])
    expect(await axeViolations(view.container)).toEqual([])
  })

  it('publikovaná řada: větve v seznamu, pozastavení s kódem důvodu, verze a historie jen s počty', async () => {
    const user = userEvent.setup()
    const { view, calls } = await open(`/sequences/${SEQ_ID}`, 'Uvítání nových odběratelů')
    const steps = screen.getByRole('heading', { level: 2, name: t('web.sequences.steps') }).closest('section')!
    expect(within(steps).getByText(t('web.sequences.branch_then'))).toBeTruthy()
    await user.click(within(steps).getByRole('button', { name: /Úkol v CRM/ }))
    expect((screen.getByRole('textbox', { name: t('web.sequences.task_title') }) as HTMLInputElement).value).toBe('Zavolat novému odběrateli')
    await user.click(screen.getByRole('button', { name: t('web.sequences.pause') }))
    const dialog = await screen.findByRole('dialog')
    await user.selectOptions(within(dialog).getByRole('combobox', { name: t('web.sequences.reason') }), 'legal')
    await user.click(within(dialog).getByRole('button', { name: t('web.sequences.pause') }))
    await screen.findByText(t('web.sequences.paused_notice'))
    expect(calls.find((c) => c.path === `/v1/sequences/${SEQ_ID}/pause`)!.body).toEqual({ reason_code: 'legal' })
    expect(await screen.findByRole('button', { name: t('web.sequences.resume') })).toBeTruthy()
    expect(await screen.findByRole('button', { name: t('web.sequences.load_version', { version: 1 }) })).toBeTruthy()
    const history = screen.getByRole('heading', { level: 2, name: t('web.sequences.history') }).closest('section')!
    await within(history).findByText(t('web.sequence_exit.goal_met'))
    expect(within(history).queryByText(/@/)).toBeNull()
    expect(await axeViolations(view.container)).toEqual([])
  })

  it('detail odběratele ukáže běhy a detail běhu jde ručně zastavit', async () => {
    const user = userEvent.setup()
    const { calls } = await open('/subscribers/9c000000-0000-4000-8000-000000000001', 'jana.novakova@example.com')
    const link = await screen.findByRole('link', { name: t('web.subscriber_runs.run_link', { name: 'Uvítání nových odběratelů', version: 2 }) })
    await user.click(link)
    await screen.findByRole('heading', { level: 1, name: t('web.sequence_run.title', { name: 'Uvítání nových odběratelů' }) })
    await user.click(screen.getByRole('button', { name: t('web.sequence_run.stop') }))
    const dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: t('web.sequence_run.stop') }))
    await screen.findByText(t('web.sequence_run.stopped_notice'))
    expect(calls.find((c) => c.path === `/v1/sequence-runs/${RUN_ID}/stop`)!.body).toEqual({ reason_code: 'business' })
  })

  it('analytik běhy odběratele nevidí', async () => {
    await open('/subscribers/9c000000-0000-4000-8000-000000000001', 'jana.novakova@example.com', { role: 'analyst' })
    expect(screen.queryByRole('heading', { name: t('web.subscriber_runs.title') })).toBeNull()
  })
})
