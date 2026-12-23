import { describe, expect, it } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import { fakeApi } from './fakeApi'
import { axeViolations } from './axe'

const RESOLVER = ['crm:processes:read', 'crm:processes:write', 'crm:deals:read', 'crm:users:read']
const renderApp = (fake: ReturnType<typeof fakeApi>, path: string) => render(<App api={fake.api} logout={() => {}} initialPath={path} />)
const proc = (n: number) => `/processes/70000000-0000-4000-8000-00000000001${n}`
const posts = (fake: ReturnType<typeof fakeApi>, suffix: string) => fake.calls.filter((c) => c.method === 'POST' && c.path.endsWith(suffix))

describe('Ke zpracování (UX 7, ADR-115)', () => {
  it('moje úkoly s lhůtou, fronta role, záložka Bez řešitele jen s crm:processes:manage', async () => {
    const fake = fakeApi({ permissions: RESOLVER })
    const { container } = renderApp(fake, '/work')
    expect(await screen.findByRole('heading', { name: 'Ke zpracování', level: 1 })).toBeTruthy()
    const presales = (await screen.findByRole('rowheader', { name: 'Předprodej' })).closest('tr')!
    expect(within(presales).getByText('Licence')).toBeTruthy()
    expect(within(presales).getByText('Analýza')).toBeTruthy()
    expect(within(presales).getByText(/po lhůtě/)).toBeTruthy()
    expect(within(screen.getByRole('rowheader', { name: 'Schválení slevy' }).closest('tr')!).getByText('zbývají 2 dny')).toBeTruthy()
    expect(screen.queryByRole('tab', { name: 'Bez řešitele' })).toBeNull()
    expect(await axeViolations(container)).toEqual([])

    await userEvent.click(screen.getByRole('tab', { name: 'Moje role' }))
    const legal = (await screen.findByRole('rowheader', { name: 'Právní kontrola' })).closest('tr')!
    expect(within(legal).getByText('zbývá 5 hodin')).toBeTruthy()
    // Fronty načítá pohled i počítadlo v navigaci, ověřuje se, které fronty se načetly.
    expect([...new Set(fake.calls.filter((c) => c.path === '/v1/processes').map((c) => c.query?.queue))].sort()).toEqual(['mine', 'role'])
  })

  it('navigace ukazuje počet čekajících úkolů ze všech front podle oprávnění (UX 3)', async () => {
    renderApp(fakeApi({ permissions: RESOLVER }), '/accounts')
    const link = await screen.findByRole('link', { name: /Ke zpracování/ })
    // Moje dva úkoly a jeden ve frontě role, fronta bez řešitele vyžaduje crm:processes:manage.
    await waitFor(() => expect(link.textContent).toContain('3'))
    expect(link.textContent).toContain('3 úkoly čekají')
  })

  it('správce vidí i podprocesy bez řešitele', async () => {
    renderApp(fakeApi({ permissions: [...RESOLVER, 'crm:processes:manage'] }), '/work?queue=unassigned')
    expect(await screen.findByText('Servis')).toBeTruthy()
  })

  it('řešitel posune předprodej do další fáze, zamítnutí vyžaduje komentář', async () => {
    const fake = fakeApi({ permissions: RESOLVER })
    const { container } = renderApp(fake, proc(1))
    expect(await screen.findByRole('heading', { name: 'Předprodej', level: 1 })).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Licence' }).getAttribute('href')).toBe('/deals/30000000-0000-4000-8000-000000000001')
    expect(await axeViolations(container)).toEqual([])
    await userEvent.click(screen.getByRole('button', { name: 'Posunout do fáze Návrh' }))
    const bar = screen.getByRole('navigation', { name: 'Průběh podprocesu' })
    await waitFor(() => expect(within(bar).getByText('Návrh').closest('[aria-current]')).toBeTruthy())
    expect(posts(fake, '/transition').map((c) => [c.body, (c.opts as { ifMatch: number }).ifMatch])).toEqual([[{ stage_id: '71000000-0000-4000-8000-000000000001b' }, 1]])
    expect(await screen.findByText('Analýza → Návrh')).toBeTruthy()
    // Fáze Návrh zamítnutí nedovoluje.
    expect(screen.queryByRole('button', { name: 'Zamítnout' })).toBeNull()
  })

  it('zamítnutí ve fázi s can_reject s povinným komentářem', async () => {
    const fake = fakeApi({ permissions: RESOLVER })
    renderApp(fake, proc(1))
    await userEvent.click(await screen.findByRole('button', { name: 'Zamítnout' }))
    const dialog = await screen.findByRole('dialog', { name: 'Zamítnout podproces' })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Zamítnout' }))
    expect(posts(fake, '/transition')).toHaveLength(0)
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Komentář/ }), 'Řešení nelze dodat')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Zamítnout' }))
    expect(await screen.findByText('Zamítnutý')).toBeTruthy()
    expect(posts(fake, '/transition')[0]!.body).toEqual({ outcome: 'rejected', comment: 'Řešení nelze dodat' })
  })

  it('schvalovatel vidí úrovně a snapshot a schválí slevu', async () => {
    const fake = fakeApi({ permissions: RESOLVER })
    renderApp(fake, proc(2))
    const levels = await screen.findByRole('region', { name: 'Úrovně schválení' })
    expect(within(levels).getByText(/sleva 10\s?%/)).toBeTruthy()
    await waitFor(() => expect(within(levels).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['úroveň 1 · schváleno · Petr Svoboda', 'úroveň 2 · přiděleno · Jana Nováková']))
    await userEvent.click(screen.getByRole('button', { name: 'Schválit' }))
    const dialog = await screen.findByRole('dialog', { name: 'Schválit slevu' })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Schválit' }))
    expect(await screen.findByText('Schválený')).toBeTruthy()
    expect(posts(fake, '/decision')[0]!.body).toEqual({ decision: 'approve' })
    expect(screen.queryByRole('button', { name: 'Schválit' })).toBeNull()
  })

  it('přeřazení jen s crm:processes:manage, s důvodem', async () => {
    const plain = fakeApi({ permissions: RESOLVER })
    const { unmount } = renderApp(plain, proc(4))
    await screen.findByRole('heading', { name: 'Předprodej', level: 1 })
    expect(screen.queryByRole('button', { name: 'Přeřadit' })).toBeNull()
    unmount()

    const fake = fakeApi({ permissions: [...RESOLVER, 'crm:processes:manage'] })
    renderApp(fake, proc(4))
    await userEvent.click(await screen.findByRole('button', { name: 'Přeřadit' }))
    const dialog = await screen.findByRole('dialog', { name: 'Přeřadit řešitele' })
    await userEvent.click(within(dialog).getByRole('button', { name: /Nový řešitel/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'Petr Svoboda' }))
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Důvod/ }), 'Má kapacitu')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Přeřadit' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(posts(fake, '/assignee')[0]!.body).toEqual({ assignee_id: fake.OTHER, reason: 'Má kapacitu' })
    expect(await screen.findByText('řeší Petr Svoboda')).toBeTruthy()
  })
})

describe('spuštění podprocesu z obchodu a leadu', () => {
  const START = [...RESOLVER, 'crm:deals:write', 'crm:leads:read']

  it('předprodej s vybraným řešitelem, vlastník obchodu se nenabízí', async () => {
    const fake = fakeApi({ permissions: START })
    renderApp(fake, '/deals/30000000-0000-4000-8000-000000000001')
    await userEvent.click(await screen.findByRole('button', { name: 'Spustit podproces' }))
    const dialog = await screen.findByRole('dialog', { name: 'Spustit podproces' })
    expect(await axeViolations(dialog)).toEqual([])
    await userEvent.click(within(dialog).getByRole('button', { name: /Řešitel/ }))
    expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual(['Podle pravidla definice', 'Petr Svoboda'])
    await userEvent.click(screen.getByRole('option', { name: 'Petr Svoboda' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Spustit' }))
    expect(await screen.findByRole('heading', { name: 'Předprodej', level: 1 })).toBeTruthy()
    expect(posts(fake, '/v1/processes')[0]!.body).toEqual({ type: 'presales', parent_type: 'deal', parent_id: '30000000-0000-4000-8000-000000000001', assignee_id: fake.OTHER })
  })

  it('schválení slevy, které obchod nepotřebuje, je informace, ne chyba', async () => {
    const fake = fakeApi({ permissions: START })
    // Rozšíření úložiště nemá ceníkovou cenu, takže žádné pravidlo slev se neuplatní (ADR-64, ADR-72).
    renderApp(fake, '/deals/30000000-0000-4000-8000-000000000004')
    await userEvent.click(await screen.findByRole('button', { name: 'Spustit podproces' }))
    const dialog = await screen.findByRole('dialog', { name: 'Spustit podproces' })
    await userEvent.click(within(dialog).getByRole('button', { name: /Typ/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'Schválení slevy' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Spustit' }))
    expect(await within(dialog).findByText(/schválení nepotřebuje/)).toBeTruthy()
    expect(within(dialog).queryByRole('alert')).toBeNull()
  })

  it('lead nabízí jen předprodej a má kartu Podprocesy', async () => {
    const fake = fakeApi({ permissions: START })
    renderApp(fake, '/leads/60000000-0000-4000-8000-000000000001')
    await userEvent.click(await screen.findByRole('button', { name: 'Spustit podproces' }))
    const dialog = await screen.findByRole('dialog', { name: 'Spustit podproces' })
    await userEvent.click(within(dialog).getByRole('button', { name: /Typ/ }))
    expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual(['Předprodej'])
  })
})
