import { beforeEach, describe, expect, it } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import type { ReportDefinition } from '../src/api/types'
import { dispositionFilename } from '../src/api/client'
import { filterFromParams, filterToParams, rangeError } from '../src/features/dashboards/model'
import { personalColumns } from '../src/features/reports/sharing'
import { fromDefinition, toDefinition } from '../src/features/reports/model'
import { fakeApi } from './fakeApi'
import { SAMPLE_DASHBOARD, sampleReports } from './fakeReports'
import { apiProblem } from './problem'
import { axeViolations } from './axe'

// Export, sdílení odkazem, kopie, předání vlastnictví a pevné období nástěnky (ADR-193 až ADR-195).
const BASE = ['crm:accounts:read', 'crm:contacts:read', 'crm:deals:read', 'crm:leads:read', 'crm:activities:read', 'crm:tasks:read', 'crm:users:read']
const READ = [...BASE, 'crm:reports:read']
const WRITE = [...READ, 'crm:reports:write']
const EXPORT = [...WRITE, 'crm:reports:export']
const renderApp = (fake: ReturnType<typeof fakeApi>, path: string) => render(<App api={fake.api} logout={() => {}} initialPath={path} />)
const SELF = '00000000-0000-4000-8000-000000000001'
const add = (fake: ReturnType<typeof fakeApi>, name: string, definition: ReportDefinition, extra: Partial<{ visibility: 'private' | 'company'; owner: string }> = {}) => {
  const owner = extra.owner ?? fake.OTHER
  const r = { id: `a2000000-0000-4000-8000-0000000007${String(fake.reports.reports.length).padStart(2, '0')}`, name, name_translations: {}, description: null, visibility: extra.visibility ?? ('company' as const), team_id: null, definition, created_by: owner, owner_id: owner, status: 'active' as const, version: 1, created_at: '2026-12-20T09:00:00Z', updated_at: '2026-12-20T09:00:00Z' }
  fake.reports.reports.push(r)
  return r
}
const DEALS: ReportDefinition = { entity: 'deal', kind: 'tabular', columns: ['name', 'amount', 'stage_id'], currency_mode: 'legal_entity' }
const CONTACTS: ReportDefinition = { entity: 'deal', kind: 'tabular', columns: ['name', 'primary_contact_id'], currency_mode: 'legal_entity' }

describe('pravidla exportu a sdílení ve webu', () => {
  it('název souboru z hlavičky, osobní sloupce podle katalogu a pevné období v adrese', () => {
    expect(dispositionFilename(`attachment; filename="Obchody-2026-12-26.xlsx"; filename*=UTF-8''${encodeURIComponent('Obchody čtvrtletí-2026-12-26.xlsx')}`)).toBe('Obchody čtvrtletí-2026-12-26.xlsx')
    expect(dispositionFilename('attachment; filename="a.csv"')).toBe('a.csv')
    expect(dispositionFilename(null)).toBeNull()
    const catalog = { entities: [{ entity: 'deal', fields: [{ key: 'name', type: 'string', personal: false }, { key: 'primary_contact_id', type: 'ref', ref: 'contact', personal: false }] }] } as never
    expect(personalColumns(catalog, { definition: CONTACTS })).toEqual(['primary_contact_id'])
    expect(personalColumns(catalog, { definition: { ...DEALS, columns: ['name'] } })).toEqual([])
    const f = { period: { from: '2026-10-01', to: '2026-12-31' } }
    const params = filterToParams(f, new URLSearchParams())
    expect(params.get('period')).toBe('2026-10-01..2026-12-31')
    expect(filterFromParams(params, {})).toEqual(f)
    expect(filterFromParams(new URLSearchParams('period=2026-12-31..2026-01-01'), {})).toEqual({})
    expect(rangeError('2026-02-01', '2026-01-01')).toBe('order')
    expect(rangeError('2026-02-30', '2026-03-01')).toBe('invalid')
    expect(rangeError('', '2026-03-01')).toBe('missing')
  })
})

describe('export reportu (ADR-193)', () => {
  let created: Blob[]
  beforeEach(() => {
    created = []
    URL.createObjectURL = (b: Blob) => (created.push(b), 'blob:export')
    URL.revokeObjectURL = () => {}
  })

  it('bez crm:reports:export tlačítko není, s ním dialog stáhne zvolený formát a oznámí soubor', async () => {
    const plain = fakeApi({ permissions: WRITE })
    const r0 = add(plain, 'Obchody', DEALS)
    const { unmount } = renderApp(plain, `/reports/${r0.id}`)
    await screen.findByRole('heading', { level: 1, name: 'Obchody' })
    expect(screen.queryByRole('button', { name: 'Exportovat' })).toBeNull()
    unmount()
    const fake = fakeApi({ permissions: EXPORT })
    const r = add(fake, 'Obchody', DEALS)
    const { container } = renderApp(fake, `/reports/${r.id}`)
    await userEvent.click(await screen.findByRole('button', { name: 'Exportovat' }))
    const dialog = await screen.findByRole('dialog', { name: 'Export reportu' })
    expect(within(dialog).getByRole('radio', { name: /XLSX/ })).toHaveProperty('checked', true)
    expect(within(dialog).getByText(/zapisuje do auditu a počítá do denního limitu/)).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])
    await userEvent.click(within(dialog).getByRole('radio', { name: /CSV/ }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Stáhnout soubor' }))
    await waitFor(() => expect(screen.getByRole('status')).toHaveProperty('textContent', expect.stringContaining('je stažený')))
    expect(fake.downloads).toHaveLength(1)
    expect(fake.downloads[0]).toMatchObject({ path: `/v1/reports/${r.id}/export`, type: 'text/csv;charset=utf-8' })
    expect(fake.downloads[0]!.filename).toMatch(/^Obchody-\d{4}-\d{2}-\d{2}\.csv$/)
    expect(fake.calls.find((c) => c.path.endsWith('/export'))!.body).toEqual({ format: 'csv' })
    expect(created).toHaveLength(1)
  })

  it('osobní údaje bez citlivého oprávnění export nedovolí a vysvětlí proč, s ním upozorní na zacházení', async () => {
    const fake = fakeApi({ permissions: EXPORT })
    const r = add(fake, 'Obchody s kontaktem', CONTACTS)
    const { unmount } = renderApp(fake, `/reports/${r.id}`)
    await userEvent.click(await screen.findByRole('button', { name: 'Exportovat' }))
    const dialog = await screen.findByRole('dialog', { name: 'Export reportu' })
    await within(dialog).findByText(/vyžaduje zvláštní oprávnění/)
    expect(within(dialog).getByRole('button', { name: 'Stáhnout soubor' })).toHaveProperty('disabled', true)
    unmount()
    const allowed = fakeApi({ permissions: [...EXPORT, 'crm:reports:export_personal'] })
    const r2 = add(allowed, 'Obchody s kontaktem', CONTACTS)
    renderApp(allowed, `/reports/${r2.id}`)
    await userEvent.click(await screen.findByRole('button', { name: 'Exportovat' }))
    const d2 = await screen.findByRole('dialog', { name: 'Export reportu' })
    await within(d2).findByText(/výmaz v CRM se na stažený soubor nevztahuje/)
    await userEvent.click(within(d2).getByRole('button', { name: 'Stáhnout soubor' }))
    await waitFor(() => expect(allowed.downloads).toHaveLength(1))
  })

  it('strop řádků a denní limit ukážou srozumitelnou chybu v dialogu', async () => {
    const fake = fakeApi({ permissions: EXPORT })
    const r = add(fake, 'Obchody', DEALS)
    fake.failNext.set(`POST /v1/reports/${r.id}/export`, apiProblem(422, 'export-row-limit', { key: 'api.reports.export_prilis_radku', params: { max: 50000 } }))
    renderApp(fake, `/reports/${r.id}`)
    await userEvent.click(await screen.findByRole('button', { name: 'Exportovat' }))
    const dialog = await screen.findByRole('dialog', { name: 'Export reportu' })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Stáhnout soubor' }))
    expect(await within(dialog).findByText(/Zužte filtry nebo období/)).toBeTruthy()
    expect(fake.downloads).toHaveLength(0)
  })
})

describe('sdílení a předání vlastnictví (ADR-194)', () => {
  it('odkaz jde do schránky s upozorněním na viditelnost a rozsah dat příjemce', async () => {
    const user = userEvent.setup()
    const fake = fakeApi({ permissions: READ })
    const r = add(fake, 'Obchody', DEALS)
    renderApp(fake, `/reports/${r.id}`)
    await user.click(await screen.findByRole('button', { name: 'Kopírovat odkaz' }))
    expect(await screen.findByText(/uvidí jen svá data/)).toBeTruthy()
    expect(await navigator.clipboard.readText()).toContain(`/reports/${r.id}`)
    expect(screen.queryByRole('button', { name: 'Vytvořit kopii' })).toBeNull()
  })

  it('kopie firemního reportu je vlastní soukromý report a otevře se', async () => {
    const fake = fakeApi({ permissions: WRITE })
    const r = add(fake, 'Pipeline firmy', DEALS)
    renderApp(fake, `/reports/${r.id}`)
    await userEvent.click(await screen.findByRole('button', { name: 'Vytvořit kopii' }))
    await waitFor(() => expect(fake.reports.reports).toHaveLength(2))
    const copy = fake.reports.reports[1]!
    expect(copy).toMatchObject({ name: 'Pipeline firmy', visibility: 'private', owner_id: SELF, created_by: SELF })
    expect(await screen.findByText('Jen já')).toBeTruthy()
    expect(fake.calls.find((c) => c.path === `/v1/reports/${r.id}/copy`)!.opts).toMatchObject({ idempotencyKey: expect.any(String) })
  })

  it('předání soukromého reportu kolegovi s If-Match a návrat na seznam', async () => {
    const fake = fakeApi({ permissions: WRITE })
    const r = add(fake, 'Můj report', DEALS, { visibility: 'private', owner: SELF })
    const { container } = renderApp(fake, `/reports/${r.id}`)
    await userEvent.click(await screen.findByRole('button', { name: 'Předat vlastnictví' }))
    const dialog = await screen.findByRole('dialog', { name: 'Předat report' })
    expect(within(dialog).getByText(/uvidí jen nový vlastník/)).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])
    await userEvent.click(within(dialog).getByRole('button', { name: /Nový vlastník/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'Petr Svoboda' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Předat' }))
    await screen.findByRole('heading', { level: 1, name: 'Reporty' })
    const call = fake.calls.find((c) => c.path === `/v1/reports/${r.id}/transfer`)!
    expect(call.body).toEqual({ owner_id: fake.OTHER })
    expect(call.opts).toMatchObject({ ifMatch: 1 })
    expect(r.owner_id).toBe(fake.OTHER)
  })

  it('správce najde reporty neaktivních vlastníků v pohledu a ostatní ten pohled nemají', async () => {
    const fake = fakeApi({ permissions: [...WRITE, 'crm:settings:admin'], inactiveUsers: ['00000000-0000-4000-8000-000000000002'] })
    add(fake, 'Report odešlého kolegy', DEALS, { visibility: 'private' })
    renderApp(fake, '/reports?visibility=inactive')
    expect(await screen.findByRole('row', { name: /Report odešlého kolegy/ })).toBeTruthy()
    expect(fake.calls.find((c) => c.path === '/v1/reports' && c.query?.owner_inactive === true)).toBeTruthy()
    const plain = fakeApi({ permissions: WRITE })
    const { container } = render(<App api={plain.api} logout={() => {}} initialPath="/reports" />)
    await userEvent.click(await within(container).findByRole('button', { name: /Pohled/ }))
    expect(screen.queryByRole('option', { name: 'Reporty neaktivních vlastníků' })).toBeNull()
  })
})

describe('pevné období nástěnky (ADR-195)', () => {
  const withSamples = () => {
    const fake = fakeApi({ permissions: READ })
    const s = sampleReports(fake.OTHER)
    fake.reports.reports.push(...s.reports)
    fake.reports.dashboards.push(...s.dashboards)
    return fake
  }

  it('filtr Pevné období od do pošle dny do dílů a uloží je do adresy, opačné pořadí neodešle', async () => {
    const fake = withSamples()
    const { container } = renderApp(fake, `/dashboards/${SAMPLE_DASHBOARD}`)
    await screen.findByRole('heading', { level: 1, name: 'Přehled obchodu' })
    await userEvent.click(screen.getByText('Filtr nástěnky'))
    await userEvent.click(screen.getAllByRole('button', { name: /Období/ })[0]!)
    await userEvent.click(await screen.findByRole('option', { name: 'Pevné období od do' }))
    const from = screen.getByLabelText(/^Od/)
    const to = screen.getByLabelText(/^Do/)
    await userEvent.type(from, '2026-12-31')
    await userEvent.type(to, '2026-11-01')
    const before = fake.calls.length
    await userEvent.click(screen.getByRole('button', { name: 'Použít filtr' }))
    expect(await screen.findByText('Začátek období musí být nejpozději v den konce.')).toBeTruthy()
    expect(fake.calls.slice(before).some((c) => c.path.endsWith('/run'))).toBe(false)
    await userEvent.clear(from)
    await userEvent.type(from, '2026-11-01')
    await userEvent.clear(to)
    await userEvent.type(to, '2026-11-30')
    expect(await axeViolations(container)).toEqual([])
    await userEvent.click(screen.getByRole('button', { name: 'Použít filtr' }))
    await waitFor(() => {
      const last = fake.calls.filter((c) => c.path.endsWith('/run')).at(-1)!
      expect((last.body as { filter: unknown }).filter).toEqual({ period: { from: '2026-11-01', to: '2026-11-30' } })
    })
  })
})

describe('pevné období v editoru reportu (ADR-195)', () => {
  it('definice s pevným obdobím projde editorem beze změny', () => {
    const def: ReportDefinition = { entity: 'deal', kind: 'summary', aggregates: [{ function: 'count' }], filters: [{ field: 'created_at', operator: 'in_period', value: { from: '2026-01-01', to: '2026-03-31' } }], currency_mode: 'legal_entity' }
    const draft = fromDefinition(def, undefined, (v) => v)
    expect(draft.period).toMatchObject({ field: 'created_at', range: { from: '2026-01-01', to: '2026-03-31' } })
    expect(toDefinition(draft, undefined, (v) => v).filters).toEqual(def.filters)
  })

  it('editor nabídne Pevné období od do a náhled pošle dny', async () => {
    const fake = fakeApi({ permissions: WRITE })
    renderApp(fake, '/reports/new?entity=deal')
    await screen.findByRole('heading', { level: 1, name: 'Nový report' })
    await userEvent.click(screen.getByRole('button', { name: /Podle pole$/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'Vytvořeno' }))
    await userEvent.click(screen.getAllByRole('button', { name: /Období$/ }).at(-1)!)
    await userEvent.click(await screen.findByRole('option', { name: 'Pevné období od do' }))
    await userEvent.type(screen.getByLabelText('Od'), '2026-12-01')
    await userEvent.type(screen.getByLabelText('Do'), '2026-11-30')
    await userEvent.click(screen.getByRole('button', { name: 'Zobrazit náhled' }))
    expect(await screen.findByText('Začátek období musí být nejpozději v den konce.')).toBeTruthy()
    expect(fake.calls.some((c) => c.path === '/v1/reports/preview')).toBe(false)
    await userEvent.clear(screen.getByLabelText('Od'))
    await userEvent.type(screen.getByLabelText('Od'), '2026-11-01')
    await userEvent.click(screen.getByRole('button', { name: 'Zobrazit náhled' }))
    await waitFor(() => {
      const preview = fake.calls.filter((c) => c.path === '/v1/reports/preview').at(-1)!
      expect((preview.body as { definition: ReportDefinition }).definition.filters).toEqual([{ field: 'created_at', operator: 'in_period', value: { from: '2026-11-01', to: '2026-11-30' } }])
    })
  })
})
