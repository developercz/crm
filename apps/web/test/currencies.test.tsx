import { describe, expect, it } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import { fakeApi } from './fakeApi'
import { axeViolations } from './axe'

const WRITER = ['crm:accounts:read', 'crm:deals:read', 'crm:deals:write', 'crm:users:read']
const ADMIN = ['crm:settings:admin', 'crm:users:read', 'crm:audit:read']
const renderApp = (fake: ReturnType<typeof fakeApi>, path: string) => render(<App api={fake.api} logout={() => {}} initialPath={path} />)
const LICENCE = '/deals/30000000-0000-4000-8000-000000000001'
const setPolicies = async (fake: ReturnType<typeof fakeApi>, values: Record<string, unknown>) => {
  const current = await fake.api.get<{ version: number }>('/v1/settings/policies')
  await fake.api.patch('/v1/settings/policies', { values, reason: 'test' }, { ifMatch: current.version })
}

// Měny obchodu podle politiky allowed_currencies (ADR-181).
describe('měny obchodu podle politiky (ADR-181)', () => {
  it('nový obchod nabízí z výchozí politiky jen CZK a EUR', async () => {
    const fake = fakeApi({ permissions: WRITER })
    renderApp(fake, `/accounts/${fake.accounts[0]!.id}`)
    await userEvent.click(await screen.findByRole('tab', { name: 'Související' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Nový obchod' }))
    const dialog = await screen.findByRole('dialog', { name: 'Nový obchod' })
    await userEvent.click(within(dialog).getByRole('button', { name: /Měna/ }))
    expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual(['CZK', 'EUR'])
  })

  it('po rozšíření politiky nabízí nový obchod její měny v jejím pořadí s názvem a pošle zvolenou měnu', async () => {
    const fake = fakeApi({ permissions: WRITER })
    await setPolicies(fake, { allowed_currencies: ['CZK', 'EUR', 'PLN', 'GBP', 'USD'] })
    const { container } = renderApp(fake, `/accounts/${fake.accounts[0]!.id}`)
    await userEvent.click(await screen.findByRole('tab', { name: 'Související' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Nový obchod' }))
    const dialog = await screen.findByRole('dialog', { name: 'Nový obchod' })
    await userEvent.click(within(dialog).getByRole('button', { name: /Měna/ }))
    const options = await screen.findAllByRole('option')
    expect(options.map((o) => o.textContent)).toEqual(['CZK', 'EUR', 'PLN', 'GBP', 'USD'])
    await userEvent.click(screen.getByRole('option', { name: 'GBP' }))
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Název/ }), 'Licence Londýn')
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Částka/ }), '12 500')
    expect(await axeViolations(container)).toEqual([])
    await userEvent.click(within(dialog).getByRole('button', { name: 'Založit obchod' }))
    expect(await screen.findByRole('heading', { name: 'Licence Londýn', level: 1 })).toBeTruthy()
    expect(fake.calls.find((c) => c.method === 'POST' && c.path === '/v1/deals')!.body).toMatchObject({ amount: { amount: '12500.00', currency: 'GBP' } })
    // Částka v librách podle jazyka uživatele.
    expect((await screen.findAllByText(/12\s500,00\s£/)).length).toBeGreaterThan(0)
  })

  it('obchod v měně odebrané z politiky ji v úpravě ukáže s upozorněním a novou částku v ní API odmítne', async () => {
    const fake = fakeApi({ permissions: WRITER })
    await setPolicies(fake, { allowed_currencies: ['EUR', 'PLN', 'GBP', 'USD'] })
    renderApp(fake, LICENCE)
    await userEvent.click(await screen.findByRole('button', { name: 'Upravit' }))
    expect(screen.getByText('Měna CZK už není mezi povolenými měnami. Obchod v ní zůstává, novou částku zadáte až po změně měny.')).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: /Měna/ }))
    expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual(['CZK (už není povolená)', 'EUR', 'PLN', 'GBP', 'USD'])
    await userEvent.keyboard('{Escape}')
    const amount = screen.getByRole('textbox', { name: /Částka/ })
    await userEvent.clear(amount)
    await userEvent.type(amount, '130000')
    await userEvent.click(screen.getByRole('button', { name: 'Uložit' }))
    expect(await screen.findByText('měna CZK není mezi povolenými měnami obchodu, povolené jsou EUR, PLN, GBP a USD')).toBeTruthy()
    // Změna jen názvu částku nepošle a projde.
    await userEvent.clear(amount)
    await userEvent.type(amount, '125000')
    const name = screen.getByRole('textbox', { name: /Název/ })
    await userEvent.clear(name)
    await userEvent.type(name, 'Licence 2027')
    await userEvent.click(screen.getByRole('button', { name: 'Uložit' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Uložit' })).toBeNull())
    expect(fake.calls.filter((c) => c.method === 'PATCH').at(-1)!.body).toEqual({ name: 'Licence 2027' })
  })

  it('politika měn: zaškrtnutá měna z kurzovního lístku se přidá na konec a uloží s důvodem', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    const { container } = renderApp(fake, '/settings')
    expect(await screen.findByRole('heading', { name: 'Měny obchodů' })).toBeTruthy()
    expect(screen.getByText('CZK a EUR')).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: 'Upravit' }))
    const group = screen.getByRole('group', { name: 'Měny obchodů' })
    await userEvent.click(await within(group).findByRole('checkbox', { name: /^CHF/ }))
    await userEvent.click(within(group).getByRole('checkbox', { name: /^EUR/ }))
    expect(screen.getByText('1 změněná politika')).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])
    await userEvent.type(screen.getByRole('textbox', { name: /Důvod změny/ }), 'Pobočka ve Švýcarsku')
    await userEvent.click(screen.getByRole('button', { name: 'Uložit' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Uložit' })).toBeNull())
    expect(fake.calls.find((c) => c.method === 'PATCH' && c.path === '/v1/settings/policies')!.body).toEqual({ values: { allowed_currencies: ['CZK', 'CHF'] }, reason: 'Pobočka ve Švýcarsku' })
  })
})

// Čas v efektivním pásmu uživatele z /v1/users/me (ADR-180).
describe('čas v pásmu uživatele (ADR-180)', () => {
  it('okamžik se zobrazí ve vlastním pásmu uživatele, kalendářní den se neposune', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    const prefs = await fake.api.get<{ version: number; locale: string | null }>('/v1/users/me/preferences')
    await fake.api.put('/v1/users/me/preferences', { locale: prefs.locale, time_zone: 'America/New_York' }, { ifMatch: prefs.version })
    renderApp(fake, '/settings')
    // Politiky změnil Petr Svoboda 20. 11. 2026 v 8:00 UTC, v New Yorku ve 3:00.
    expect(await screen.findByText(/Naposledy změnil Petr Svoboda 20\. 11\. 2026 3:00/)).toBeTruthy()
  })

  it('bez vlastní volby platí pásmo výchozího subjektu', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    renderApp(fake, '/settings')
    expect(await screen.findByText(/Naposledy změnil Petr Svoboda 20\. 11\. 2026 9:00/)).toBeTruthy()
  })
})
