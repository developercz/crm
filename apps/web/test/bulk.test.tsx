import { describe, expect, it } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import { fakeApi } from './fakeApi'

const renderApp = (fake: ReturnType<typeof fakeApi>, path = '/accounts') =>
  render(<App api={fake.api} logout={() => {}} initialPath={path} />)

describe('hromadné akce (UX 5)', () => {
  // Každá změna výběru překreslí všechny řádky tabulky (React Aria), v jsdom zhruba 100 ms na 50 řádků a jedno potvrzení.
  // Test hromadné akce stránkování nepotřebuje, proto pracuje s nejmenším počtem firem testovacího API a export a změna vlastníka jsou zvlášť.
  const ACCOUNTS = { permissions: ['crm:accounts:read', 'crm:accounts:write', 'crm:users:read'], accountCount: 8 }
  const selectTwo = async () => {
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Vybrat Firma 00' }))
    await userEvent.click(screen.getByRole('checkbox', { name: 'Vybrat Firma 01' }))
    const bar = screen.getByRole('toolbar', { name: 'Hromadné akce' })
    expect(within(bar).getByText('Vybrány 2 záznamy')).toBeTruthy()
    return bar
  }

  it('export vybraných firem do CSV se značkou UTF-8', async () => {
    const created: Blob[] = []
    URL.createObjectURL = (b: Blob) => (created.push(b), 'blob:x')
    URL.revokeObjectURL = () => {}
    renderApp(fakeApi(ACCOUNTS), '/accounts')
    const bar = await selectTwo()
    await userEvent.click(within(bar).getByRole('button', { name: 'Exportovat do CSV' }))
    // Blob.text() značku UTF-8 při dekódování zahodí, proto se ověřuje v bajtech.
    const bytes = new Uint8Array(await created[0]!.arrayBuffer())
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
    const lines = (await created[0]!.text()).split('\r\n')
    expect(lines[0]).toBe('Název;IČO;Vlastník;Stav')
    expect(lines.filter((l) => l.startsWith('Firma ')).map((l) => l.split(';')[0])).toEqual(['Firma 00', 'Firma 01'])
  })

  it('změna vlastníka vybraných firem po jednom s If-Match', async () => {
    const fake = fakeApi(ACCOUNTS)
    renderApp(fake, '/accounts')
    const bar = await selectTwo()
    await userEvent.click(within(bar).getByRole('button', { name: 'Změnit vlastníka' }))
    const dialog = await screen.findByRole('dialog', { name: 'Změnit vlastníka 2 záznamů' })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Změnit vlastníka' }))
    expect(await within(dialog).findByText('Změněny 2 záznamy.')).toBeTruthy()
    const patches = fake.calls.filter((c) => c.method === 'PATCH')
    expect(patches.map((c) => c.path)).toEqual(['/v1/accounts/10000000-0000-4000-8000-000000000000', '/v1/accounts/10000000-0000-4000-8000-000000000001'])
    expect(patches.map((c) => (c.opts as { ifMatch: number }).ifMatch)).toEqual([1, 1])
  })
})

describe('hromadné akce v dalších pohledech', () => {
  it('obchody: odmítnutý záznam se vypíše s důvodem, ostatní se změní', async () => {
    const fake = fakeApi({ permissions: ['crm:deals:read', 'crm:deals:write', 'crm:users:read'] })
    renderApp(fake, '/deals')
    await userEvent.click(await screen.findByRole('checkbox', { name: /^Vybrat Licence/ }))
    await userEvent.click(screen.getByRole('checkbox', { name: /^Vybrat Školení obchodníků/ }))
    fake.failNext.set(`PATCH /v1/deals/${fake.deals[0]!.id}`, fake.problem(412, 'precondition-failed', 'Záznam mezitím změnil někdo jiný'))
    await userEvent.click(within(screen.getByRole('toolbar', { name: 'Hromadné akce' })).getByRole('button', { name: 'Změnit vlastníka' }))
    const dialog = await screen.findByRole('dialog', { name: 'Změnit vlastníka 2 záznamů' })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Změnit vlastníka' }))
    expect(await within(dialog).findByText('Změněn 1 záznam.')).toBeTruthy()
    expect(within(dialog).getByText(/^Licence: Záznam mezitím změnil někdo jiný/)).toBeTruthy()
  })

  it('kontakty a leady mají výběr, bez oprávnění k zápisu jen export', async () => {
    renderApp(fakeApi({ permissions: ['crm:contacts:read', 'crm:leads:read', 'crm:users:read'] }), '/contacts')
    const boxes = await screen.findAllByRole('checkbox')
    await userEvent.click(boxes[1]!.closest('label')!)
    const bar = screen.getByRole('toolbar', { name: 'Hromadné akce' })
    expect(within(bar).queryByRole('button', { name: 'Změnit vlastníka' })).toBeNull()
    expect(within(bar).getByRole('button', { name: 'Exportovat do CSV' })).toBeTruthy()
  })
})
