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
    expect(within(dialog).getByRole('button', { name: /Čeká na vás schválení slevy, úroveň 2/ })).toBeTruthy()
    await userEvent.click(within(dialog).getByRole('button', { name: /Schválení slevy u vašeho obchodu bylo zneplatněno/ }))
    expect(await screen.findByRole('heading', { name: 'Licence', level: 1 })).toBeTruthy()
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
