import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import { fakeApi } from './fakeApi'
import { axeViolations } from './axe'
import { allowedEventTypes, canRetry, maskedUrl, nextStatuses, urlProblem } from '../src/features/settings/integrationRules'

const ADMIN = ['crm:integrations:manage', 'crm:settings:admin', 'crm:users:read', 'crm:accounts:read']
const renderApp = (fake: ReturnType<typeof fakeApi>, path: string) => render(<App api={fake.api} logout={() => {}} initialPath={path} />)

describe('pravidla obrazovky Integrace', () => {
  it('adresa odběru: https, port 443, bez přihlašovacích údajů, fragmentu a IP literálu', () => {
    expect(urlProblem('https://hooks.zapier.com/x')).toBeNull()
    expect(urlProblem('http://hooks.zapier.com/x')).toBe('scheme_not_https')
    expect(urlProblem('https://hooks.zapier.com:8443/x')).toBe('port_not_allowed')
    expect(urlProblem('https://a:b@hooks.zapier.com/x')).toBe('credentials_in_url')
    expect(urlProblem('https://hooks.zapier.com/x#a')).toBe('fragment_in_url')
    expect(urlProblem('https://10.0.0.1/x')).toBe('ip_literal')
    expect(urlProblem('https://[::1]/x')).toBe('ip_literal')
    expect(urlProblem('nic')).toBe('invalid_url')
  })
  it('typy jen s oprávněním klienta, opakování jen dead nebo doručené, stavy a maskovaná adresa', () => {
    const types = [{ type: 'a.x', version: 1, record_type: 'account' as const, permission: 'crm:accounts:read' }, { type: 'd.x', version: 1, record_type: 'deal' as const, permission: 'crm:deals:read' }]
    expect(allowedEventTypes(types, { permissions: ['crm:accounts:read'], erasure_participant: false }).map((t) => t.type)).toEqual(['a.x'])
    expect(canRetry({ status: 'dead' }, { status: 'active' })).toBe(true)
    expect(canRetry({ status: 'retrying' }, { status: 'active' })).toBe(false)
    expect(canRetry({ status: 'dead' }, { status: 'archived' })).toBe(false)
    expect(nextStatuses('suspended')).toEqual(['active', 'archived'])
    expect(nextStatuses('archived')).toEqual([])
    expect(maskedUrl('https://hooks.zapier.com/hooks/catch/123/tajny-token/?x=1')).toBe('hooks.zapier.com/hooks/catch…?…')
  })
})

describe('oddíl Integrace (ADR-214 až ADR-219)', () => {
  afterEach(() => cleanup())

  it('oddíl vidí jen správce integrací a s vypnutým modulem se skryje', async () => {
    renderApp(fakeApi({ permissions: ['crm:settings:admin', 'crm:users:read'] }), '/settings')
    const nav = await screen.findByRole('navigation', { name: 'Sekce nastavení' })
    expect(within(nav).queryByRole('link', { name: 'Integrace' })).toBeNull()
    cleanup()
    renderApp(fakeApi({ permissions: ADMIN, disabledModules: ['integrations'] }), '/settings')
    expect(within(await screen.findByRole('navigation', { name: 'Sekce nastavení' })).queryByRole('link', { name: 'Integrace' })).toBeNull()
    cleanup()
    renderApp(fakeApi({ permissions: ADMIN }), '/settings')
    expect(within(await screen.findByRole('navigation', { name: 'Sekce nastavení' })).getByRole('link', { name: 'Integrace' })).toBeTruthy()
  })

  it('registrace klienta jen s nabízenými oprávněními a přehled klientů', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    const { container } = renderApp(fake, '/settings/integrations')
    const table = await screen.findByRole('table', { name: 'Integrační klienti' })
    expect(within(table).getByText('Pozastavený')).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])
    expect(screen.queryByRole('checkbox', { name: 'crm:integrations:manage' })).toBeNull()
    expect(screen.queryByRole('checkbox', { name: 'crm:settings:admin' })).toBeNull()
    await userEvent.type(screen.getByRole('textbox', { name: /^Název/ }), 'Make – leady')
    await userEvent.type(screen.getByRole('textbox', { name: /Identifikátor klienta v Keycloaku/ }), 'make-leady')
    await userEvent.click(screen.getByRole('button', { name: /Vlastník/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'Petr Svoboda' }))
    await userEvent.click(screen.getByRole('checkbox', { name: 'crm:leads:write' }))
    await userEvent.click(screen.getByRole('button', { name: 'Registrovat klienta' }))
    expect(await screen.findByText('Klient Make – leady je registrovaný.')).toBeTruthy()
    const call = fake.calls.find((c) => c.method === 'POST' && c.path === '/v1/settings/integration-clients')!
    expect(call.body).toMatchObject({ name: 'Make – leady', keycloak_client_id: 'make-leady', permissions: ['crm:leads:write'], data_scope: 'own', owner_id: fake.OTHER })
    expect(await within(await screen.findByRole('table', { name: 'Integrační klienti' })).findByRole('link', { name: 'Make – leady' })).toBeTruthy()
  })

  it('detail klienta: úprava kvót, pozastavení, spotřeba a odběr s tajemstvím zobrazeným jednou', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    const id = fake.integrations.clients[0]!.id
    const { container } = renderApp(fake, `/settings/integrations/${id}`)
    expect(await screen.findByRole('heading', { name: 'Zapier – marketing', level: 2 })).toBeTruthy()
    expect(await screen.findByRole('table', { name: 'Spotřeba za posledních 7 dní' })).toBeTruthy()
    expect(await screen.findByRole('table', { name: 'Odběry webhooků' })).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])
    const burst = screen.getByRole('textbox', { name: 'Nárazová rezerva požadavků' })
    await userEvent.type(burst, '60')
    await userEvent.click(screen.getByRole('button', { name: 'Uložit' }))
    await waitFor(() => expect(fake.calls.some((c) => c.method === 'PATCH' && (c.body as { quota_burst?: number }).quota_burst === 60)).toBe(true))
    // Typy událostí jen s oprávněním klienta, obchody klient číst nesmí.
    expect(await screen.findByRole('checkbox', { name: 'account.created' })).toBeTruthy()
    expect(screen.queryByRole('checkbox', { name: 'deal.created' })).toBeNull()
    await userEvent.type(screen.getByRole('textbox', { name: /^Adresa příjemce/ }), 'http://hooks.zapier.com/x')
    await userEvent.click(screen.getByRole('checkbox', { name: 'contact.created' }))
    await userEvent.click(screen.getByRole('button', { name: 'Založit odběr' }))
    expect(await screen.findByText('Adresa musí používat https')).toBeTruthy()
    const url = screen.getByRole('textbox', { name: /^Adresa příjemce/ })
    await userEvent.clear(url)
    await userEvent.type(url, 'https://hooks.zapier.com/hooks/catch/9/novy/')
    await userEvent.click(screen.getByRole('button', { name: 'Založit odběr' }))
    const secret = (await screen.findByRole('textbox', { name: 'Tajemství odběru' })) as HTMLInputElement
    expect(secret.value).toMatch(/^whsec_/)
    expect(screen.getByText(/zobrazí jen teď/)).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])

    await userEvent.click(screen.getByRole('button', { name: 'Pozastavit klienta' }))
    const dialog = await screen.findByRole('alertdialog')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Pozastavit klienta' }))
    await waitFor(() => expect(fake.integrations.clients[0]!.status).toBe('suspended'))
  })

  it('detail odběru: historie doručení, opakování dead, ping, rotace tajemství a obnovení', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    const sub = fake.integrations.subs[1]!
    const { container } = renderApp(fake, `/settings/integrations/subscriptions/${sub.id}`)
    expect(await screen.findByRole('heading', { name: /^Odběr n8n\.firma\.cz/, level: 2 })).toBeTruthy()
    expect(screen.getByText(/doručení trvale selhávají/)).toBeTruthy()
    const table = await screen.findByRole('table', { name: 'Historie doručení' })
    expect(within(table).getByText('(timeout)', { exact: false })).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])
    await userEvent.click(screen.getByRole('button', { name: 'Obnovit odběr' }))
    await waitFor(() => expect(fake.integrations.subs[1]!.status).toBe('active'))
    cleanup()

    const first = fake.integrations.subs[0]!
    renderApp(fake, `/settings/integrations/subscriptions/${first.id}`)
    const t2 = await screen.findByRole('table', { name: 'Historie doručení' })
    const retry = within(t2).getAllByRole('button', { name: /^Doručit znovu account.created/ })
    expect(retry).toHaveLength(2)
    const deadRow = within(t2).getByText(/Nedoručeno/).closest('tr')!
    await userEvent.click(within(deadRow).getByRole('button'))
    await waitFor(() => expect(fake.calls.some((c) => c.method === 'POST' && c.path.endsWith('/retry'))).toBe(true))
    await userEvent.click(screen.getByRole('button', { name: 'Poslat testovací událost' }))
    expect(await screen.findByText('Testovací událost čeká na odeslání.')).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: 'Vyměnit tajemství' }))
    const dialog = await screen.findByRole('alertdialog')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Vyměnit tajemství' }))
    expect(((await screen.findByRole('textbox', { name: 'Tajemství odběru' })) as HTMLInputElement).value).toMatch(/^whsec_/)
  })

  it('politika povolených domén webhooků se upravuje jako seznam po řádcích', async () => {
    // Hodnoty se vkládají přes paste, protože každý stisk klávesy překresluje celou stránku politik a psaní po znacích
    // se v CI blížilo limitu 5 s. Test ověřuje normalizaci řádků, ne psaní po znacích.
    const fake = fakeApi({ permissions: ADMIN })
    const user = userEvent.setup()
    renderApp(fake, '/settings/policies')
    expect(await screen.findByRole('heading', { name: 'Povolené domény webhooků' })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Upravit' }))
    await user.click(screen.getByRole('textbox', { name: 'Povolené domény webhooků' }))
    await user.paste('Hooks.Zapier.com\n*.n8n.firma.cz\n\nhooks.zapier.com')
    await user.click(screen.getByRole('textbox', { name: /Důvod změny/ }))
    await user.paste('Make a n8n')
    await user.click(screen.getByRole('button', { name: 'Uložit' }))
    await waitFor(() => expect(fake.calls.some((c) => c.method === 'PATCH' && c.path === '/v1/settings/policies')).toBe(true))
    const patch = fake.calls.find((c) => c.method === 'PATCH' && c.path === '/v1/settings/policies')!
    expect(patch.body).toEqual({ values: { webhook_allowed_domains: ['hooks.zapier.com', '*.n8n.firma.cz'] }, reason: 'Make a n8n' })
  })
})
