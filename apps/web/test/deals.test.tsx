import { describe, expect, it } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import { fakeApi } from './fakeApi'
import { axeViolations } from './axe'

const WRITER = ['crm:accounts:read', 'crm:deals:read', 'crm:deals:write', 'crm:users:read']
const renderApp = (fake: ReturnType<typeof fakeApi>, path: string) => render(<App api={fake.api} logout={() => {}} initialPath={path} />)
const LICENCE = '/deals/30000000-0000-4000-8000-000000000001'
const SERVIS = '/deals/30000000-0000-4000-8000-000000000002'
const stageCalls = (fake: ReturnType<typeof fakeApi>) => fake.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/stage'))

describe('pohled Obchody (UX 5)', () => {
  it('výchozí filtr otevřené, firma, fáze a částka, filtr stavu v URL', async () => {
    const fake = fakeApi({ permissions: WRITER })
    const { container } = renderApp(fake, '/deals')
    expect(await screen.findByRole('heading', { name: 'Obchody', level: 1 })).toBeTruthy()
    const row = (await screen.findByRole('rowheader', { name: 'Licence' })).closest('tr')!
    expect(within(row).getByText('Firma 00')).toBeTruthy()
    expect(await within(row).findByText('Kvalifikace')).toBeTruthy()
    expect(screen.queryByRole('rowheader', { name: 'Servis' })).toBeNull()
    expect(await axeViolations(container)).toEqual([])

    await userEvent.click(screen.getByRole('button', { name: /Stav/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'Vyhrané' }))
    expect(await screen.findByRole('rowheader', { name: 'Servis' })).toBeTruthy()
    expect(fake.calls.filter((c) => c.path === '/v1/deals').at(-1)!.query).toMatchObject({ status: 'won' })
  })
})

describe('stránka obchodu a pruh fází (UX 6.4)', () => {
  it('pruh fází ukazuje stav fází a bránu, přesun do další fáze pošle If-Match', async () => {
    const fake = fakeApi({ permissions: WRITER })
    const { container } = renderApp(fake, LICENCE)
    expect(await screen.findByRole('heading', { name: 'Licence', level: 1 })).toBeTruthy()
    const bar = screen.getByRole('navigation', { name: 'Pruh fází' })
    expect(within(bar).getByRole('button', { name: /Kvalifikace, aktuální fáze/ }).getAttribute('aria-current')).toBe('step')
    expect(within(bar).getByRole('button', { name: /Nabídka, budoucí fáze, Vyžaduje: schválení slevy/ })).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])

    await userEvent.click(within(bar).getByRole('button', { name: /Jednání/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Přesunout do fáze Jednání' }))
    await waitFor(() => expect(within(bar).getByRole('button', { name: /Jednání, aktuální fáze/ })).toBeTruthy())
    expect(stageCalls(fake).map((c) => [c.body, (c.opts as { ifMatch: number }).ifMatch])).toEqual([[{ stage_id: '40000000-0000-4000-8000-000000000003' }, 1]])

    await userEvent.click(screen.getByRole('tab', { name: 'Historie' }))
    expect(await screen.findByText('Kvalifikace → Jednání')).toBeTruthy()
  })

  it('nesplněná brána: 409 ukáže seznam bran z odpovědi', async () => {
    const fake = fakeApi({ permissions: WRITER })
    renderApp(fake, LICENCE)
    const bar = await screen.findByRole('navigation', { name: 'Pruh fází' })
    await userEvent.click(within(bar).getByRole('button', { name: /Nabídka/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Přesunout do fáze Nabídka' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Přechod není povolen')
    expect(within(alert).getByRole('listitem').textContent).toBe('Chybí schválení slevy')
  })

  it('prohra vyžaduje důvod z číselníku, skutečná částka výhry se jen ukáže', async () => {
    const fake = fakeApi({ permissions: WRITER })
    renderApp(fake, LICENCE)
    const bar = await screen.findByRole('navigation', { name: 'Pruh fází' })
    await userEvent.click(within(bar).getByRole('button', { name: /Uzavření/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Uzavřít obchod' }))
    const dialog = await screen.findByRole('dialog', { name: 'Uzavřít obchod' })
    expect(within(dialog).getByText(/Skutečná částka bude 125\s000,00\sKč/)).toBeTruthy()
    expect(await axeViolations(dialog)).toEqual([])

    await userEvent.click(within(dialog).getByRole('radio', { name: 'Prohra' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uzavřít jako prohru' }))
    expect(stageCalls(fake)).toHaveLength(0)
    await userEvent.click(within(dialog).getByRole('button', { name: /Důvod prohry/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'Cena' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uzavřít jako prohru' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(stageCalls(fake)[0]!.body).toMatchObject({ stage_id: '40000000-0000-4000-8000-000000000005', loss_reason_code: 'price' })
    expect((stageCalls(fake)[0]!.body as { closed_at: string }).closed_at).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(await within(bar).findByRole('button', { name: /Prohráno, aktuální fáze/ })).toBeTruthy()
  })

  it('znovuotevření jen s oprávněním a s povinným důvodem', async () => {
    const reader = fakeApi({ permissions: WRITER })
    renderApp(reader, SERVIS)
    const bar = await screen.findByRole('navigation', { name: 'Pruh fází' })
    await userEvent.click(within(bar).getByRole('button', { name: /Jednání/ }))
    expect(screen.getByText('Uzavřený obchod nemůžete znovu otevřít.')).toBeTruthy()
  })

  it('znovuotevření do otevřené fáze s důvodem', async () => {
    const fake = fakeApi({ permissions: [...WRITER, 'crm:deals:reopen'] })
    renderApp(fake, SERVIS)
    const bar = await screen.findByRole('navigation', { name: 'Pruh fází' })
    await userEvent.click(within(bar).getByRole('button', { name: /Jednání/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Znovu otevřít do fáze Jednání' }))
    const dialog = await screen.findByRole('dialog', { name: 'Znovu otevřít obchod' })
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Důvod změny/ }), 'Zákazník se vrátil')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Znovu otevřít' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(stageCalls(fake)[0]!.body).toEqual({ stage_id: '40000000-0000-4000-8000-000000000003', reason: 'Zákazník se vrátil' })
    expect(await within(bar).findByRole('button', { name: /Jednání, aktuální fáze/ })).toBeTruthy()
  })

  it('souběžná změna: 412 nabídne načtení znovu', async () => {
    const fake = fakeApi({ permissions: WRITER })
    renderApp(fake, LICENCE)
    const bar = await screen.findByRole('navigation', { name: 'Pruh fází' })
    ;(fake.deals[0] as { version: number }).version = 2
    await userEvent.click(within(bar).getByRole('button', { name: /Jednání/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Přesunout do fáze Jednání' }))
    const alert = await screen.findByRole('alert')
    await userEvent.click(within(alert).getByRole('button', { name: 'Načíst znovu' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    await userEvent.click(within(bar).getByRole('button', { name: /Jednání/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Přesunout do fáze Jednání' }))
    await waitFor(() => expect(within(bar).getByRole('button', { name: /Jednání, aktuální fáze/ })).toBeTruthy())
    expect(stageCalls(fake).map((c) => (c.opts as { ifMatch: number }).ifMatch)).toEqual([1, 2])
  })
})
