import { describe, expect, it } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import { fakeApi } from './fakeApi'
import { axeViolations } from './axe'

const READER = ['crm:accounts:read', 'crm:deals:read', 'crm:leads:read', 'crm:users:read']
const renderApp = (fake: ReturnType<typeof fakeApi>, path: string, logout = () => {}) => render(<App api={fake.api} logout={logout} initialPath={path} />)
const lastQuery = (fake: ReturnType<typeof fakeApi>, path: string) => fake.calls.filter((c) => c.path === path).at(-1)!.query
const rowNames = () => screen.getAllByRole('rowheader').map((r) => r.textContent)

describe('řazení seznamů podle sloupce (UX 5, ADR-125)', () => {
  it('klik na záhlaví řadí vzestupně, druhý klik sestupně a směr je v aria-sort', async () => {
    const fake = fakeApi({ permissions: READER })
    const { container } = renderApp(fake, '/deals')
    await screen.findByRole('rowheader', { name: /Licence/ })
    const amount = screen.getByRole('columnheader', { name: /^Částka/ })
    expect(amount.getAttribute('aria-sort')).toBe('none')
    // Sloupce mimo tabulku obchodu řadit nejde.
    expect(screen.getByRole('columnheader', { name: /^Firma/ }).getAttribute('aria-sort')).toBeNull()
    await userEvent.click(amount)
    await waitFor(() => expect(lastQuery(fake, '/v1/deals')).toMatchObject({ status: 'open', sort: 'amount' }))
    await waitFor(() => expect(rowNames()[0]).toContain('Rozšíření úložiště'))
    expect(screen.getByRole('columnheader', { name: /^Částka/ }).getAttribute('aria-sort')).toBe('ascending')
    await userEvent.click(screen.getByRole('columnheader', { name: /^Částka/ }))
    await waitFor(() => expect(lastQuery(fake, '/v1/deals')).toMatchObject({ sort: '-amount' }))
    await waitFor(() => expect(rowNames()[0]).toContain('Servisní smlouva 2027'))
    expect(await axeViolations(container)).toEqual([])
  })

  it('řazení jde ovládat jen klávesnicí, šipkami na záhlaví a Enter (WCAG 2.1.1)', async () => {
    const fake = fakeApi({ permissions: READER })
    renderApp(fake, '/deals')
    await screen.findByRole('rowheader', { name: /Licence/ })
    // Šipkami z buňky tabulky na záhlaví sloupce Částka, fokus zůstane na názvu, ne na úchytu šířky.
    act(() => screen.getByRole('rowheader', { name: /Licence/ }).focus())
    await userEvent.keyboard('{ArrowUp}')
    for (let i = 0; i < 10 && !document.activeElement?.closest('[role=columnheader]')?.textContent?.startsWith('Částka'); i++) await userEvent.keyboard('{ArrowRight}')
    expect(document.activeElement?.closest('[role=columnheader]')?.textContent).toMatch(/^Částka/)
    expect(document.activeElement?.getAttribute('aria-label') ?? '').not.toMatch(/šířku/)
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(lastQuery(fake, '/v1/deals')).toMatchObject({ sort: 'amount' }))
    expect(screen.getByRole('columnheader', { name: /^Částka/ }).getAttribute('aria-sort')).toBe('ascending')
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(lastQuery(fake, '/v1/deals')).toMatchObject({ sort: '-amount' }))
  })

  it('seřazený seznam zůstává ve stejném pohledu a změna filtru řazení zachová', async () => {
    const fake = fakeApi({ permissions: READER })
    renderApp(fake, '/deals?sort=-expected_close_date')
    await screen.findByRole('rowheader', { name: /Licence/ })
    expect(lastQuery(fake, '/v1/deals')).toMatchObject({ status: 'open', sort: '-expected_close_date' })
    const picker = screen.getByRole('button', { name: /Pohled/ })
    await waitFor(() => expect(picker.textContent).toContain('Otevřené obchody'))
    await userEvent.click(screen.getByRole('button', { name: /Stav/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'Vyhrané' }))
    await waitFor(() => expect(lastQuery(fake, '/v1/deals')).toMatchObject({ status: 'won', sort: '-expected_close_date' }))
  })

  it('firmy řadí podle názvu a hledání řazení zachová', async () => {
    const fake = fakeApi({ permissions: READER })
    renderApp(fake, '/accounts')
    await screen.findByRole('rowheader', { name: 'Firma 00' })
    await userEvent.click(screen.getByRole('columnheader', { name: /^Název/ }))
    await userEvent.click(screen.getByRole('columnheader', { name: /^Název/ }))
    await waitFor(() => expect(rowNames()[0]).toBe('Firma 59'))
    await userEvent.type(screen.getByRole('searchbox', { name: 'Hledat podle názvu nebo IČO' }), 'Firma 1{Enter}')
    await waitFor(() => expect(lastQuery(fake, '/v1/accounts')).toMatchObject({ q: 'Firma 1', sort: '-name' }))
    await waitFor(() => expect(rowNames()[0]).toBe('Firma 19'))
  })
})

describe('nedávno zobrazené (UX 5, ADR-125)', () => {
  it('hledání s prázdným výrazem ukáže naposledy otevřené záznamy a odhlášení je smaže', async () => {
    const fake = fakeApi({ permissions: READER })
    let loggedOut = false
    renderApp(fake, '/deals/30000000-0000-4000-8000-000000000001', () => {
      loggedOut = true
    })
    await screen.findByRole('heading', { name: 'Licence', level: 1 })
    await userEvent.click(screen.getByRole('link', { name: 'Firma 00' }))
    await screen.findByRole('heading', { name: 'Firma 00', level: 1 })
    await userEvent.keyboard('{Control>}k{/Control}')
    const dialog = await screen.findByRole('dialog', { name: 'Globální hledání' })
    const recent = await within(dialog).findByRole('group', { name: 'Nedávno zobrazené' })
    expect(
      within(recent)
        .getAllByRole('menuitem')
        .map((i) => i.textContent),
    ).toEqual(['Firma 00Firma', 'LicenceObchod'])
    expect(await axeViolations(dialog)).toEqual([])
    await userEvent.click(within(recent).getByRole('menuitem', { name: /Licence/ }))
    expect(await screen.findByRole('heading', { name: 'Licence', level: 1 })).toBeTruthy()

    await userEvent.click(screen.getByRole('button', { name: /profil uživatele/ }))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Odhlásit' }))
    expect(loggedOut).toBe(true)
    expect(Object.keys(sessionStorage).filter((k) => k.startsWith('crm.recent.'))).toEqual([])
    expect(Object.keys(localStorage).filter((k) => k.startsWith('crm.recent.'))).toEqual([])
  })
})

describe('sloupce seznamu (UX 5, ADR-121)', () => {
  it('volba přidá sloupec, změní pořadí, uloží se s pohledem a pohled je zase nastaví', async () => {
    const fake = fakeApi({ permissions: READER })
    const { container } = renderApp(fake, '/deals')
    await screen.findByRole('rowheader', { name: /Licence/ })
    const headers = () =>
      screen
        .getAllByRole('columnheader', { hidden: true })
        .slice(1)
        .map((h) => h.textContent?.replace(/[▲▼↕]/g, '').trim())
    expect(headers()).toEqual(['Název', 'Firma', 'Fáze', 'Částka', 'Předpokládané uzavření', 'Vlastník'])
    await userEvent.click(screen.getByRole('button', { name: 'Sloupce' }))
    const dialog = await screen.findByRole('dialog', { name: 'Sloupce seznamu' })
    expect(within(dialog).getByRole('checkbox', { name: 'Název' }).hasAttribute('disabled')).toBe(true)
    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'Pipeline' }))
    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'Firma' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Posunout sloupec Pipeline výš' }))
    expect(await axeViolations(dialog)).toEqual([])
    await userEvent.keyboard('{Escape}')
    expect(headers()).toEqual(['Název', 'Fáze', 'Částka', 'Předpokládané uzavření', 'Pipeline', 'Vlastník'])
    expect(within(screen.getByRole('rowheader', { name: /Licence/ }).closest('tr')!).getByText('Prodej')).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])

    // Uložený pohled nese sloupce a výchozí pohled je nemění.
    await userEvent.click(screen.getByRole('button', { name: 'Uložit pohled' }))
    const save = await screen.findByRole('dialog', { name: 'Uložit pohled' })
    await userEvent.type(within(save).getByRole('textbox', { name: /Název pohledu/ }), 'Moje sloupce')
    await userEvent.click(within(save).getByRole('button', { name: 'Uložit' }))
    await waitFor(() =>
      expect(fake.calls.find((c) => c.method === 'POST' && c.path === '/v1/views')?.body).toMatchObject({
        columns: ['name', 'stage_id', 'amount', 'expected_close_date', 'pipeline_id', 'owner_id'],
      }),
    )
    await userEvent.click(screen.getByRole('button', { name: 'Sloupce' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Obnovit výchozí sloupce' }))
    await userEvent.keyboard('{Escape}')
    expect(headers()).toEqual(['Název', 'Firma', 'Fáze', 'Částka', 'Předpokládané uzavření', 'Vlastník'])
  })
})
