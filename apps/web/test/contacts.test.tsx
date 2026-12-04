import { describe, expect, it } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import { fakeApi } from './fakeApi'
import { axeViolations } from './axe'

const WRITER = ['crm:accounts:read', 'crm:contacts:read', 'crm:contacts:write', 'crm:users:read']
const renderApp = (fake: ReturnType<typeof fakeApi>, path: string) => render(<App api={fake.api} logout={() => {}} initialPath={path} />)
const EVA = '/contacts/20000000-0000-4000-8000-000000000001'
const LOCKED = '/contacts/20000000-0000-4000-8000-000000000002'

describe('kontakty (UX 6.2)', () => {
  it('pohled s hledáním v URL a založení kontaktu s telefonem v E.164', async () => {
    const fake = fakeApi({ permissions: WRITER })
    const { container } = renderApp(fake, '/contacts')
    expect(await screen.findByRole('rowheader', { name: 'Eva Malá' })).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])
    await userEvent.type(screen.getByRole('searchbox', { name: 'Hledat podle příjmení, e-mailu nebo telefonu' }), 'zám{Enter}')
    expect(await screen.findByRole('rowheader', { name: 'Karel Zámek' })).toBeTruthy()
    expect(screen.queryByRole('rowheader', { name: 'Eva Malá' })).toBeNull()

    await userEvent.click(screen.getByRole('button', { name: 'Nový kontakt' }))
    const dialog = await screen.findByRole('dialog', { name: 'Nový kontakt' })
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Příjmení/ }), 'Dvořák')
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Telefon/ }), '602 123 456')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Založit kontakt' }))
    expect(await within(dialog).findByText('Zadejte telefon s předvolbou, například +420 602 123 456')).toBeTruthy()
    await userEvent.clear(within(dialog).getByRole('textbox', { name: /Telefon/ }))
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Telefon/ }), '+420 602 123 456')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Založit kontakt' }))
    expect(await screen.findByRole('heading', { name: 'Dvořák', level: 1 })).toBeTruthy()
    expect(fake.calls.find((c) => c.method === 'POST' && c.path === '/v1/contacts')!.body).toEqual({ last_name: 'Dvořák', phone: '+420602123456', owner_id: fake.ME })
  })

  it('stránka kontaktu: firma v souhrnu, úprava pošle změny a prázdné pole jako null', async () => {
    const fake = fakeApi({ permissions: WRITER })
    const { container } = renderApp(fake, EVA)
    expect(await screen.findByRole('heading', { name: 'Eva Malá', level: 1 })).toBeTruthy()
    expect(await screen.findByRole('link', { name: 'Firma 00' })).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])
    await userEvent.click(screen.getByRole('button', { name: 'Upravit' }))
    await userEvent.clear(screen.getByRole('textbox', { name: /E-mail/ }))
    await userEvent.type(screen.getByRole('textbox', { name: /Telefon/ }), '+420 777 123 456')
    await userEvent.click(screen.getByRole('button', { name: 'Uložit' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Uložit' })).toBeNull())
    const patch = fake.calls.find((c) => c.method === 'PATCH')!
    expect([patch.body, (patch.opts as { ifMatch: number }).ifMatch]).toEqual([{ email: null, phone: '+420777123456' }, 1])
  })

  it('archivace s potvrzením', async () => {
    const fake = fakeApi({ permissions: WRITER })
    renderApp(fake, EVA)
    await userEvent.click(await screen.findByRole('button', { name: 'Archivovat' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Archivovat kontakt' })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Archivovat' }))
    expect(await screen.findByText('Archivovaný')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Upravit' })).toBeNull()
  })

  it('kontakt s běžící žádostí o výmaz je zamčený bez akcí', async () => {
    renderApp(fakeApi({ permissions: WRITER }), LOCKED)
    expect(await screen.findByText(/Na kontakt běží žádost o výmaz/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Upravit' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Archivovat' })).toBeNull()
  })
})

describe('firma a obchody kontaktu (ADR-120)', () => {
  it('seznam ukazuje firmu z account_name, stránka kontaktu obchody, kde je hlavním kontaktem', async () => {
    const fake = fakeApi({ permissions: ['crm:contacts:read', 'crm:deals:read', 'crm:accounts:read', 'crm:users:read'] })
    renderApp(fake, '/contacts')
    const row = (await screen.findByRole('rowheader', { name: 'Eva Malá' })).closest('tr')!
    expect(within(row).getByText('Firma 00')).toBeTruthy()
    // Firma se nečte po řádcích.
    expect(fake.calls.some((c) => c.path.startsWith('/v1/accounts/'))).toBe(false)
    await userEvent.click(within(row).getByRole('rowheader', { name: 'Eva Malá' }))
    const deals = await screen.findByRole('region', { name: 'Obchody' })
    expect(await within(deals).findByRole('rowheader', { name: 'Licence' })).toBeTruthy()
    expect(within(deals).getAllByRole('row')).toHaveLength(2)
    expect(fake.calls.find((c) => c.path === '/v1/deals')!.query).toMatchObject({ contact_id: '20000000-0000-4000-8000-000000000001' })
  })
})
