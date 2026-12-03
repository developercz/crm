import { describe, expect, it } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import { fakeApi } from './fakeApi'
import { axeViolations } from './axe'

const WRITER = ['crm:accounts:read', 'crm:deals:read', 'crm:deals:write', 'crm:activities:read', 'crm:activities:write', 'crm:tasks:read', 'crm:tasks:write', 'crm:users:read']
const DEAL = '/deals/30000000-0000-4000-8000-000000000001'
const renderApp = (fake: ReturnType<typeof fakeApi>, path: string) => render(<App api={fake.api} logout={() => {}} initialPath={path} />)
const posts = (fake: ReturnType<typeof fakeApi>, path: string) => fake.calls.filter((c) => c.method === 'POST' && c.path === path)

describe('průběh a úkoly záznamu (UX 6)', () => {
  it('karta Průběh ukazuje úkoly obchodu a aktivity od nejnovější, e-mail jen s úryvkem', async () => {
    const fake = fakeApi({ permissions: WRITER })
    const { container } = renderApp(fake, DEAL)
    await userEvent.click(await screen.findByRole('tab', { name: 'Průběh' }))
    expect(await screen.findByText('Poslat upravenou nabídku')).toBeTruthy()
    expect(screen.getByText(/po termínu/)).toBeTruthy()
    expect(screen.queryByText('Ověřit IČO')).toBeNull()
    const items = within(screen.getByRole('region', { name: 'Aktivity' })).getAllByRole('listitem')
    expect(items.map((li) => li.querySelector('strong')?.textContent)).toEqual(['Úvodní hovor', 'Nabídka'])
    expect(within(items[1]!).getByText(/Microsoft 365/)).toBeTruthy()
    expect(fake.calls.find((c) => c.path === '/v1/tasks')!.query).toMatchObject({ status: 'open', deal_id: '30000000-0000-4000-8000-000000000001' })
    expect(await axeViolations(container)).toEqual([])
  })

  it('zápis hovoru s časem a navázáním na obchod', async () => {
    const fake = fakeApi({ permissions: WRITER })
    renderApp(fake, DEAL)
    await userEvent.click(await screen.findByRole('tab', { name: 'Průběh' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Zapsat hovor' }))
    const dialog = await screen.findByRole('dialog', { name: 'Hovor' })
    expect(await axeViolations(dialog)).toEqual([])
    await userEvent.type(within(dialog).getByRole('textbox', { name: 'Předmět' }), 'Domluva termínu')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uložit' }))
    expect(await screen.findByText('Domluva termínu')).toBeTruthy()
    const body = posts(fake, '/v1/activities')[0]!.body as { kind: string; occurred_at: string; deal_id: string; subject: string }
    expect(body).toMatchObject({ kind: 'call', deal_id: '30000000-0000-4000-8000-000000000001', subject: 'Domluva termínu' })
    expect(body.occurred_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/)
  })

  it('nový úkol obchodu a splnění zaškrtnutím s If-Match', async () => {
    const fake = fakeApi({ permissions: WRITER })
    renderApp(fake, DEAL)
    await userEvent.click(await screen.findByRole('tab', { name: 'Průběh' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Nový úkol' }))
    const dialog = await screen.findByRole('dialog', { name: 'Nový úkol' })
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Úkol/ }), 'Zavolat jednateli')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Založit úkol' }))
    expect(await screen.findByText('Zavolat jednateli')).toBeTruthy()
    expect(posts(fake, '/v1/tasks')[0]!.body).toMatchObject({ title: 'Zavolat jednateli', related: { deal_id: '30000000-0000-4000-8000-000000000001' } })

    await userEvent.click(screen.getByRole('checkbox', { name: 'Poslat upravenou nabídku' }))
    await waitFor(() => expect(screen.queryByText('Poslat upravenou nabídku')).toBeNull())
    const patch = fake.calls.find((c) => c.method === 'PATCH')!
    expect([patch.body, (patch.opts as { ifMatch: number }).ifMatch]).toEqual([{ status: 'done' }, 1])
  })

  it('Moje úkoly ukazují úkoly uživatele s odkazem na záznam', async () => {
    const fake = fakeApi({ permissions: WRITER })
    renderApp(fake, '/tasks')
    expect(await screen.findByRole('heading', { name: 'Úkoly', level: 1 })).toBeTruthy()
    expect(await screen.findByText('Ověřit IČO')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Obchod' }).getAttribute('href')).toBe(DEAL)
    expect(screen.getByRole('link', { name: 'Firma' }).getAttribute('href')).toBe('/accounts/10000000-0000-4000-8000-000000000000')
  })
})
