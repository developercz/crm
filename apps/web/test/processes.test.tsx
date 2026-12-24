import { afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { act } from 'react'
import { focusManager } from '@tanstack/react-query'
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

    // Fronta role vyžaduje citlivé crm:processes:queue. Obchodnice ho nemá, záložku Moje role nevidí a fronta rolí
    // se pro ni nenačítá (ADR-175).
    expect(screen.queryByRole('tab', { name: 'Moje role' })).toBeNull()
    // Fronty načítá pohled i počítadlo v navigaci, ověřuje se, které fronty se načetly.
    expect([...new Set(fake.calls.filter((c) => c.path === '/v1/processes').map((c) => c.query?.queue))].sort()).toEqual(['mine'])
  })

  it('posuzovatelka s rolí legal začíná v Ke zpracování a právní kontrolu najde ve frontě své role (ADR-174)', async () => {
    const fake = fakeApi({ as: 'legal' })
    const { container } = renderApp(fake, '/')
    expect(await screen.findByRole('heading', { name: 'Ke zpracování', level: 1 })).toBeTruthy()
    // Firmy, kontakty, leady ani úkoly role legal číst nesmí, navigace je nenabízí. Nastavení má kvůli kurzům měn každý.
    const nav = screen.getByRole('navigation', { name: 'Navigace' })
    expect(within(nav).getAllByRole('link')).toEqual([within(nav).getByRole('link', { name: /Ke zpracování/ }), within(nav).getByRole('link', { name: 'Obchody' }), within(nav).getByRole('link', { name: 'Nastavení' })])
    expect(await screen.findByText('Nemáte žádné přidělené úkoly.')).toBeTruthy()
    await userEvent.click(screen.getByRole('tab', { name: 'Moje role' }))
    const legal = (await screen.findByRole('rowheader', { name: 'Právní kontrola' })).closest('tr')!
    expect(within(legal).getByText('zbývá 5 hodin')).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])
  })

  it('navigace ukazuje počet čekajících úkolů ze všech front podle oprávnění (UX 3)', async () => {
    renderApp(fakeApi({ permissions: [...RESOLVER, 'crm:processes:manage'] }), '/accounts')
    const link = await screen.findByRole('link', { name: /Ke zpracování/ })
    // Moje dva úkoly a jeden bez řešitele, který vidí jen držitel crm:processes:manage. Frontu rolí obchodnice nemá.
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
    // Licence vlastní Marie Horáková a žádost podal Petr Svoboda, takže Jana jako nadřízená vlastnice smí rozhodnout (ADR-76).
    await waitFor(() => expect(within(levels).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['úroveň 1 · přiděleno · Jana Nováková']))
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

  // Detail nese parent_owner_id, dialog proto vlastníka rodiče nenabízí (ADR-97). U schválení slevy nenabízí ani žadatele
  // (ADR-76, ADR-86). Licenci vlastní Marie Horáková a žádost podal Petr Svoboda.
  it('přeřazení nenabízí vlastníka rodiče a u schválení slevy ani žadatele', async () => {
    const fake = fakeApi({ permissions: [...RESOLVER, 'crm:processes:manage'] })
    const options = async (n: number, name: string) => {
      const { unmount } = renderApp(fake, proc(n))
      await screen.findByRole('heading', { name, level: 1 })
      await userEvent.click(await screen.findByRole('button', { name: 'Přeřadit' }))
      const dialog = await screen.findByRole('dialog', { name: 'Přeřadit řešitele' })
      await userEvent.click(within(dialog).getByRole('button', { name: /Nový řešitel/ }))
      const names = (await screen.findAllByRole('option')).map((o) => o.textContent)
      unmount()
      return names
    }
    const detail = await fake.api.get<{ parent_owner_id?: string | null }>('/v1/processes/70000000-0000-4000-8000-000000000011')
    expect(detail.parent_owner_id).toBe(fake.LEAD_MANAGER)
    // Lucie má crm:processes:write přes roli legal, předprodej ale podle role řešitelů definice nabízí jen obchodníky,
    // manažery a adminy (ADR-175).
    expect(await options(1, 'Předprodej')).toEqual(['Jana Nováková', 'Petr Svoboda'])
    // Hierarchii vlastníka kontroluje až API (ADR-86), dialog vynechá jen vlastníka, žadatele a schvalovatele jiných úrovní.
    expect(await options(2, 'Schválení slevy')).toEqual(['Jana Nováková', 'Lucie Právníková'])
  })
})

describe('spuštění podprocesu z obchodu a leadu', () => {
  const START = [...RESOLVER, 'crm:deals:write', 'crm:leads:read']

  it('předprodej s vybraným řešitelem, vlastník obchodu se nenabízí', async () => {
    const fake = fakeApi({ permissions: START })
    // Rozšíření úložiště vlastní Jana a žádný podproces na něm neběží.
    renderApp(fake, '/deals/30000000-0000-4000-8000-000000000004')
    await userEvent.click(await screen.findByRole('button', { name: 'Spustit podproces' }))
    const dialog = await screen.findByRole('dialog', { name: 'Spustit podproces' })
    expect(await axeViolations(dialog)).toEqual([])
    await userEvent.click(within(dialog).getByRole('button', { name: /Řešitel/ }))
    // Posuzovatelka smluv řešitelkou předprodeje být nesmí, výběr ji nenabízí (ADR-175).
    expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual(['Podle pravidla definice', 'Petr Svoboda', 'Marie Horáková'])
    await userEvent.click(screen.getByRole('option', { name: 'Petr Svoboda' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Spustit' }))
    expect(await screen.findByRole('heading', { name: 'Předprodej', level: 1 })).toBeTruthy()
    expect(await screen.findByText('řeší Petr Svoboda')).toBeTruthy()
    expect(posts(fake, '/v1/processes')[0]!.body).toEqual({ type: 'presales', parent_type: 'deal', parent_id: '30000000-0000-4000-8000-000000000004', assignee_id: fake.OTHER })
  })

  // První fáze právní kontroly má frontu role legal, řešitelem smí být jen posuzovatel smluv (ADR-175).
  it('právní kontrola nabízí jako řešitele jen držitele role legal', async () => {
    const fake = fakeApi({ permissions: START })
    renderApp(fake, '/deals/30000000-0000-4000-8000-000000000004')
    await userEvent.click(await screen.findByRole('button', { name: 'Spustit podproces' }))
    const dialog = await screen.findByRole('dialog', { name: 'Spustit podproces' })
    await userEvent.click(within(dialog).getByRole('button', { name: /Typ/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'Právní kontrola' }))
    await userEvent.click(within(dialog).getByRole('button', { name: /Řešitel/ }))
    expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual(['Podle pravidla definice', 'Lucie Právníková'])
  })

  it('podproces stejného typu, který na obchodu už běží, se nespustí a dialog ukáže 409', async () => {
    const fake = fakeApi({ permissions: START })
    // Na Licenci běží předprodej P(1).
    renderApp(fake, '/deals/30000000-0000-4000-8000-000000000001')
    await userEvent.click(await screen.findByRole('button', { name: 'Spustit podproces' }))
    const dialog = await screen.findByRole('dialog', { name: 'Spustit podproces' })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Spustit' }))
    const alert = await within(dialog).findByRole('alert')
    expect(alert.textContent).toContain('Podproces stejného typu už na záznamu běží')
    expect(fake.processes.filter((x) => x.parent_id === fake.deals[0]!.id && x.type === 'presales' && x.status === 'active')).toHaveLength(1)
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

describe('pravidla řešitelů a schvalovatelů v ukázce stejně jako v API (ADR-76, ADR-86, ADR-97)', () => {
  const ALL = [...RESOLVER, 'crm:deals:write', 'crm:processes:manage']
  const LICENCE = '30000000-0000-4000-8000-000000000001'
  const OWN_DEAL = '30000000-0000-4000-8000-000000000004'
  const P = (n: number) => `70000000-0000-4000-8000-00000000001${n}`
  const opts = (ifMatch?: number) => ({ idempotencyKey: crypto.randomUUID(), ...(ifMatch ? { ifMatch } : {}) })
  const failure = async (call: Promise<unknown>) => {
    const e = await call.then(() => null, (err: unknown) => err as { status: number; problem: { type: string; detail?: string; errors?: { field: string; message: string }[] } })
    expect(e).not.toBeNull()
    return e!
  }

  it('druhý aktivní podproces stejného typu vrátí 409 conflict, po ukončení prvního se spustí', async () => {
    const fake = fakeApi({ permissions: ALL })
    const presales = await failure(fake.api.post('/v1/processes', { type: 'presales', parent_type: 'deal', parent_id: LICENCE }, opts()))
    expect(presales.status).toBe(409)
    expect(presales.problem.type).toMatch(/\/conflict$/)
    expect(presales.problem.detail).toBe('Podproces stejného typu už na záznamu běží')
    const approval = await failure(fake.api.post('/v1/processes', { type: 'discount_approval', parent_type: 'deal', parent_id: LICENCE }, opts()))
    expect([approval.status, approval.problem.detail]).toEqual([409, 'Schválení slevy už na obchodu běží'])

    await fake.api.post(`/v1/processes/${P(1)}/cancel`, { reason: 'Nový rozsah' }, opts(1))
    const again = await fake.api.post<{ type: string; status: string }>('/v1/processes', { type: 'presales', parent_type: 'deal', parent_id: LICENCE }, opts())
    expect(again).toMatchObject({ type: 'presales', status: 'active' })
  })

  it('vlastník obchodu není řešitelem předprodeje ani při spuštění, ani při přeřazení', async () => {
    const fake = fakeApi({ permissions: ALL })
    const start = await failure(fake.api.post('/v1/processes', { type: 'presales', parent_type: 'deal', parent_id: OWN_DEAL, assignee_id: fake.ME }, opts()))
    expect(start.status).toBe(422)
    expect(start.problem.errors).toEqual([{ field: 'assignee_id', message: expect.stringContaining('vlastníkem záznamu') }])
    // Bez zvoleného řešitele by fáze bez pravidla přešla na spouštějícího. Ten je vlastníkem, takže podproces zůstane bez řešitele.
    const auto = await fake.api.post<{ assignee_id: string | null; unassigned: boolean }>('/v1/processes', { type: 'presales', parent_type: 'deal', parent_id: OWN_DEAL }, opts())
    expect(auto).toMatchObject({ assignee_id: null, unassigned: true })

    const reassign = await failure(fake.api.post(`/v1/processes/${P(1)}/assignee`, { assignee_id: fake.LEAD_MANAGER, reason: 'Zkouška' }, opts(1)))
    expect(reassign.status).toBe(422)
    expect(reassign.problem.errors![0]!.field).toBe('assignee_id')
  })

  it('vlastník obchodu ani žadatel o slevě nerozhoduje a nová žádost jde dalšímu nadřízenému', async () => {
    const fake = fakeApi({ permissions: ALL })
    // Jana se stane vlastnicí Licence, schválit vlastní obchod nesmí, i když je u úrovně uvedená.
    const licence = fake.deals.find((d) => d.id === LICENCE)!
    licence.owner_id = fake.ME
    const own = await failure(fake.api.post(`/v1/processes/${P(2)}/decision`, { decision: 'approve' }, opts(1)))
    expect([own.status, own.problem.detail]).toEqual([403, 'Rozhoduje jen schvalovatel aktuální úrovně'])
    licence.owner_id = fake.LEAD_MANAGER

    // Po zamítnutí podá novou žádost Jana. Úroveň 1 by připadla jí jako nadřízené vlastnice, žadatelka ale schvalovat nesmí,
    // proto úroveň eskaluje na dalšího nadřízeného podle politiky approver_unavailable_action escalate.
    await fake.api.post(`/v1/processes/${P(2)}/decision`, { decision: 'reject', comment: 'Mimo ceník' }, opts(1))
    const created = await fake.api.post<{ id: string; version: number; requested_by: string; approval: { steps: { level: number; approver_id: string | null; assignment_cause: string }[] } }>('/v1/processes', { type: 'discount_approval', parent_type: 'deal', parent_id: LICENCE }, opts())
    expect(created.requested_by).toBe(fake.ME)
    expect(created.approval.steps).toEqual([expect.objectContaining({ level: 1, approver_id: fake.OTHER, assignment_cause: 'escalated' })])
    const mine = await failure(fake.api.post(`/v1/processes/${created.id}/decision`, { decision: 'approve' }, opts(created.version)))
    expect(mine.status).toBe(403)
    // Přeřadit úroveň na vlastnici obchodu ani na žadatelku nejde.
    for (const assignee of [fake.LEAD_MANAGER, fake.ME]) {
      const r = await failure(fake.api.post(`/v1/processes/${created.id}/assignee`, { assignee_id: assignee, reason: 'Zkouška' }, opts(created.version)))
      expect(r.status).toBe(422)
    }
  })

  it('fronta role neukáže vlastníkovi úkol k jeho vlastnímu obchodu a vlastník ho neposune', async () => {
    const fake = fakeApi({ as: 'legal' })
    const queue = async () => (await fake.api.get<{ items: { id: string }[] }>('/v1/processes', { queue: 'role' })).items.map((x) => x.id)
    expect(await queue()).toEqual([P(3)])
    fake.deals.find((d) => d.id === LICENCE)!.owner_id = fake.SELF
    expect(await queue()).toEqual([])
    const legal = fake.processes.find((x) => x.id === P(3))!
    const r = await failure(fake.api.post(`/v1/processes/${P(3)}/transition`, { stage_id: legal.stage_id }, opts(legal.version)))
    expect(r.status).toBe(403)
  })
})

// Řešitel mimo rozsah dat vidí obchod jen výjimkou po dobu přidělení (ADR-92, ADR-99, ADR-175). Stránka ukáže jen to,
// co API výjimkou otevírá, bez chybových hlášek, a po zániku přístupu to srozumitelně oznámí.
describe('řešitel mimo rozsah dat (ADR-175)', () => {
  const LICENCE = '/deals/30000000-0000-4000-8000-000000000001'
  afterEach(() => {
    vi.useRealTimers()
  })

  it('posuzovatelka vidí obchod jen se souhrnem a podrobnostmi, bez souvisejících seznamů, akcí a chyb', async () => {
    const fake = fakeApi({ as: 'legal' })
    const { container } = renderApp(fake, LICENCE)
    expect(await screen.findByRole('heading', { name: 'Licence', level: 1 })).toBeTruthy()
    expect(screen.getByText(/Záznam vidíte jen jako řešitel podprocesu/)).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Podrobnosti', level: 2 })).toBeTruthy()
    // Firma mimo rozsah dat se ukazuje jen názvem, bez odkazu na detail, který by vrátil 404.
    expect(screen.queryByRole('link', { name: 'Firma 00' })).toBeNull()
    for (const name of ['Historie', 'Přílohy']) expect(screen.queryByRole('tab', { name })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Spustit podproces' })).toBeNull()
    expect(screen.queryByRole('heading', { name: 'Podprocesy' })).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    // Stav bran, historie, podprocesy ani přílohy obchodu se nenačítají, API by je řešiteli nevrátilo.
    const dealId = fake.deals[0]!.id
    expect(fake.calls.filter((c) => c.path.startsWith(`/v1/deals/${dealId}/`) || c.query?.parent_id === dealId)).toEqual([])
    expect(await axeViolations(container)).toEqual([])
  })

  it('po dokončení kontroly oznámí, že podproces už není dostupný, a historii znovu nenačítá', async () => {
    const fake = fakeApi({ as: 'legal' })
    renderApp(fake, proc(3))
    expect(await screen.findByRole('heading', { name: 'Právní kontrola', level: 1 })).toBeTruthy()
    await userEvent.click(await screen.findByRole('button', { name: 'Posunout do fáze Podpis mimo CRM' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Posunout do fáze Dokončeno' }))
    expect(await screen.findByText(/Podproces už neřešíte/)).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Zpět na Ke zpracování' })).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    const historyCalls = () => fake.calls.filter((c) => c.path.endsWith('/history')).length
    const before = historyCalls()
    await act(async () => {
      focusManager.setFocused(false)
      focusManager.setFocused(true)
    })
    await new Promise((r) => setTimeout(r, 50))
    expect(historyCalls()).toBe(before)
    expect(fake.calls.filter((c) => c.method === 'GET' && c.path === '/v1/processes/70000000-0000-4000-8000-000000000013').length).toBe(1)
  })

  it('akce nad podprocesem, který mezitím převzal někdo jiný, oznámí konec přístupu místo chyby', async () => {
    const fake = fakeApi({ as: 'legal' })
    renderApp(fake, proc(3))
    expect(await screen.findByRole('heading', { name: 'Právní kontrola', level: 1 })).toBeTruthy()
    Object.assign(fake.processes.find((x) => x.id.endsWith('13'))!, { assignee_role: null, assignee_id: fake.OTHER })
    await userEvent.click(await screen.findByRole('button', { name: 'Posunout do fáze Podpis mimo CRM' }))
    expect(await screen.findByRole('heading', { name: 'Přístup skončil', level: 1 })).toBeTruthy()
    expect(screen.getByRole('status').textContent).toContain('Záznam už pro vás není dostupný')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('obchod po skončení přidělení při dalším načtení oznámí konec přístupu, ne neexistující záznam', async () => {
    const fake = fakeApi({ as: 'legal' })
    renderApp(fake, LICENCE)
    expect(await screen.findByRole('heading', { name: 'Licence', level: 1 })).toBeTruthy()
    Object.assign(fake.processes.find((x) => x.id.endsWith('13'))!, { status: 'completed' })
    // Data z cache zestárnou a návrat do okna obchod načte znovu, API teď vrátí 404.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 120_000)
    await act(async () => {
      focusManager.setFocused(false)
      focusManager.setFocused(true)
    })
    expect(await screen.findByRole('heading', { name: 'Přístup skončil', level: 1 })).toBeTruthy()
    expect(screen.queryByText('Záznam neexistuje nebo k němu nemáte přístup.')).toBeNull()
  })
})
