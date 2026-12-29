import { describe, expect, it } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import { fakeApi } from './fakeApi'
import { axeViolations } from './axe'
import { allowedEventTypes, participantProblem } from '../src/features/settings/integrationRules'
import { draftErrors, newDraft, toUpdate } from '../src/features/settings/customFieldRules'
import { formFields, readOnlyFields } from '../src/features/customFields/model'
import { fakeManagedFieldSeed } from './fakeCustomFields'
import { MARKETING_CLIENT_ID } from './fakeIntegrations'

// Změny CRM pro Marketing ve webu (ADR-232 až ADR-238): potvrzení výmazu účastníky, účastník výmazu v registru klientů,
// pole spravovaná integrací jen ke čtení, stav souhlasu z Marketingu, jazyk komunikace a směr aktivity.
const renderApp = (fake: ReturnType<typeof fakeApi>, path: string) => render(<App api={fake.api} logout={() => {}} initialPath={path} />)
const EVA = '/contacts/20000000-0000-4000-8000-000000000001'
const EVA_MALOVA = '/contacts/20000000-0000-4000-8000-000000000003'
const SALES = ['crm:contacts:read', 'crm:contacts:write', 'crm:accounts:read', 'crm:users:read', 'crm:activities:read', 'crm:activities:write']

describe('pravidla obrazovek', () => {
  it('účastník výmazu potřebuje oprávnění a události výmazu nabízí jen účastníkovi', () => {
    expect(participantProblem(true, ['crm:contacts:read'])).toBe('missing_permission')
    expect(participantProblem(true, ['crm:privacy:participate'])).toBeNull()
    expect(participantProblem(false, [])).toBeNull()
    const types = [
      { type: 'contact.created', version: 1, record_type: 'contact' as const, permission: 'crm:contacts:read' },
      { type: 'privacy.erasure_completed', version: 1, record_type: 'erasure_notice' as const, permission: 'crm:privacy:participate' },
    ]
    const perms = ['crm:contacts:read', 'crm:privacy:participate']
    expect(allowedEventTypes(types, { permissions: perms, erasure_participant: false }).map((t) => t.type)).toEqual(['contact.created'])
    expect(allowedEventTypes(types, { permissions: perms, erasure_participant: true }).map((t) => t.type)).toEqual(['contact.created', 'privacy.erasure_completed'])
  })

  it('pole spravované integrací: bez povinnosti a výchozí hodnoty, formulář ho jen ukáže', () => {
    const draft = { ...newDraft('contact'), key: 'skore', label: 'Skóre', type: 'number' as const, owner_client_id: MARKETING_CLIENT_ID, required: true, default_value: '1' }
    expect(draftErrors(draft, null).map((e) => e.key)).toEqual(['api.custom_fields.spravovane_nemuze_byt_povinne', 'api.custom_fields.spravovane_bez_vychozi_hodnoty'])
    const [managed] = fakeManagedFieldSeed('u', MARKETING_CLIENT_ID)
    expect(toUpdate({ ...newDraft('contact'), ...managed!, help_text: '', max_length: '', scale: '0', label_translations: managed!.label_translations, options: [], owner_client_id: null } as never, managed!)).toEqual({ owner_client_id: null })
    const fields = [{ ...managed!, writable: false }]
    expect(formFields(fields)).toEqual([])
    expect(readOnlyFields(fields).map((f) => f.key)).toEqual(['mk_skore'])
  })
})

describe('obrazovky', () => {
  it('žádost o výmaz ukáže potvrzení dalších aplikací a chybějící potvrzení po lhůtě', async () => {
    const fake = fakeApi({ permissions: ['crm:privacy:approve', 'crm:contacts:read', 'crm:leads:read', 'crm:users:read'] })
    const { container } = renderApp(fake, '/settings/privacy')
    await userEvent.click(await screen.findByRole('button', { name: /Stav/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'Dokončené' }))
    const row = await screen.findByRole('row', { name: /Eva Malová/ })
    expect(row.textContent).toContain('potvrzení po lhůtě')
    await userEvent.click(row)
    const detail = await screen.findByRole('article', { name: /Dokončená/ })
    const table = within(detail).getByRole('region', { name: 'Potvrzení výmazu v dalších aplikacích' })
    const rows = within(table).getAllByRole('row').map((r) => r.textContent)
    expect(rows).toEqual(expect.arrayContaining([expect.stringMatching(/^MarketingČeká na potvrzení · po lhůtě/), expect.stringMatching(/^E-shopPotvrzeno · /)]))
    expect(within(table).getByText(/customers 1.*orders 3/)).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])
  })

  it('registr klientů: účastník výmazu jen s oprávněním crm:privacy:participate', async () => {
    const fake = fakeApi({ permissions: ['crm:integrations:manage', 'crm:settings:admin', 'crm:users:read', 'crm:accounts:read'] })
    const { container } = renderApp(fake, '/settings/integrations')
    await screen.findByRole('table', { name: 'Integrační klienti' })
    await userEvent.type(screen.getByRole('textbox', { name: /^Název/ }), 'Marketing 2')
    await userEvent.type(screen.getByRole('textbox', { name: /Identifikátor klienta v Keycloaku/ }), 'marketing-2')
    await userEvent.click(screen.getByRole('button', { name: /Vlastník/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'Petr Svoboda' }))
    await userEvent.click(screen.getByRole('checkbox', { name: 'Účastník výmazu osobních údajů' }))
    expect(screen.getByRole('alert').textContent).toContain('crm:privacy:participate')
    expect((screen.getByRole('button', { name: 'Registrovat klienta' }) as HTMLButtonElement).disabled).toBe(true)
    await userEvent.click(screen.getByRole('checkbox', { name: 'crm:privacy:participate' }))
    expect(await axeViolations(container)).toEqual([])
    await userEvent.click(screen.getByRole('button', { name: 'Registrovat klienta' }))
    await waitFor(() => expect(fake.calls.some((c) => c.method === 'POST' && c.path === '/v1/settings/integration-clients')).toBe(true))
    expect(fake.calls.find((c) => c.method === 'POST' && c.path === '/v1/settings/integration-clients')!.body).toMatchObject({ permissions: ['crm:privacy:participate'], erasure_participant: true })
  })

  it('kontakt: souhlasy z Marketingu, skóre spravované integrací jen ke čtení a jazyk komunikace v úpravě', async () => {
    const fake = fakeApi({ permissions: SALES })
    const { container } = renderApp(fake, EVA)
    const consents = await screen.findByRole('region', { name: 'Souhlasy s marketingem' })
    expect(await within(consents).findByText('Novinky a pozvánky')).toBeTruthy()
    expect(within(consents).getByText(/Udělen/)).toBeTruthy()
    expect(within(consents).getByText(/Odvolán/)).toBeTruthy()
    expect(screen.getByText(/Skóre z Marketingu \(spravuje integrace\)/)).toBeTruthy()
    expect(screen.getByText(/čeština \(cs\)/)).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])
    await userEvent.click(screen.getByRole('button', { name: 'Upravit' }))
    // Formulář skóre ukáže jen jako text, ne vstup, a do zápisu ho nedá.
    expect(await screen.findByText('Hodnotu spravuje integrace, v CRM ji nejde změnit.')).toBeTruthy()
    expect(screen.queryByRole('textbox', { name: /Skóre z Marketingu/ })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: /Jazyk komunikace/ }))
    await userEvent.click(await screen.findByRole('option', { name: /\(de\)$/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Uložit' }))
    await waitFor(() => expect(fake.calls.some((c) => c.method === 'PATCH' && c.path === EVA.replace('/contacts', '/v1/contacts'))).toBe(true))
    const patch = fake.calls.find((c) => c.method === 'PATCH' && c.path === EVA.replace('/contacts', '/v1/contacts'))!
    expect(patch.body).toEqual({ preferred_locale: 'de' })
  })

  it('nedostupný Marketing je klidné sdělení a zbytek detailu funguje', async () => {
    const fake = fakeApi({ permissions: SALES })
    renderApp(fake, EVA_MALOVA)
    const consents = await screen.findByRole('region', { name: 'Souhlasy s marketingem' })
    expect(await within(consents).findByText('Stav souhlasu není dostupný.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Upravit' })).toBeTruthy()
  })

  it('hovor se směrem, poznámka bez směru', async () => {
    const fake = fakeApi({ permissions: SALES })
    renderApp(fake, EVA)
    await userEvent.click(await screen.findByRole('button', { name: /Zapsat hovor/ }))
    const dialog = await screen.findByRole('dialog')
    expect(await axeViolations(dialog)).toEqual([])
    await userEvent.click(within(dialog).getByRole('radio', { name: 'příchozí od kontaktu' }))
    await userEvent.type(within(dialog).getByRole('textbox', { name: 'Předmět' }), 'Zpětné volání')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uložit' }))
    await waitFor(() => expect(fake.calls.some((c) => c.method === 'POST' && c.path === '/v1/activities')).toBe(true))
    expect(fake.calls.find((c) => c.method === 'POST' && c.path === '/v1/activities')!.body).toMatchObject({ kind: 'call', direction: 'inbound', subject: 'Zpětné volání' })
    expect(await screen.findByText(/příchozí od kontaktu/)).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: /Přidat poznámku/ }))
    const note = await screen.findByRole('dialog')
    expect(within(note).queryByRole('radiogroup')).toBeNull()
  })
})
