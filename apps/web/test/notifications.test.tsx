import { describe, expect, it } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import { fakeApi } from './fakeApi'
import { axeViolations } from './axe'

const renderApp = (fake: ReturnType<typeof fakeApi>, path: string) => render(<App api={fake.api} logout={() => {}} initialPath={path} />)

describe('upozornění (UX 10, ADR-122)', () => {
  it('zvonek ukáže počet nepřečtených, otevření označí přečtené a vede na záznam', async () => {
    const fake = fakeApi({ permissions: ['crm:accounts:read', 'crm:deals:read', 'crm:users:read'] })
    renderApp(fake, '/accounts')
    const bell = await screen.findByRole('button', { name: 'Upozornění, 1 nepřečtené' })
    await userEvent.click(bell)
    const dialog = await screen.findByRole('dialog', { name: 'Upozornění' })
    expect(await axeViolations(dialog)).toEqual([])
    expect(within(dialog).getByRole('button', { name: /Čeká na vás schválení slevy, úroveň 1/ })).toBeTruthy()
    // Zneplatnění schválení dostává vlastník obchodu, Jana vlastní Rozšíření úložiště.
    await userEvent.click(within(dialog).getByRole('button', { name: /Schválení slevy u vašeho obchodu bylo zneplatněno/ }))
    expect(await screen.findByRole('heading', { name: 'Rozšíření úložiště', level: 1 })).toBeTruthy()
    // Přečtené upozornění se znovu neoznačuje.
    expect(fake.calls.some((c) => c.path.endsWith('/read'))).toBe(false)
  })

  it('označení všech jako přečtených vynuluje počet', async () => {
    const fake = fakeApi({ permissions: ['crm:accounts:read', 'crm:users:read'] })
    renderApp(fake, '/accounts')
    await userEvent.click(await screen.findByRole('button', { name: 'Upozornění, 1 nepřečtené' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Označit vše jako přečtené' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Upozornění', hidden: true })).toBeTruthy())
    expect(fake.calls.some((c) => c.path === '/v1/notifications/read-all')).toBe(true)
  })
})

describe('nový držitel citlivého oprávnění (ADR-165)', () => {
  const OTHER = '00000000-0000-4000-8000-000000000002'
  const granted = { id: '99000000-0000-4000-8000-000000000010', kind: 'sensitive_access_granted' as const, entity_type: 'user' as const, entity_id: OTHER, details: {}, created_at: '2026-12-04T07:00:00Z', read_at: null }

  it('upozornění ukáže jméno podle seznamu uživatelů a vede do auditu změn citlivých oprávnění uživatele', async () => {
    const fake = fakeApi({ permissions: ['crm:accounts:read', 'crm:users:read', 'crm:audit:read', 'crm:settings:admin'], notifications: [granted] })
    renderApp(fake, '/accounts')
    await userEvent.click(await screen.findByRole('button', { name: 'Upozornění, 2 nepřečtená' }))
    const dialog = await screen.findByRole('dialog', { name: 'Upozornění' })
    const item = await within(dialog).findByRole('button', { name: /Uživatel Petr Svoboda získal citlivé oprávnění, ověřte schválení/ })
    expect(await axeViolations(dialog)).toEqual([])
    await userEvent.click(item)
    expect(await screen.findByRole('heading', { name: 'Audit', level: 2 })).toBeTruthy()
    expect((screen.getByRole('textbox', { name: 'Akce' }) as HTMLInputElement).value).toBe('user.sensitive_access_changed')
    await waitFor(() => expect(fake.calls.filter((c) => c.path === '/v1/audit').at(-1)!.query).toMatchObject({ entity_type: 'user', entity_id: OTHER, action: 'user.sensitive_access_changed' }))
    const row = (await screen.findByText('user.sensitive_access_changed', { selector: 'code' })).closest('tr')!
    expect(within(row).getByText('crm:audit:read')).toBeTruthy()
    expect(screen.queryByText('deal.reopened')).toBeNull()
    await waitFor(() => expect(fake.calls.some((c) => c.path === `/v1/notifications/${granted.id}/read`)).toBe(true))
  })

  it('bez oprávnění číst uživatele upozornění jméno neukáže', async () => {
    const fake = fakeApi({ permissions: ['crm:accounts:read', 'crm:settings:admin'], notifications: [granted] })
    renderApp(fake, '/accounts')
    await userEvent.click(await screen.findByRole('button', { name: 'Upozornění, 2 nepřečtená' }))
    const dialog = await screen.findByRole('dialog', { name: 'Upozornění' })
    expect(await within(dialog).findByRole('button', { name: /^Uživatel získal citlivé oprávnění, ověřte schválení/ })).toBeTruthy()
    expect(within(dialog).queryByText(/Petr Svoboda/)).toBeNull()
  })
})
