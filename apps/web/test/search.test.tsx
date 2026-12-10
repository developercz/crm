import { describe, expect, it } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import { fakeApi } from './fakeApi'
import { axeViolations } from './axe'

const renderApp = (fake: ReturnType<typeof fakeApi>) => render(<App api={fake.api} logout={() => {}} initialPath="/accounts" />)

describe('globální hledání (UX 4, ADR-112)', () => {
  it('Ctrl+K otevře hledání, výsledky jsou ve skupinách a Enter otevře záznam', async () => {
    const fake = fakeApi()
    renderApp(fake)
    await screen.findByRole('heading', { name: 'Firmy', level: 1 })
    await userEvent.keyboard('{Control>}k{/Control}')
    const dialog = await screen.findByRole('dialog', { name: 'Globální hledání' })
    expect(within(dialog).getByText('Zadejte aspoň 2 znaky.')).toBeTruthy()
    const input = within(dialog).getByRole('searchbox', { name: 'Hledat ve firmách, kontaktech, leadech a obchodech' })
    await userEvent.type(input, 'firma 0')
    const firms = await within(dialog).findByRole('group', { name: 'Firmy' })
    // Počet výsledků se oznámí čtečce (WCAG 4.1.3).
    await waitFor(() => expect(within(dialog).getAllByRole('status').map((x) => x.textContent).join(' ')).toMatch(/Nalezen[oy]? \d+ výsled/))
    expect(within(firms).getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['Firma 0012345678', 'Firma 01', 'Firma 02', 'Firma 03', 'Firma 04', 'Zobrazit všechny firmy'])
    // Kontakty zatím nemají stránku záznamu, proto se jejich skupina neukáže.
    expect(within(dialog).queryByRole('group', { name: 'Kontakty' })).toBeNull()
    expect(await axeViolations(dialog)).toEqual([])

    // První výsledek je vybraný hned, šipka posune výběr na další.
    await userEvent.keyboard('{ArrowDown}{Enter}')
    expect(await screen.findByRole('heading', { name: 'Firma 01', level: 1 })).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(fake.calls.filter((c) => c.path === '/v1/search').map((c) => c.query)).toEqual([{ q: 'firma 0' }])
  })

  it('zobrazení všech výsledků typu, prázdný výsledek a zavření klávesou Esc', async () => {
    const fake = fakeApi()
    renderApp(fake)
    await userEvent.click(await screen.findByRole('button', { name: 'Hledat' }))
    const dialog = await screen.findByRole('dialog', { name: 'Globální hledání' })
    await userEvent.type(within(dialog).getByRole('searchbox'), 'firma')
    await userEvent.click(await within(dialog).findByRole('menuitem', { name: 'Zobrazit všechny firmy' }))
    await waitFor(() => expect(within(dialog).getAllByRole('menuitem')).toHaveLength(50))
    expect(fake.calls.filter((c) => c.path === '/v1/search').at(-1)!.query).toEqual({ q: 'firma', type: 'account', limit: 50 })

    await userEvent.clear(within(dialog).getByRole('searchbox'))
    await userEvent.type(within(dialog).getByRole('searchbox'), 'xyz')
    expect(await within(dialog).findByText('Nic nenalezeno.')).toBeTruthy()
    await userEvent.keyboard('{Escape}{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })
})
