import { describe, expect, it } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import { fakeApi } from './fakeApi'
import { axeViolations } from './axe'
import { waiverAvailability } from '../src/features/settings/waiverRules'
import type { ErasureParticipant } from '../src/api/types'

// Oddělení povinností u prominutí potvrzení výmazu (ADR-257). Kdo klienta pozastavil, prominout nesmí, a pozastavení bez
// záznamu, kdo ho provedl, nedovolí prominout nikomu. Web tlačítko v takovém případě nenabídne a řekne proč.
const renderApp = (fake: ReturnType<typeof fakeApi>, path: string) => render(<App api={fake.api} logout={() => {}} initialPath={path} />)
const APPROVER = ['crm:privacy:approve', 'crm:contacts:read', 'crm:leads:read', 'crm:users:read']
const ME = '00000000-0000-4000-8000-000000000001'
const OTHER = '00000000-0000-4000-8000-000000000002'

async function openCompletedRequest() {
  await userEvent.click(await screen.findByRole('button', { name: /Stav/ }))
  await userEvent.click(await screen.findByRole('option', { name: 'Dokončené' }))
  await userEvent.click(await screen.findByRole('row', { name: /Eva Malová/ }))
  const detail = await screen.findByRole('article', { name: /Dokončená/ })
  return within(detail).getByRole('region', { name: 'Potvrzení výmazu v dalších aplikacích' })
}

describe('pravidlo prominutí podle toho, kdo klienta pozastavil', () => {
  const due = { status: 'due', client_status: 'suspended', suspended_by: [OTHER], suspended_by_unknown: false } as unknown as ErasureParticipant
  it('jiný schvalovatel smí, ten, kdo pozastavil, ani nikdo u neznámého pozastavení nesmí', () => {
    expect(waiverAvailability(due, ME, true)).toBe('allowed')
    expect(waiverAvailability(due, OTHER, true)).toBe('blocked_self')
    expect(waiverAvailability({ ...due, suspended_by: [OTHER, ME] }, ME, true)).toBe('blocked_self')
    expect(waiverAvailability({ ...due, suspended_by: [], suspended_by_unknown: true }, ME, true)).toBe('blocked_unknown')
  })
  it('mimo čekající potvrzení pozastaveného klienta a bez oprávnění se nic nenabízí', () => {
    expect(waiverAvailability(due, ME, false)).toBe('none')
    expect(waiverAvailability({ ...due, client_status: 'active' }, ME, true)).toBe('none')
    expect(waiverAvailability({ ...due, status: 'waived' }, OTHER, true)).toBe('none')
  })
})

describe('obrazovka žádosti o výmaz', () => {
  it('klientovi, kterého pozastavil přihlášený, a pozastavení bez záznamu tlačítko nenabídne s vysvětlením', async () => {
    const fake = fakeApi({ permissions: APPROVER })
    const { container } = renderApp(fake, '/settings/privacy')
    const table = await openCompletedRequest()
    const own = within(table).getByRole('row', { name: /Starý web/ })
    expect(within(own).queryByRole('button')).toBeNull()
    expect(own.textContent).toContain('Prominout nemůžete, klienta jste pozastavili vy.')
    const unknown = within(table).getByRole('row', { name: /Pobočkový systém/ })
    expect(within(unknown).queryByRole('button')).toBeNull()
    expect(unknown.textContent).toContain('chybí záznam, kdo ho provedl')
    // Klienta pozastaveného jiným uživatelem prominout jde.
    expect(within(within(table).getByRole('row', { name: /Archivní pokladna/ })).getByRole('button', { name: 'Prominout potvrzení klienta Archivní pokladna' })).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])
  })
})

describe('detail integračního klienta', () => {
  it('ukáže, kdo klienta pozastavil, a po pozastavení přihlášeného uživatele', async () => {
    const fake = fakeApi({ permissions: ['crm:integrations:manage', 'crm:settings:admin', 'crm:users:read', 'crm:accounts:read'] })
    const suspended = fake.integrations.clients.find((c) => c.status === 'suspended')!
    const view = renderApp(fake, `/settings/integrations/${suspended.id}`)
    expect(await screen.findByRole('heading', { name: suspended.name, level: 2 })).toBeTruthy()
    await waitFor(() => expect(screen.getByText('Pozastavil').nextElementSibling?.textContent).toMatch(/^Petr Svoboda, 26\. 12\. 2026/))
    expect(await axeViolations(view.container)).toEqual([])
    view.unmount()

    const active = fake.integrations.clients.find((c) => c.status === 'active')!
    renderApp(fake, `/settings/integrations/${active.id}`)
    expect(await screen.findByRole('heading', { name: active.name, level: 2 })).toBeTruthy()
    expect(screen.queryByText('Pozastavil')).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Pozastavit klienta' }))
    const dialog = await screen.findByRole('alertdialog')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Pozastavit klienta' }))
    await waitFor(() => expect(fake.integrations.clients.find((c) => c.id === active.id)!.suspended_by).toBe(ME))
    expect(await screen.findByText('Pozastavil')).toBeTruthy()
  })
})
