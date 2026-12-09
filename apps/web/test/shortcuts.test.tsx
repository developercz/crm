import { afterEach, describe, expect, it } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import { fakeApi } from './fakeApi'
import { STORAGE_KEY } from '../src/features/shortcuts/shortcuts'

const PERMS = ['crm:accounts:read', 'crm:accounts:write', 'crm:deals:read', 'crm:leads:read', 'crm:processes:read', 'crm:users:read']
const renderApp = (path = '/accounts') => render(<App api={fakeApi({ permissions: PERMS }).api} logout={() => {}} initialPath={path} />)

afterEach(() => window.localStorage.removeItem(STORAGE_KEY))

describe('klávesové zkratky (UX 11)', () => {
  it('G potom O přejde na Obchody, G potom L na Leady', async () => {
    renderApp()
    await screen.findByRole('heading', { name: 'Firmy', level: 1 })
    await userEvent.keyboard('go')
    expect(await screen.findByRole('heading', { name: 'Obchody', level: 1 })).toBeTruthy()
    await userEvent.keyboard('gl')
    expect(await screen.findByRole('heading', { name: 'Leady', level: 1 })).toBeTruthy()
  })

  it('N otevře nový záznam, / zaměří hledání a v poli se písmena jen píšou', async () => {
    renderApp()
    await screen.findByRole('heading', { name: 'Firmy', level: 1 })
    await userEvent.keyboard('/')
    const search = screen.getByRole('searchbox', { name: 'Hledat podle názvu nebo IČO' })
    expect(document.activeElement).toBe(search)
    await userEvent.keyboard('nova')
    expect((search as HTMLInputElement).value).toBe('nova')
    expect(screen.queryByRole('dialog')).toBeNull()
    await userEvent.click(screen.getByRole('heading', { name: 'Firmy', level: 1 }))
    await userEvent.keyboard('n')
    expect(await screen.findByRole('dialog', { name: 'Nová firma' })).toBeTruthy()
  })

  it('E upraví otevřený záznam a Ctrl+S uloží formulář', async () => {
    const fake = fakeApi({ permissions: PERMS })
    render(<App api={fake.api} logout={() => {}} initialPath={`/accounts/${fake.accounts[2]!.id}`} />)
    await screen.findByRole('heading', { name: 'Firma 02', level: 1 })
    await userEvent.keyboard('e')
    const name = await screen.findByRole('textbox', { name: /Název/ })
    await userEvent.clear(name)
    await userEvent.type(name, 'Firma dvě')
    await userEvent.keyboard('{Control>}s{/Control}')
    expect(await screen.findByRole('heading', { name: 'Firma dvě', level: 1 })).toBeTruthy()
    expect(fake.calls.find((c) => c.method === 'PATCH')!.body).toEqual({ name: 'Firma dvě' })
  })

  it('? ukáže přehled a zkratky jdou vypnout', async () => {
    renderApp()
    await screen.findByRole('heading', { name: 'Firmy', level: 1 })
    await userEvent.keyboard('?')
    const dialog = await screen.findByRole('dialog', { name: 'Klávesové zkratky' })
    expect(within(dialog).getByText('Přejít na Ke zpracování')).toBeTruthy()
    await userEvent.click(within(dialog).getByRole('switch'))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Zavřít' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await userEvent.keyboard('n')
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
