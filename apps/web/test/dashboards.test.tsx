import { describe, expect, it } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import type { DashboardCreate, DashboardComponentRunRequest } from '../src/api/types'
import { createLimiter, filterFromParams, filterToParams, fitsAudience, flow } from '../src/features/dashboards/model'
import { fakeApi } from './fakeApi'
import { SAMPLE_DASHBOARD, sampleReports } from './fakeReports'
import { apiProblem } from './problem'
import { axeViolations } from './axe'

// Nástěnky nad uloženými reporty (ADR-190 až ADR-192): seznam, zobrazení komponent s nedostupným reportem jako stavem,
// souběh nejvýš dvou vyhodnocení, filtr v adrese, chyba jen v komponentě a editor s rozložením po řádcích.
const BASE = ['crm:accounts:read', 'crm:contacts:read', 'crm:deals:read', 'crm:leads:read', 'crm:activities:read', 'crm:tasks:read', 'crm:users:read']
const READ = [...BASE, 'crm:reports:read']
const WRITE = [...READ, 'crm:reports:write']
const renderApp = (fake: ReturnType<typeof fakeApi>, path: string) => render(<App api={fake.api} logout={() => {}} initialPath={path} />)
const withSamples = (permissions: string[]) => {
  const fake = fakeApi({ permissions })
  const s = sampleReports(fake.OTHER)
  fake.reports.reports.push(
    { id: 'a2000000-0000-4000-8000-000000000101', name: 'Otevřené obchody aktivních firem podle fáze', name_translations: {}, description: null, visibility: 'company', team_id: null, definition: { entity: 'deal', kind: 'summary', groupings: [{ field: 'stage_id' }], aggregates: [{ function: 'count' }], currency_mode: 'legal_entity' }, created_by: fake.OTHER, owner_id: fake.OTHER, status: 'active', version: 1, created_at: '2026-12-20T09:00:00Z', updated_at: '2026-12-20T09:00:00Z' },
    ...s.reports,
  )
  fake.reports.dashboards.push(...s.dashboards)
  return fake
}
const runs = (fake: ReturnType<typeof fakeApi>) => fake.calls.filter((c) => c.method === 'POST' && /\/components\/.+\/run$/.test(c.path))

describe('pravidla nástěnky ve webu', () => {
  it('rozložení po řádcích bez překryvu, reporty pro publikum a filtr v adrese', () => {
    expect(flow([{ w: 4, h: 1 }, { w: 8, h: 2 }, { w: 6, h: 1 }, { w: 6, h: 1 }]).map((c) => [c.x, c.y])).toEqual([[0, 0], [4, 0], [0, 2], [6, 2]])
    expect(fitsAudience({ visibility: 'team', team_id: 't1', status: 'active' }, 'company', null)).toBe(false)
    expect(fitsAudience({ visibility: 'team', team_id: 't1', status: 'active' }, 'team', 't1')).toBe(true)
    expect(fitsAudience({ visibility: 'private', team_id: null, status: 'active' }, 'private', null)).toBe(true)
    expect(fitsAudience({ visibility: 'company', team_id: null, status: 'archived' }, 'private', null)).toBe(false)
    const f = { period: { unit: 'month' as const, offset: -1 }, owner: 'current_user', record: { kind: 'account' as const, id: '10000000-0000-4000-8000-000000000001' } }
    const params = filterToParams(f, new URLSearchParams('x=1'))
    expect(filterFromParams(params, {})).toEqual(f)
    expect(filterFromParams(new URLSearchParams(), { owner: 'current_user' })).toEqual({ owner: 'current_user' })
    expect(filterFromParams(filterToParams({}, new URLSearchParams()), { owner: 'current_user' })).toEqual({})
  })

  it('omezovač pustí naráz nejvýš zadaný počet úloh', async () => {
    const limit = createLimiter(2)
    let running = 0
    let peak = 0
    const task = () => limit(async () => {
      running++
      peak = Math.max(peak, running)
      await new Promise((r) => setTimeout(r, 5))
      running--
    })
    await Promise.all(Array.from({ length: 7 }, task))
    expect(peak).toBe(2)
  })
})

describe('nástěnky: seznam a zobrazení (ADR-190)', () => {
  it('položka Nástěnky je vidět s crm:reports:read a seznam ukáže firemní nástěnku', async () => {
    const fake = withSamples(READ)
    const { container } = renderApp(fake, '/accounts')
    await userEvent.click(await screen.findByRole('link', { name: 'Nástěnky' }))
    const row = await screen.findByRole('row', { name: /Přehled obchodu/ })
    expect(within(row).getByText('Celá firma')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Nová nástěnka' })).toBeNull()
    expect(await axeViolations(container)).toEqual([])
  })

  it('komponenty se spustí nejvýš dvě naráz, každá v podobě svého reportu, bez porušení přístupnosti', async () => {
    const fake = withSamples(READ)
    let inFlight = 0
    let peak = 0
    const original = fake.api.versioned.bind(fake.api)
    fake.api.versioned = (async (method: 'GET' | 'POST', path: string, opts?: object) => {
      inFlight++
      peak = Math.max(peak, inFlight)
      await new Promise((r) => setTimeout(r, 10))
      try {
        return await original(method, path, opts)
      } finally {
        inFlight--
      }
    }) as typeof fake.api.versioned
    const { container } = renderApp(fake, `/dashboards/${SAMPLE_DASHBOARD}`)
    await screen.findByRole('heading', { level: 1, name: 'Přehled obchodu' })
    expect(await screen.findByRole('img', { name: /Pipeline podle fáze/ })).toBeTruthy()
    expect(await screen.findByRole('img', { name: /Aktivity podle druhu/ })).toBeTruthy()
    expect(await screen.findByRole('figure', { name: /Číslo s trendem: Otevřené obchody za měsíc/ })).toBeTruthy()
    expect(await screen.findByRole('table', { name: 'Otevřené obchody aktivních firem podle fáze' })).toBeTruthy()
    await waitFor(() => expect(runs(fake)).toHaveLength(5))
    expect(peak).toBeLessThanOrEqual(2)
    expect(await axeViolations(container)).toEqual([])
    // Obnovit spustí komponenty znovu, jinak se nic nespouští.
    await userEvent.click(screen.getByRole('button', { name: 'Obnovit' }))
    await waitFor(() => expect(runs(fake)).toHaveLength(10))
  })

  it('archivovaný report a chybějící oprávnění jsou nedostupná komponenta, chyba výpočtu jen v komponentě', async () => {
    const fake = withSamples(READ.filter((p) => p !== 'crm:activities:read'))
    Object.assign(fake.reports.reports.find((r) => r.name === 'Vyhrané obchody podle měsíce')!, { status: 'archived' })
    fake.failNext.set(`POST /v1/dashboards/${SAMPLE_DASHBOARD}/components/a5000000-0000-4000-8000-000000000302/run`, apiProblem(422, 'report-timeout', { key: 'api.reports.cas_dotazu_vyprsel', params: { seconds: 10 } }))
    renderApp(fake, `/dashboards/${SAMPLE_DASHBOARD}`)
    await screen.findByRole('heading', { level: 1, name: 'Přehled obchodu' })
    expect(await screen.findByText('Report tohoto dílu je archivovaný.')).toBeTruthy()
    expect(await screen.findByText('K údajům tohoto reportu nemáte oprávnění.')).toBeTruthy()
    expect(await screen.findByText(/Report trval déle než 10 s/)).toBeTruthy()
    expect(await screen.findByRole('table', { name: 'Otevřené obchody aktivních firem podle fáze' })).toBeTruthy()
    // Archivovaný report se nespouští, šetří kvótu.
    await waitFor(() => expect(runs(fake).map((c) => c.path)).not.toContain(`/v1/dashboards/${SAMPLE_DASHBOARD}/components/a5000000-0000-4000-8000-000000000303/run`))
  })

  it('filtr nástěnky platí až tlačítkem, přenese se do adresy a nepoužitá část se ukáže u komponenty', async () => {
    const fake = withSamples(READ)
    renderApp(fake, `/dashboards/${SAMPLE_DASHBOARD}`)
    await screen.findByRole('img', { name: /Pipeline podle fáze/ })
    await waitFor(() => expect(runs(fake)).toHaveLength(5))
    await userEvent.click(screen.getByText(/Filtr nástěnky/))
    await userEvent.click(screen.getByRole('button', { name: /Vlastník$/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'Já' }))
    expect(runs(fake)).toHaveLength(5)
    await userEvent.click(screen.getByRole('button', { name: 'Použít filtr' }))
    await waitFor(() => expect(runs(fake)).toHaveLength(10))
    expect(runs(fake).slice(5).every((c) => (c.body as DashboardComponentRunRequest).filter?.owner === 'current_user')).toBe(true)
    await userEvent.click(screen.getByRole('button', { name: /Období$/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'Tento rok' }))
    await userEvent.click(screen.getByRole('button', { name: 'Použít filtr' }))
    expect(await screen.findAllByText(/Na tento díl se nepoužil filtr: období/)).toHaveLength(1)
  })
})

describe('editor nástěnky (ADR-190)', () => {
  it('nová nástěnka z vlastních reportů s rozložením po řádcích a výchozím filtrem', async () => {
    const fake = withSamples(WRITE)
    const { container } = renderApp(fake, '/dashboards/new')
    await screen.findByRole('heading', { level: 1, name: 'Nová nástěnka' })
    await userEvent.type(screen.getByRole('textbox', { name: /Název nástěnky/ }), 'Můj přehled')
    for (const name of ['Pipeline podle fáze', 'Otevřené obchody za měsíc']) {
      await userEvent.click(screen.getByRole('button', { name: /Report$/ }))
      await userEvent.click(await screen.findByRole('option', { name }))
      await userEvent.click(screen.getByRole('button', { name: 'Přidat díl' }))
    }
    await userEvent.click(screen.getByRole('button', { name: 'Posunout díl Otevřené obchody za měsíc výš' }))
    expect(await axeViolations(container)).toEqual([])
    await userEvent.click(screen.getByRole('button', { name: 'Uložit nástěnku' }))
    await screen.findByRole('heading', { level: 1, name: 'Můj přehled' })
    const body = fake.calls.find((c) => c.method === 'POST' && c.path === '/v1/dashboards')!.body as DashboardCreate
    expect(body.visibility).toBe('private')
    expect(body.components.map((c) => [c.x, c.y, c.w, c.h])).toEqual([[0, 0, 4, 1], [4, 0, 6, 2]])
  })

  it('odmítnutí 422 ukáže důvod a firemní nástěnka nabídne jen firemní reporty', async () => {
    const fake = withSamples([...WRITE, 'crm:settings:admin'])
    fake.reports.reports.push({ id: 'a2000000-0000-4000-8000-000000000199', name: 'Soukromý report', name_translations: {}, description: null, visibility: 'private', team_id: null, definition: { entity: 'deal', kind: 'summary', aggregates: [{ function: 'count' }], currency_mode: 'legal_entity' }, created_by: '00000000-0000-4000-8000-000000000001', owner_id: '00000000-0000-4000-8000-000000000001', status: 'active', version: 1, created_at: '2026-12-20T09:00:00Z', updated_at: '2026-12-20T09:00:00Z' })
    fake.failNext.set('POST /v1/dashboards', apiProblem(422, 'validation', undefined, [{ field: 'components', key: 'api.reports.prilis_mnoho_komponent', params: { max: 1 } }]))
    renderApp(fake, '/dashboards/new')
    await screen.findByRole('heading', { level: 1, name: 'Nová nástěnka' })
    await userEvent.click(screen.getByRole('radio', { name: 'Celá firma' }))
    await userEvent.click(screen.getByRole('button', { name: /Report$/ }))
    expect(screen.queryByRole('option', { name: 'Soukromý report' })).toBeNull()
    await userEvent.click(await screen.findByRole('option', { name: 'Pipeline podle fáze' }))
    await userEvent.click(screen.getByRole('button', { name: 'Přidat díl' }))
    await userEvent.type(screen.getByRole('textbox', { name: /Název nástěnky/ }), 'Firma')
    await userEvent.click(screen.getByRole('button', { name: 'Uložit nástěnku' }))
    expect((await screen.findAllByText('Dashboard může mít nejvýš 1 komponent.')).length).toBeGreaterThan(0)
  })
})

describe('výběr záznamu ve filtru přes hledání (ADR-192)', () => {
  it('editor reportu najde firmu hledáním, definice uloží jen id a uložený filtr ukáže popisek', async () => {
    const fake = withSamples(WRITE)
    renderApp(fake, '/reports/new?entity=deal')
    await screen.findByRole('heading', { level: 1, name: 'Nový report' })
    await userEvent.click(screen.getByRole('button', { name: 'Přidat filtr' }))
    await userEvent.click(screen.getByRole('button', { name: /Pole$/ }))
    await userEvent.click(await screen.findByRole('option', { name: /^Firma$/ }))
    const box = screen.getByRole('combobox', { name: /Hodnota/ })
    await userEvent.type(box, 'Firma 03')
    await userEvent.click(await screen.findByRole('option', { name: /Firma 03/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Zobrazit náhled' }))
    await screen.findByRole('table', { name: /Náhled reportu/ })
    const preview = fake.calls.filter((c) => c.method === 'POST' && c.path === '/v1/reports/preview').at(-1)!
    expect((preview.body as { definition: { filters: unknown[] } }).definition.filters).toEqual([{ field: 'account_id', operator: 'eq', value: '10000000-0000-4000-8000-000000000003' }])
  })

  it('záznam mimo rozsah dat nebo po výmazu se v uloženém filtru ukáže jako nedostupný', async () => {
    const fake = fakeApi({ permissions: WRITE, foreignAccount: true })
    const report = { id: 'a2000000-0000-4000-8000-000000000150', name: 'Obchody cizí firmy', name_translations: {}, description: null, visibility: 'private' as const, team_id: null, definition: { entity: 'deal' as const, kind: 'summary' as const, filters: [{ field: 'account_id', operator: 'eq' as const, value: '10000000-0000-4000-8000-000000000006' }], aggregates: [{ function: 'count' as const }], currency_mode: 'legal_entity' as const }, created_by: '00000000-0000-4000-8000-000000000001', owner_id: '00000000-0000-4000-8000-000000000001', status: 'active' as const, version: 1, created_at: '2026-12-20T09:00:00Z', updated_at: '2026-12-20T09:00:00Z' }
    fake.reports.reports.push(report)
    renderApp(fake, `/reports/${report.id}/edit`)
    await screen.findByRole('heading', { level: 1, name: /Úprava reportu/ })
    await waitFor(() => expect((screen.getByRole('combobox', { name: /Hodnota/ }) as HTMLInputElement).value).toBe('Nedostupný záznam'))
    expect(screen.getByText(/Záznam už nevidíte, nebo byl anonymizován/)).toBeTruthy()
    const labels = fake.calls.find((c) => c.path === '/v1/reports/ref-labels')!
    expect(labels.query).toEqual({ kind: 'account', ids: '10000000-0000-4000-8000-000000000006' })
  })
})
