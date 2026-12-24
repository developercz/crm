import { describe, expect, it } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import { fakeApi } from './fakeApi'
import { axeViolations } from './axe'

const ADMIN = ['crm:settings:admin', 'crm:users:read', 'crm:accounts:read']
const renderApp = (fake: ReturnType<typeof fakeApi>, path: string) => render(<App api={fake.api} logout={() => {}} initialPath={path} />)

// Pracovní kalendáře v nastavení a časové pásmo v profilu (ADR-178).
describe('pracovní kalendáře a časové pásmo (ADR-178)', () => {
  it('seznam kalendářů s rozšířením a kalendářem subjektu bez porušení přístupnosti', async () => {
    const { container } = renderApp(fakeApi({ permissions: ADMIN }), '/settings/calendars')
    expect(await screen.findByRole('heading', { name: 'Pracovní kalendáře', level: 2 })).toBeTruthy()
    const row = (await screen.findByRole('rowheader', { name: 'Německo, Bavorsko' })).closest('[role="row"]') as HTMLElement
    expect(within(row).getByText('Německo, celostátní svátky')).toBeTruthy()
    const cz = screen.getByRole('rowheader', { name: 'Česko' }).closest('[role="row"]') as HTMLElement
    expect(within(cz).getByText('Aktivní, používá ho právní subjekt')).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])
  })

  it('editor přidá svátek podle Velikonoc a uloží celý kalendář s If-Match', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    renderApp(fake, '/settings/calendars/c0000000-0000-4000-8000-000000000101')
    expect(await screen.findByRole('heading', { name: 'Kalendář Německo, Bavorsko', level: 2 })).toBeTruthy()
    // Náhled roku obsahuje zděděné i vlastní svátky.
    expect(await screen.findByText(/Den německé jednoty/)).toBeTruthy()
    expect(screen.getAllByText(/Boží tělo/).length).toBeGreaterThan(0)
    await userEvent.click(screen.getByRole('button', { name: 'Přidat svátek' }))
    const dialog = await screen.findByRole('dialog', { name: 'Přidat svátek' })
    await userEvent.type(within(dialog).getByRole('textbox', { name: 'Název svátku' }), 'Svatodušní pondělí')
    await userEvent.click(within(dialog).getByRole('button', { name: /Druh pravidla/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'Podle Velikonoc' }))
    const offset = within(dialog).getByRole('textbox', { name: 'Posun od velikonoční neděle ve dnech' })
    await userEvent.clear(offset)
    await userEvent.type(offset, '50')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Použít' }))
    expect(await screen.findByRole('rowheader', { name: 'Svatodušní pondělí' })).toBeTruthy()
    expect(screen.getByText('50 dní po velikonoční neděli')).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: 'Uložit' }))
    await waitFor(() => expect(fake.calls.some((c) => c.method === 'PUT' && c.path === '/v1/settings/calendars/c0000000-0000-4000-8000-000000000101')).toBe(true))
    const put = fake.calls.find((c) => c.method === 'PUT' && c.path.startsWith('/v1/settings/calendars/'))!
    expect(put.opts).toMatchObject({ ifMatch: 1 })
    expect((put.body as { holidays: unknown[]; extends_id: string; status: string }).holidays).toContainEqual({ name: 'Svatodušní pondělí', kind: 'easter', offset: 50 })
    expect(put.body).toMatchObject({ extends_id: 'c0000000-0000-4000-8000-000000000002', status: 'active', weekdays: [1, 2, 3, 4, 5] })
  })

  it('časové pásmo v profilu uloží pásmo bez změny jazyka', async () => {
    const fake = fakeApi()
    renderApp(fake, '/accounts')
    await userEvent.click(await screen.findByRole('button', { name: /profil uživatele/ }))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Časové pásmo' }))
    const dialog = await screen.findByRole('dialog', { name: 'Moje časové pásmo' })
    const box = await within(dialog).findByRole('combobox', { name: 'Časové pásmo' })
    expect((box as HTMLInputElement).value).toBe('Pásmo firmy (Europe/Prague)')
    await userEvent.clear(box)
    await userEvent.type(box, 'New_York')
    await userEvent.click(await screen.findByRole('option', { name: 'America/New_York' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uložit' }))
    await waitFor(() => expect(fake.calls.some((c) => c.method === 'PUT' && c.path === '/v1/users/me/preferences')).toBe(true))
    expect(fake.calls.find((c) => c.method === 'PUT' && c.path === '/v1/users/me/preferences')).toMatchObject({ body: { locale: 'cs-CZ', time_zone: 'America/New_York' }, opts: { ifMatch: 2 } })
  })
})
