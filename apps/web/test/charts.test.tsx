import { describe, expect, it } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import type { ReportDefinition, ReportResult } from '../src/api/types'
import { Chart } from '../src/components/chart/Chart'
import { barLayout, labelStep, lineLayout, niceScale, pieLayout } from '../src/components/chart/geometry'
import { chartData, nextPeriod } from '../src/features/reports/chartData'
import { createI18n, I18nProvider } from '../src/i18n/I18n'
import { displayErrors, displayOptions, emptyDraft } from '../src/features/reports/model'
import { fakeApi } from './fakeApi'
import { MESSAGES } from './problem'
import { axeViolations } from './axe'

// Grafy reportů a společná komponenta grafu (ADR-157, ADR-189): geometrie, převod výsledku, přístupnost a klávesnice.
const i18n = createI18n('cs-CZ', 'Europe/Prague', MESSAGES)
const PERMS = ['crm:accounts:read', 'crm:contacts:read', 'crm:deals:read', 'crm:leads:read', 'crm:activities:read', 'crm:tasks:read', 'crm:users:read', 'crm:reports:read', 'crm:reports:write']
const renderApp = (fake: ReturnType<typeof fakeApi>, path: string) => render(<App api={fake.api} logout={() => {}} initialPath={path} />)
const col = (key: string, role: 'group' | 'aggregate', type: string, extra: Record<string, unknown> = {}) => ({ key, role, type, field: null, function: role === 'aggregate' ? 'count' : null, period: null, ref: null, personal: false, ...extra }) as ReportResult['columns'][number]
const result = (columns: ReportResult['columns'], rows: unknown[][], total: unknown[] | null = null): ReportResult => ({ entity: 'deal', kind: 'summary', columns, rows: rows.map((cells) => ({ cells })) as ReportResult['rows'], subtotals: [], total: total ? ({ cells: total } as ReportResult['total']) : null, row_count: rows.length, truncated: false, row_limit: 5000, currency: null, time_zone: 'Europe/Prague', today: '2026-12-26', source: 'primary', generated_at: '2026-12-26T09:00:00Z', comparison: null })

describe('geometrie grafů', () => {
  it('osa má hezké kroky a sloupce začínají nulou, skládané sloupce na sobě', () => {
    expect(niceScale(0, 87)).toEqual({ min: 0, max: 100, ticks: [0, 25, 50, 75, 100] })
    expect(niceScale(0, 0).max).toBeGreaterThan(0)
    expect(niceScale(-40, 60).min).toBeLessThan(0)
    const box = { width: 200, height: 120, pad: { top: 10, right: 10, bottom: 10, left: 10 } }
    const side = barLayout(2, [{ key: 'a', values: [10, 20] }, { key: 'b', values: [5, null] }], false, box)
    expect(side.rects).toHaveLength(3)
    expect(side.rects[0]!.y + side.rects[0]!.height).toBeCloseTo(side.zero, 0)
    const stack = barLayout(1, [{ key: 'a', values: [10] }, { key: 'b', values: [10] }], true, box)
    expect(stack.rects[1]!.y + stack.rects[1]!.height).toBeCloseTo(stack.rects[0]!.y, 0)
  })

  it('čára se přeruší u chybějící hodnoty a koláč dá výseče podle podílu', () => {
    const line = lineLayout([0, 0.5, 1], [{ key: 'a', values: [1, null, 3] }], { width: 100, height: 60, pad: { top: 0, right: 0, bottom: 0, left: 0 } })!
    expect(line.paths[0]!.match(/M/g)).toHaveLength(2)
    const slices = pieLayout([1, 3], 50, 50, 40)
    expect(slices.map((s) => s.share)).toEqual([0.25, 0.75])
    expect(pieLayout([0, 0], 50, 50, 40)).toEqual([])
    expect(pieLayout([5], 50, 50, 40, 20)[0]!.path).toContain('A40 40 0 1 1')
    expect(labelStep(30, 300)).toBeGreaterThan(1)
  })

  it('následující období podle kalendáře bez posunu pásma', () => {
    expect(nextPeriod('2026-01-01', 'month')).toBe('2026-02-01')
    expect(nextPeriod('2026-12-01', 'month')).toBe('2027-01-01')
    expect(nextPeriod('2026-10-01', 'quarter')).toBe('2027-01-01')
    expect(nextPeriod('2028-01-01', 'year')).toBe('2029-01-01')
    expect(nextPeriod('2026-12-28', 'week')).toBe('2027-01-04')
  })
})

describe('převod výsledku na graf (ADR-189)', () => {
  const group = col('group_1', 'group', 'enum', { field: 'status' })
  const count = col('agg_1', 'aggregate', 'count')

  it('sloupce podle první úrovně, skládané řady podle druhé, časová řada s doplněnými obdobími', () => {
    const bar = chartData(i18n, result([group, count], [['open', 3], ['won', 1]]), { type: 'bar' })
    expect(bar).toMatchObject({ kind: 'bar', categories: ['Otevřený', 'Vyhraný'], series: [{ values: [3, 1] }] })
    const two = chartData(i18n, result([col('group_1', 'group', 'period', { period: 'month', field: 'created_at' }), group, count], [['2026-01-01', 'open', 2], ['2026-01-01', 'won', 1], ['2026-03-01', 'open', 4]]), { type: 'line' })
    expect(two).toMatchObject({ kind: 'line', series: [{ values: [2, 0, 4] }, { values: [1, 0, 0] }] })
    if (two.kind === 'line') expect(two.categories).toHaveLength(3)
  })

  it('koláč nad osm skupin nebo se zápornou hodnotou odmítne srozumitelně, metric vezme celkový součet a srovnání', () => {
    const many = result([group, count], Array.from({ length: 9 }, (_, i) => [`s${i}`, i + 1]))
    expect(chartData(i18n, many, { type: 'pie' })).toEqual({ kind: 'refused', reason: 'too_many_slices', count: 9, limit: 8 })
    const amount = col('agg_1', 'aggregate', 'number', { function: 'sum' })
    expect(chartData(i18n, result([group, amount], [['a', '-2'], ['b', '3']]), { type: 'donut' })).toMatchObject({ kind: 'refused', reason: 'negative' })
    const metric = { ...result([count], [], [7]), comparison: { status: 'ok' as const, total: { cells: [5] }, current_from: '2026-12-01', current_to: '2026-12-31', previous_from: '2026-11-01', previous_to: '2026-11-30' } }
    expect(chartData(i18n, metric, { type: 'metric', compare: 'previous_period' })).toMatchObject({ kind: 'metric', value: 7, previous: { value: 5 } })
    expect(chartData(i18n, result([group, count], []), { type: 'bar' })).toMatchObject({ kind: 'refused', reason: 'empty' })
  })

  it('editor nabídne jen grafy podle tvaru souhrnu a hlídá stejná pravidla jako API', () => {
    const d = { ...emptyDraft(), entity: 'deal' as const }
    expect(displayOptions(d)).toEqual(['table', 'metric'])
    expect(displayOptions({ ...d, groupings: [{ field: 'created_at', period: 'month' }] })).toEqual(['table', 'bar', 'line', 'pie', 'donut'])
    expect(displayOptions({ ...d, groupings: [{ field: 'status', period: null }, { field: 'owner_id', period: null }] })).toEqual(['table', 'bar'])
    expect(displayErrors({ ...d, display: { type: 'pie' } })).toEqual({ 'definition.display.type': 'api.reports.graf_jedna_uroven' })
    expect(displayErrors({ ...d, groupings: [{ field: 'status', period: null }], display: { type: 'bar', stacked: true } })).toEqual({ 'definition.display.stacked': 'api.reports.graf_skladany' })
  })
})

describe('společná komponenta grafu: přístupnost a klávesnice', () => {
  const draw = (kind: 'bar' | 'line' | 'pie' | 'donut', series: { key: string; label: string; values: (number | null)[] }[] = [{ key: 'a', label: 'Počet', values: [3, 1, 2] }]) =>
    render(
      <I18nProvider value={i18n}>
        <Chart kind={kind} title="Obchody podle stavu" summary="Tři skupiny" categories={['Otevřený', 'Vyhraný', 'Prohraný']} series={series} format={(v) => i18n.number(v)} />
      </I18nProvider>,
    )

  it.each(['bar', 'line', 'pie', 'donut'] as const)('%s je obrázek s názvem a popisem, bez atributu style a bez porušení axe', async (kind) => {
    const { container } = draw(kind)
    const img = screen.getByRole('img', { name: /Obchody podle stavu/ })
    expect(img.querySelector('desc')!.textContent).toBe('Tři skupiny')
    expect(container.querySelectorAll('[style]')).toHaveLength(0)
    expect(await axeViolations(container)).toEqual([])
  })

  it('šipky procházejí hodnoty a text pod grafem je čte, legenda nese názvy řad a vzory', async () => {
    draw('bar', [
      { key: 'a', label: 'Praha', values: [3, 1, 2] },
      { key: 'b', label: 'Brno', values: [1, null, 4] },
    ])
    const group = screen.getByRole('group', { name: /Obchody podle stavu/ })
    group.focus()
    fireEvent.keyDown(group, { key: 'ArrowRight' })
    expect(screen.getByText('Otevřený, Praha: 3')).toBeTruthy()
    fireEvent.keyDown(group, { key: 'ArrowRight' })
    expect(screen.getByText('Otevřený, Brno: 1')).toBeTruthy()
    fireEvent.keyDown(group, { key: 'End' })
    expect(screen.getByText('Prohraný, Brno: 4')).toBeTruthy()
    const legend = screen.getByRole('list', { name: 'Legenda' })
    expect(within(legend).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Praha', 'Brno'])
    expect(document.querySelectorAll('pattern').length).toBeGreaterThan(0)
  })

  it('koláč čte podíl v procentech podle jazyka', () => {
    draw('pie')
    const group = screen.getByRole('group', { name: /Obchody podle stavu/ })
    fireEvent.keyDown(group, { key: 'ArrowRight' })
    expect(screen.getByText(/Otevřený: 3, 50\s%/)).toBeTruthy()
  })
})

describe('graf na stránce reportu', () => {
  const save = (fake: ReturnType<typeof fakeApi>, definition: ReportDefinition, name: string) => {
    const r = { id: `a2000000-0000-4000-8000-0000000008${String(fake.reports.reports.length).padStart(2, '0')}`, name, name_translations: {}, description: null, visibility: 'company' as const, team_id: null, definition, created_by: fake.OTHER, owner_id: fake.OTHER, status: 'active' as const, version: 1, created_at: '2026-12-20T09:00:00Z', updated_at: '2026-12-20T09:00:00Z' }
    fake.reports.reports.push(r)
    return r
  }

  it('uložený report s grafem otevře graf, přepínač ukáže tabulku se stejnými daty', async () => {
    const fake = fakeApi({ permissions: PERMS })
    const r = save(fake, { entity: 'deal', kind: 'summary', groupings: [{ field: 'status' }], aggregates: [{ function: 'count' }], currency_mode: 'legal_entity', display: { type: 'bar' } }, 'Obchody podle stavu')
    const { container } = renderApp(fake, `/reports/${r.id}`)
    expect(await screen.findByRole('img', { name: /Obchody podle stavu: Počet záznamů/ })).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])
    const switcher = screen.getByRole('radiogroup', { name: /Zobrazení výsledku/ })
    await userEvent.click(within(switcher).getByRole('radio', { name: 'Tabulka' }))
    expect(await screen.findByRole('table', { name: 'Obchody podle stavu' })).toBeTruthy()
    expect(screen.queryByRole('img', { name: /Obchody podle stavu/ })).toBeNull()
  })

  it('koláč s mnoha skupinami srozumitelně odmítne a starší definice bez zobrazení je tabulka', async () => {
    const fake = fakeApi({ permissions: PERMS })
    const pie = save(fake, { entity: 'deal', kind: 'summary', groupings: [{ field: 'name' }], aggregates: [{ function: 'count' }], currency_mode: 'legal_entity', display: { type: 'pie' } }, 'Obchody podle názvu')
    const { unmount } = renderApp(fake, `/reports/${pie.id}`)
    const rows = (await fake.api.versioned<ReportResult>('POST', `/v1/reports/${pie.id}/run`, { body: {} })).body.rows.length
    if (rows > 8) expect(await screen.findByText(/Koláč je přehledný jen pro nejvýš 8 skupin/)).toBeTruthy()
    else expect(await screen.findByRole('img', { name: /Obchody podle názvu/ })).toBeTruthy()
    unmount()
    const plain = save(fake, { entity: 'deal', kind: 'summary', groupings: [{ field: 'status' }], aggregates: [{ function: 'count' }], currency_mode: 'legal_entity' }, 'Bez zobrazení')
    renderApp(fake, `/reports/${plain.id}`)
    expect(await screen.findByRole('table', { name: 'Bez zobrazení' })).toBeTruthy()
    expect(screen.queryByRole('radiogroup', { name: /Zobrazení výsledku/ })).toBeNull()
  })

  it('editor uloží zvolený graf do definice a náhled ho ukáže', async () => {
    const fake = fakeApi({ permissions: PERMS })
    renderApp(fake, '/reports/new?entity=deal')
    await screen.findByRole('heading', { level: 1, name: 'Nový report' })
    await userEvent.click(screen.getByRole('button', { name: 'Přidat úroveň seskupení' }))
    await userEvent.click(screen.getByRole('button', { name: /Podoba výsledku/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'Sloupcový graf' }))
    await userEvent.click(screen.getByRole('button', { name: 'Zobrazit náhled' }))
    expect(await screen.findByRole('img', { name: /Náhled reportu/ })).toBeTruthy()
    const preview = fake.calls.filter((c) => c.method === 'POST' && c.path === '/v1/reports/preview').at(-1)!
    expect((preview.body as { definition: ReportDefinition }).definition.display).toEqual({ type: 'bar' })
    await waitFor(() => expect(screen.getByRole('group', { name: /Náhled reportu/ })).toBeTruthy())
  })
})
