import { describe, expect, it } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import { fakeApi } from './fakeApi'
import { axeViolations } from './axe'

const renderApp = (fake: ReturnType<typeof fakeApi>, path: string) => render(<App api={fake.api} logout={() => {}} initialPath={path} />)
const posts = (fake: ReturnType<typeof fakeApi>, part: string) => fake.calls.filter((c) => c.method === 'POST' && c.path.includes(part))

describe('žádosti o výmaz (UX 12, ADR-59, ADR-89)', () => {
  it('schvalovatel bez crm:settings:admin vidí v Nastavení jen Soukromí a kurzy měn a rozsah před rozhodnutím', async () => {
    const fake = fakeApi({ permissions: ['crm:privacy:approve', 'crm:contacts:read', 'crm:leads:read', 'crm:users:read'] })
    const { container } = renderApp(fake, '/settings')
    expect(await screen.findByRole('heading', { name: 'Soukromí', level: 2 })).toBeTruthy()
    const nav = screen.getByRole('navigation', { name: 'Sekce nastavení' })
    expect(within(nav).getAllByRole('link').map((l) => l.textContent)).toEqual(['Soukromí', 'Kurzy měn'])
    await userEvent.click(await screen.findByRole('row', { name: /Eva Malá/ }))
    const detail = await screen.findByRole('article', { name: /Žádost o výmaz: Ke schválení/ })
    expect(within(detail).getByText(/lead, ze kterého kontakt vznikl/)).toBeTruthy()
    expect(within(detail).getByText(/tiket GDPR-17/)).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])
    await userEvent.click(within(detail).getByRole('button', { name: 'Schválit výmaz' }))
    await waitFor(() => expect(posts(fake, '/decision')).toHaveLength(1))
    expect([posts(fake, '/decision')[0]!.body, (posts(fake, '/decision')[0]!.opts as { ifMatch: number }).ifMatch]).toEqual([{ decision: 'approve' }, 1])
  })

  it('selhaný výmaz ukáže průběh po modulech a jde opakovat, vlastní žádost nejde schválit', async () => {
    const fake = fakeApi({ permissions: ['crm:privacy:approve', 'crm:privacy:request', 'crm:leads:read', 'crm:users:read'] })
    renderApp(fake, '/settings/privacy')
    await userEvent.click(await screen.findByRole('button', { name: /Stav/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'Selhalo' }))
    await userEvent.click(await screen.findByRole('row', { name: /Ota Odmítnutý/ }))
    const detail = await screen.findByRole('article', { name: /Selhala/ })
    expect(within(detail).getByText(/Selhalo · timeout/)).toBeTruthy()
    expect(within(detail).getByText('candidates 2')).toBeTruthy()
    // Žádost podal přihlášený uživatel, schválit ji nesmí (ADR-59).
    expect(within(detail).queryByRole('button', { name: 'Schválit výmaz' })).toBeNull()
    await userEvent.click(within(detail).getByRole('button', { name: 'Opakovat výmaz' }))
    await waitFor(() => expect(posts(fake, '/retry')).toHaveLength(1))
    expect((posts(fake, '/retry')[0]!.opts as { ifMatch: number }).ifMatch).toBe(3)
  })

  it('žádost ze stránky kontaktu: kód důvodu, tiket a vybraný propojený záznam', async () => {
    const fake = fakeApi({ permissions: ['crm:privacy:request', 'crm:contacts:read', 'crm:users:read'] })
    renderApp(fake, '/contacts/20000000-0000-4000-8000-000000000001')
    await userEvent.click(await screen.findByRole('button', { name: 'Požádat o výmaz údajů' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Žádost o výmaz osobních údajů' })
    expect(await axeViolations(dialog)).toEqual([])
    await userEvent.click(within(dialog).getByRole('button', { name: /Důvod/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'Jiný důvod, podle tiketu' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Podat žádost' }))
    expect(posts(fake, '/v1/privacy/erasure-requests')).toHaveLength(0)
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Tiket/ }), 'GDPR-99')
    await userEvent.click(await within(dialog).findByRole('checkbox', { name: 'Eva Malová' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Podat žádost' }))
    expect(await screen.findByRole('heading', { name: 'Soukromí', level: 2 })).toBeTruthy()
    expect(posts(fake, '/v1/privacy/erasure-requests')[0]!.body).toEqual({
      subject_type: 'contact',
      subject_id: '20000000-0000-4000-8000-000000000001',
      reason_code: 'other',
      ticket_ref: 'GDPR-99',
      include_linked_ids: ['20000000-0000-4000-8000-000000000003'],
    })
  })
})

describe('fronta duplicit (ADR-68, ADR-82)', () => {
  it('shody s příchozími údaji, volba přeživšího a zamítnutí s If-Match', async () => {
    const fake = fakeApi({ permissions: ['crm:dedupe:decide', 'crm:contacts:read', 'crm:accounts:read', 'crm:users:read'] })
    const { container } = renderApp(fake, '/duplicates')
    const contact = await screen.findByRole('listitem', { name: /Možná duplicita kontaktu, shoda 92\s?%/ })
    expect(within(contact).getByText('eva.mala@firma.cz')).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])
    await userEvent.click(within(contact).getByRole('radio', { name: 'Nový záznam' }))
    await userEvent.click(within(contact).getByRole('button', { name: 'Sloučit' }))
    await waitFor(() => expect(screen.queryByRole('listitem', { name: /duplicita kontaktu/ })).toBeNull())
    const merge = posts(fake, '/v1/dedupe/candidates/1/decision')[0]!
    expect([merge.body, (merge.opts as { ifMatch: number }).ifMatch]).toEqual([{ decision: 'accept', survivor: 'record' }, 1])

    const account = screen.getByRole('listitem', { name: /Možná duplicita firmy/ })
    expect(within(account).queryByRole('radio')).toBeNull()
    await userEvent.click(within(account).getByRole('button', { name: 'Není to duplicita' }))
    expect(await screen.findByText(/Fronta je prázdná/)).toBeTruthy()
  })
})
