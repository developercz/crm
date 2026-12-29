import { describe, expect, it } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import { fakeApi } from './fakeApi'
import { axeViolations } from './axe'
import { PERMISSIONS, ROLE_PERMISSIONS } from '../src/api/catalog'
import { localeMappingErrors, toDraft, toWrite } from '../src/features/settings/importRules'
import { managedByIntegration } from '../src/features/settings/ConversionMappingPage'
import { MARKETING_CLIENT_ID } from './fakeIntegrations'
import type { CustomField, ImportMapping } from '../src/api/types'

// Navazující úpravy po MK1 (ADR-250 až ADR-254): prominutí potvrzení výmazu pozastaveného klienta, upozornění adminů na
// chybějící potvrzení, oprávnění jen pro integrační klienty, jazyk komunikace v importu a mapování konverze bez polí
// spravovaných integrací.
const renderApp = (fake: ReturnType<typeof fakeApi>, path: string) => render(<App api={fake.api} logout={() => {}} initialPath={path} />)
const APPROVER = ['crm:privacy:approve', 'crm:contacts:read', 'crm:leads:read', 'crm:users:read']

async function openCompletedRequest() {
  await userEvent.click(await screen.findByRole('button', { name: /Stav/ }))
  await userEvent.click(await screen.findByRole('option', { name: 'Dokončené' }))
  await userEvent.click(await screen.findByRole('row', { name: /Eva Malová/ }))
  const detail = await screen.findByRole('article', { name: /Dokončená/ })
  return within(detail).getByRole('region', { name: 'Potvrzení výmazu v dalších aplikacích' })
}

describe('pravidla obrazovek', () => {
  it('oprávnění jen pro integrační klienty správa rolí nenabízí', () => {
    expect(PERMISSIONS.find((p) => p.name === 'crm:privacy:participate')).toMatchObject({ clientOnly: true, roles: [] })
    expect(ROLE_PERMISSIONS.map((p) => p.name)).not.toContain('crm:privacy:participate')
    expect(ROLE_PERMISSIONS.length).toBe(PERMISSIONS.length - 1)
  })

  it('mapování jazyka: prázdná vlastnost je null, chyby se stejnými cestami jako API', () => {
    const mapping = { source: 'hubspot', version: 1, deal_stages: [], lead_stages: [], owners: [], ico_property: null, custom_fields: [], preferred_locale: { contacts: { source_property: 'hs_language', value_map: [{ source_value: 'English', locale: 'en' }] }, leads: null }, changed_by: null, changed_at: null } as ImportMapping
    const draft = toDraft(mapping)
    expect(toWrite(draft).preferred_locale).toEqual({ contacts: { source_property: 'hs_language', value_map: [{ source_value: 'English', locale: 'en' }] }, leads: null })
    const bad = { ...draft, locale: { contacts: { property: 'hs language', valueMap: [{ source: 'English', locale: 'english' }, { source: 'English', locale: 'en' }, { source: '', locale: '' }] }, leads: { property: '', valueMap: [] } } }
    expect([...localeMappingErrors(bad).keys()].sort()).toEqual(['preferred_locale.contacts.source_property', 'preferred_locale.contacts.value_map[0].locale', 'preferred_locale.contacts.value_map[1].source_value'])
    // Neúplný řádek mapy se neukládá.
    expect(toWrite({ ...draft, locale: { ...draft.locale, contacts: { property: 'hs_language', valueMap: [{ source: '', locale: 'cs' }] } } }).preferred_locale?.contacts).toEqual({ source_property: 'hs_language' })
  })

  it('pole spravované integrací pozná podle owner_client_id', () => {
    expect(managedByIntegration({ owner_client_id: MARKETING_CLIENT_ID } as CustomField)).toBe(true)
    expect(managedByIntegration({ owner_client_id: null } as CustomField)).toBe(false)
    expect(managedByIntegration(undefined)).toBe(false)
  })
})

describe('prominutí potvrzení výmazu (ADR-250)', () => {
  it('schvalovatel promine potvrzení pozastaveného klienta s kódem důvodu, aktivnímu klientovi akci nenabídne', async () => {
    const fake = fakeApi({ permissions: APPROVER })
    const { container } = renderApp(fake, '/settings/privacy')
    const table = await openCompletedRequest()
    const old = within(table).getByRole('row', { name: /Archivní pokladna/ })
    expect(old.textContent).toContain('pozastavený klient')
    expect(within(within(table).getByRole('row', { name: /^Marketing/ })).queryByRole('button')).toBeNull()
    await userEvent.click(within(old).getByRole('button', { name: 'Prominout potvrzení klienta Archivní pokladna' }))
    const form = await screen.findByRole('form', { name: 'Prominutí potvrzení výmazu klientem Archivní pokladna' })
    expect(await axeViolations(container)).toEqual([])
    // Bez důvodu odeslat nejde, volný text formulář nemá.
    expect(within(form).getByRole('button', { name: 'Prominout potvrzení' }).hasAttribute('disabled')).toBe(true)
    expect(within(form).queryByRole('textbox')).toBeNull()
    await userEvent.click(within(form).getByRole('button', { name: /Důvod prominutí/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'Klient je vyřazený a jeho data byla zničena' }))
    await userEvent.click(within(form).getByRole('button', { name: 'Prominout potvrzení' }))
    await waitFor(() => expect(fake.calls.some((c) => c.method === 'POST' && c.path.endsWith('/waiver'))).toBe(true))
    const call = fake.calls.find((c) => c.method === 'POST' && c.path.endsWith('/waiver'))!
    expect(call.path).toBe('/v1/privacy/erasure-requests/96000000-0000-4000-8000-000000000003/participants/1a7e0000-0000-4000-8000-0000000000cc/waiver')
    expect(call.body).toEqual({ reason_code: 'client_retired_data_destroyed' })
    expect((call.opts as { idempotencyKey?: string }).idempotencyKey).toBeTruthy()
    await waitFor(() => expect(within(table).getByRole('row', { name: /Archivní pokladna/ }).textContent).toMatch(/Prominuto: klient vyřazen a data zničena/))
    expect(within(within(table).getByRole('row', { name: /Archivní pokladna/ })).queryByRole('button')).toBeNull()
    expect(await axeViolations(container)).toEqual([])
  })

  it('bez crm:privacy:approve prominout nejde', async () => {
    renderApp(fakeApi({ permissions: ['crm:privacy:request', 'crm:contacts:read', 'crm:leads:read', 'crm:users:read'] }), '/settings/privacy')
    const table = await openCompletedRequest()
    expect(within(table).queryByRole('button', { name: /Prominout/ })).toBeNull()
  })
})

describe('upozornění a role (ADR-251, ADR-252)', () => {
  it('upozornění na chybějící potvrzení výmazu vede na žádosti o výmaz', async () => {
    const fake = fakeApi({ permissions: ['crm:settings:admin', 'crm:privacy:approve', 'crm:accounts:read', 'crm:users:read', 'crm:contacts:read', 'crm:leads:read'] })
    renderApp(fake, '/accounts')
    await userEvent.click(await screen.findByRole('button', { name: /^Upozornění/ }))
    const dialog = await screen.findByRole('dialog', { name: 'Upozornění' })
    await userEvent.click(within(dialog).getByRole('button', { name: /Integrace nepotvrdila výmaz osobních údajů ve lhůtě/ }))
    expect(await screen.findByRole('heading', { name: 'Soukromí', level: 2 })).toBeTruthy()
  })

  it('správa rolí oprávnění účasti integrace na výmazu nenabízí', async () => {
    renderApp(fakeApi({ permissions: ['crm:settings:admin', 'crm:users:read', 'crm:accounts:read'] }), '/settings/roles')
    // Matice rolí ani editor role oprávnění neukáže.
    expect(await screen.findByRole('region', { name: 'Oprávnění rolí' })).toBeTruthy()
    expect(screen.queryByText('crm:privacy:participate')).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Upravit roli Admin' }))
    expect((await screen.findAllByRole('checkbox')).length).toBeGreaterThan(0)
    expect(screen.queryByRole('checkbox', { name: /Účast integrace na výmazu/ })).toBeNull()
  })
})

describe('jazyk komunikace v importu (ADR-253)', () => {
  it('výchozí vlastnost hs_language, mapa hodnot a kontrola kódu před uložením', async () => {
    const fake = fakeApi({ permissions: ['crm:settings:admin', 'crm:users:read', 'crm:accounts:read'] })
    const { container } = renderApp(fake, '/settings/import/sources/hubspot')
    const section = await screen.findByRole('region', { name: 'Jazyk komunikace' })
    const contacts = within(section).getByRole('group', { name: 'Kontakty' })
    expect((within(contacts).getByRole('textbox', { name: /Vlastnost s jazykem/ }) as HTMLInputElement).value).toBe('hs_language')
    await userEvent.click(within(contacts).getByRole('button', { name: 'Přidat hodnotu' }))
    await userEvent.type(within(contacts).getByRole('textbox', { name: 'Hodnota ve zdroji 1' }), 'English')
    await userEvent.type(within(contacts).getByRole('textbox', { name: 'Kód jazyka 1' }), 'english')
    expect(await within(contacts).findByText('Kód jazyka zadejte ve tvaru cs nebo en-GB.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Uložit mapování' }).hasAttribute('disabled')).toBe(true)
    await userEvent.clear(within(contacts).getByRole('textbox', { name: 'Kód jazyka 1' }))
    await userEvent.type(within(contacts).getByRole('textbox', { name: 'Kód jazyka 1' }), 'en')
    // Leady bez vlastnosti jazyk nepřevádí.
    await userEvent.clear(within(within(section).getByRole('group', { name: 'Leady' })).getByRole('textbox', { name: /Vlastnost s jazykem/ }))
    expect(await axeViolations(container)).toEqual([])
    await userEvent.click(screen.getByRole('button', { name: 'Uložit mapování' }))
    await waitFor(() => expect(fake.calls.some((c) => c.method === 'PUT' && c.path === '/v1/import/sources/hubspot/mapping')).toBe(true))
    const put = fake.calls.find((c) => c.method === 'PUT' && c.path === '/v1/import/sources/hubspot/mapping')!
    expect((put.body as { preferred_locale: unknown }).preferred_locale).toEqual({ contacts: { source_property: 'hs_language', value_map: [{ source_value: 'English', locale: 'en' }] }, leads: null })
  })
})

describe('mapování konverze bez polí spravovaných integrací (ADR-254)', () => {
  it('pole spravované integrací editor nenabízí jako zdroj ani cíl', async () => {
    const fake = fakeApi({ permissions: ['crm:settings:fields', 'crm:settings:admin', 'crm:users:read', 'crm:accounts:read'] })
    const create = async (body: object) => fake.api.post('/v1/settings/custom-fields', body, { idempotencyKey: crypto.randomUUID() })
    await create({ entity: 'lead', key: 'lead_skore', type: 'number', label: 'Skóre leadu z integrace', scale: 0, owner_client_id: MARKETING_CLIENT_ID })
    await create({ entity: 'lead', key: 'lead_cislo', type: 'number', label: 'Číslo leadu', scale: 0 })
    await create({ entity: 'contact', key: 'kontakt_cislo', type: 'number', label: 'Číslo kontaktu', scale: 0 })
    const { container } = renderApp(fake, '/settings/lead-conversion')
    await userEvent.click(await screen.findByRole('button', { name: 'Přidat přenos' }))
    await userEvent.click(screen.getByRole('button', { name: /Pole leadu, přenos 1/ }))
    const leadOptions = (await screen.findAllByRole('option')).map((o) => o.textContent)
    expect(leadOptions).toContain('Číslo leadu')
    expect(leadOptions).not.toContain('Skóre leadu z integrace')
    await userEvent.click(screen.getByRole('option', { name: 'Číslo leadu' }))
    await userEvent.click(screen.getByRole('button', { name: /Kam, přenos 1/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'Kontakt' }))
    await userEvent.click(screen.getByRole('button', { name: /Cílové pole, přenos 1/ }))
    const targetOptions = (await screen.findAllByRole('option')).map((o) => o.textContent)
    expect(targetOptions).toContain('Číslo kontaktu')
    expect(targetOptions).not.toContain('Skóre z Marketingu')
    await userEvent.click(screen.getByRole('option', { name: 'Číslo kontaktu' }))
    expect(await axeViolations(container)).toEqual([])
  })
})
