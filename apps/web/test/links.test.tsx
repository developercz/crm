import { describe, expect, it } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import { fakeApi } from './fakeApi'
import { axeViolations } from './axe'

const renderApp = (fake: ReturnType<typeof fakeApi>, path: string) => render(<App api={fake.api} logout={() => {}} initialPath={path} />)

describe('vazby na příbuzné záznamy (ADR-79)', () => {
  it('kontakt ukáže vazbu z deduplikace s odkazem, bez crm:dedupe:decide jen čtení', async () => {
    const fake = fakeApi({ permissions: ['crm:contacts:read', 'crm:users:read'] })
    const { container } = renderApp(fake, '/contacts/20000000-0000-4000-8000-000000000001')
    const section = await screen.findByRole('region', { name: 'Příbuzné záznamy' })
    const link = await within(section).findByRole('link', { name: 'Eva Malová' })
    expect(link.getAttribute('href')).toBe('/contacts/20000000-0000-4000-8000-000000000003')
    expect(within(section).getByText(/z deduplikace/)).toBeTruthy()
    expect(within(section).queryByRole('button')).toBeNull()
    expect(await axeViolations(container)).toEqual([])
  })

  it('firmu jde propojit s pobočkou a vazbu zrušit s důvodem', async () => {
    const fake = fakeApi({ permissions: ['crm:accounts:read', 'crm:dedupe:decide', 'crm:users:read'] })
    renderApp(fake, `/accounts/${fake.accounts[0]!.id}`)
    await userEvent.click(await screen.findByRole('tab', { name: 'Související' }))
    const section = await screen.findByRole('region', { name: 'Příbuzné záznamy' })
    await userEvent.click(within(section).getByRole('button', { name: 'Propojit záznam' }))
    const dialog = await screen.findByRole('dialog', { name: 'Propojit s příbuzným záznamem' })
    await userEvent.type(within(dialog).getByRole('combobox', { name: /Firma/ }), 'Firma 03')
    await userEvent.click(await screen.findByRole('option', { name: /Firma 03/ }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Propojit záznam' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(fake.calls.find((c) => c.method === 'POST' && c.path === '/v1/record-links')!.body).toEqual({ entity_type: 'account', record_ids: [fake.accounts[0]!.id, fake.accounts[3]!.id] })
    expect(await within(section).findByRole('link', { name: 'Firma 03' })).toBeTruthy()
    await userEvent.click(within(section).getByRole('button', { name: 'Zrušit vazbu' }))
    const remove = await screen.findByRole('dialog', { name: 'Zrušit vazbu' })
    await userEvent.type(within(remove).getByRole('textbox', { name: /Důvod změny/ }), 'Omyl')
    await userEvent.click(within(remove).getByRole('button', { name: 'Zrušit vazbu' }))
    await waitFor(() => expect(within(section).queryByRole('link', { name: 'Firma 03' })).toBeNull())
    const post = fake.calls.find((c) => c.path.endsWith('/remove'))!
    expect([post.body, (post.opts as { ifMatch: number }).ifMatch]).toEqual([{ reason: 'Omyl' }, 1])
  })

  it('vazbu s anonymizovaným záznamem jde zrušit jen s kódem důvodu, bez volného textu (ADR-171)', async () => {
    const fake = fakeApi({ permissions: ['crm:contacts:read', 'crm:dedupe:decide', 'crm:users:read'] })
    Object.assign(fake.contacts[2]!, { anonymized_at: '2026-12-01T10:00:00Z' })
    renderApp(fake, '/contacts/20000000-0000-4000-8000-000000000001')
    const section = await screen.findByRole('region', { name: 'Příbuzné záznamy' })
    await userEvent.click(await within(section).findByRole('button', { name: 'Zrušit vazbu' }))
    const remove = await screen.findByRole('dialog', { name: 'Zrušit vazbu' })
    expect(await within(remove).findByText(/Důvod textem nejde zapsat/)).toBeTruthy()
    expect(within(remove).queryByRole('textbox')).toBeNull()
    await userEvent.click(within(remove).getByRole('button', { name: /Kód důvodu/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'Vazba vznikla omylem' }))
    await userEvent.click(within(remove).getByRole('button', { name: 'Zrušit vazbu' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(fake.calls.find((c) => c.path.endsWith('/remove'))!.body).toEqual({ reason_code: 'created_by_mistake' })
  })

  it('stránka zamčeného kontaktu vazbu nepřidá, ale zrušit ji jde bez důvodu (ADR-171)', async () => {
    const fake = fakeApi({ permissions: ['crm:contacts:read', 'crm:contacts:write', 'crm:dedupe:decide', 'crm:users:read'] })
    Object.assign(fake.contacts[0]!, { erasure_pending: true })
    renderApp(fake, '/contacts/20000000-0000-4000-8000-000000000001')
    const section = await screen.findByRole('region', { name: 'Příbuzné záznamy' })
    expect(within(section).queryByRole('button', { name: 'Propojit záznam' })).toBeNull()
    await userEvent.click(await within(section).findByRole('button', { name: 'Zrušit vazbu' }))
    const remove = await screen.findByRole('dialog', { name: 'Zrušit vazbu' })
    expect(within(remove).queryByRole('textbox')).toBeNull()
    await userEvent.click(within(remove).getByRole('button', { name: 'Zrušit vazbu' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(fake.calls.find((c) => c.path.endsWith('/remove'))!.body).toEqual({})
  })

  it('běžnou vazbu bez kódu i textu zrušit nejde', async () => {
    const fake = fakeApi({ permissions: ['crm:contacts:read', 'crm:dedupe:decide', 'crm:users:read'] })
    renderApp(fake, '/contacts/20000000-0000-4000-8000-000000000001')
    const section = await screen.findByRole('region', { name: 'Příbuzné záznamy' })
    await userEvent.click(await within(section).findByRole('button', { name: 'Zrušit vazbu' }))
    const remove = await screen.findByRole('dialog', { name: 'Zrušit vazbu' })
    expect(within(remove).getByText('Vyberte kód důvodu, nebo důvod napište.')).toBeTruthy()
    expect((within(remove).getByRole('button', { name: 'Zrušit vazbu' }) as HTMLButtonElement).disabled).toBe(true)
  })
})
