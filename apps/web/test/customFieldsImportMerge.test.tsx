import { describe, expect, it } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import { fakeApi } from './fakeApi'
import { axeViolations } from './axe'
import { customChoices } from '../src/features/dedupe/DuplicatesPage'
import { editorOperators } from '../src/features/settings/ruleEditorModel'

const renderApp = (fake: ReturnType<typeof fakeApi>, path: string) => render(<App api={fake.api} logout={() => {}} initialPath={path} />)
const IMPORT_ADMIN = ['crm:settings:admin', 'crm:users:read', 'crm:accounts:read', 'crm:contacts:read', 'crm:leads:read', 'crm:deals:read']
const RULES_ADMIN = ['crm:settings:fields', 'crm:settings:admin', 'crm:users:read', 'crm:accounts:read', 'crm:contacts:read', 'crm:leads:read', 'crm:deals:read']
const ACCOUNT = '/accounts/10000000-0000-4000-8000-000000000000'

async function choose(name: string | RegExp, option: string | RegExp, scope: HTMLElement = document.body) {
  await userEvent.click(within(scope).getByRole('button', { name }))
  await userEvent.click(await screen.findByRole('option', { name: option }))
}

describe('pravidla obrazovek P5 a P6', () => {
  it('volba hodnot při sloučení se převede na survivor a merged podle zvoleného přeživšího (ADR-205)', () => {
    expect(customChoices({}, 'candidate')).toEqual({})
    expect(customChoices({ obor: 'record', web: 'candidate' }, 'candidate')).toEqual({ custom_fields: { obor: 'merged', web: 'survivor' } })
    expect(customChoices({ obor: 'record' }, 'record')).toEqual({ custom_fields: { obor: 'survivor' } })
  })

  it('odkaz se známým druhem záznamu nabídne porovnání s hodnotou, bez druhu jen prázdné a vyplněné (ADR-209)', () => {
    expect(editorOperators({ type: 'ref', ref: 'stage' })).toContain('eq')
    expect(editorOperators({ type: 'ref' })).not.toContain('eq')
  })
})

describe('mapování vlastních polí v importu a přehled porušení (ADR-204)', () => {
  it('uložené mapování ukáže s mapou hodnot, nové mapování se uloží v tvaru API', async () => {
    const fake = fakeApi({ permissions: IMPORT_ADMIN })
    const { container } = renderApp(fake, '/settings/import/sources/hubspot')
    const section = (await screen.findByRole('heading', { name: 'Vlastní pole', level: 3 })).closest('section')!
    expect(within(section).getByRole('button', { name: /Vlastnost ve zdroji, mapování 1/ }).textContent).toContain('Odvětví (industry)')
    expect(within(section).getByRole('button', { name: /Vlastní pole v CRM, mapování 1/ }).textContent).toContain('Obor')
    expect(within(section).getByRole('button', { name: /Volba v CRM pro hodnotu Technologie/ }).textContent).toContain('IT a telekomunikace')
    expect(within(section).getByRole('button', { name: /Volba v CRM pro hodnotu Maloobchod/ }).textContent).toContain('Volba se stejným kódem')
    expect(await axeViolations(container)).toEqual([])
    await userEvent.click(within(section).getByRole('button', { name: 'Přidat mapování vlastního pole' }))
    await choose(/Druh záznamu, mapování 2/, 'Kontakty', section)
    await choose(/Vlastnost ve zdroji, mapování 2/, 'Datum narození (date_of_birth)', section)
    await choose(/Vlastní pole v CRM, mapování 2/, 'Datum narození', section)
    expect(within(section).getByText(/Pole nese osobní údaj/)).toBeTruthy()
    await choose(/Volba v CRM pro hodnotu Maloobchod/, 'Energetika', section)
    await userEvent.click(screen.getByRole('button', { name: 'Uložit mapování' }))
    await waitFor(() => expect(fake.calls.some((c) => c.method === 'PUT' && c.path === '/v1/import/sources/hubspot/mapping')).toBe(true))
    const put = fake.calls.find((c) => c.method === 'PUT' && c.path === '/v1/import/sources/hubspot/mapping')!
    expect((put.body as { custom_fields: unknown[] }).custom_fields).toEqual([
      { object: 'accounts', source_property: 'industry', field_key: 'obor', value_map: [{ source_value: 'TECHNOLOGY', code: 'it' }, { source_value: 'ENERGY', code: 'energetika' }, { source_value: 'RETAIL', code: 'energetika' }] },
      { object: 'contacts', source_property: 'date_of_birth', field_key: 'datum_narozeni' },
    ])
  })

  it('stejné cílové pole dvakrát editor neuloží', async () => {
    const fake = fakeApi({ permissions: IMPORT_ADMIN })
    renderApp(fake, '/settings/import/sources/hubspot')
    const section = (await screen.findByRole('heading', { name: 'Vlastní pole', level: 3 })).closest('section')!
    await userEvent.click(within(section).getByRole('button', { name: 'Přidat mapování vlastního pole' }))
    await choose(/Vlastnost ve zdroji, mapování 2/, 'Počet zaměstnanců (numberofemployees)', section)
    await choose(/Vlastní pole v CRM, mapování 2/, 'Obor', section)
    expect(await within(section).findByText('Toto pole už plní jiná vlastnost')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Uložit mapování' }).hasAttribute('disabled')).toBe(true)
  })

  it('zkušební běh ukáže přehled porušení pravidel jen s názvy a počty', async () => {
    const fake = fakeApi({ permissions: IMPORT_ADMIN })
    const { container } = renderApp(fake, `/settings/import/runs/${fake.imports.runId(1)}`)
    expect(await screen.findByRole('heading', { name: 'Porušení validačních pravidel' })).toBeTruthy()
    const table = screen.getByRole('table', { name: 'Porušení validačních pravidel' })
    expect(within(table).getByRole('rowheader', { name: 'Firma s oborem' }).closest('tr')!.textContent).toContain('14')
    expect(within(table).getByRole('rowheader', { name: 'Pravidlo už neexistuje' }).closest('tr')!.textContent).toContain('Obchody')
    expect(await axeViolations(container)).toEqual([])
  })
})

describe('výběr záznamu v editoru validačních pravidel (ADR-209)', () => {
  it('firma hledáním v rozsahu dat, pravidlo uloží jen id', async () => {
    const fake = fakeApi({ permissions: RULES_ADMIN })
    renderApp(fake, '/settings/validation-rules')
    await userEvent.click(await screen.findByRole('tab', { name: 'Kontakty' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Přidat pravidlo' }))
    const dialog = await screen.findByRole('dialog', { name: /Nové pravidlo/ })
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Název/ }), 'Kontakt jen u Firmy 03')
    await choose(/Pole podmínky 1/, 'Firma', dialog)
    await choose(/Porovnání podmínky 1/, 'je rovno', dialog)
    await userEvent.type(within(dialog).getByRole('combobox', { name: 'Hodnota podmínky 1' }), 'Firma 03')
    await userEvent.click(await screen.findByRole('option', { name: /Firma 03/ }))
    await choose(/Chybu ukázat u pole/, 'Firma', dialog)
    await userEvent.type(within(dialog).getByRole('textbox', { name: /^Text chyby/ }), 'Jen Firma 03')
    expect(await axeViolations(dialog)).toEqual([])
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uložit' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Nové pravidlo/ })).toBeNull())
    const post = fake.calls.find((c) => c.method === 'POST' && c.path === '/v1/settings/validation-rules')!
    expect(post.body).toMatchObject({ entity: 'contact', condition: { all: [{ field: 'account_id', op: 'eq', value: fake.accounts[3]!.id }] } })
  })

  it('uložené id fáze, která už neexistuje, ukáže jako nedostupný záznam', async () => {
    const fake = fakeApi({ permissions: RULES_ADMIN })
    renderApp(fake, '/settings/validation-rules')
    await userEvent.click(await screen.findByRole('tab', { name: 'Obchody' }))
    await userEvent.click(await screen.findByRole('button', { name: /Upravit pravidlo Stará fáze/ }))
    const dialog = await screen.findByRole('dialog', { name: /Stará fáze/ })
    expect((await within(dialog).findByRole('button', { name: /Hodnota podmínky 1/ })).textContent).toContain('Nedostupný záznam')
  })
})

describe('sloučení duplicit s vlastními poli (ADR-205)', () => {
  it('karta shody ukáže vlastní pole obou záznamů, osobní údaj jen jako vyplněno, volba jde do rozhodnutí', async () => {
    const fake = fakeApi({ permissions: ['crm:dedupe:decide', 'crm:contacts:read', 'crm:contacts:write', 'crm:accounts:read', 'crm:users:read'] })
    const { container } = renderApp(fake, '/duplicates')
    const card = await screen.findByRole('listitem', { name: /duplicita kontaktu/ })
    const group = await within(card).findByRole('radiogroup', { name: 'Hodnota pole Datum narození' })
    expect(within(group).getAllByText(/vyplněno/).length).toBe(2)
    expect(card.textContent).not.toContain('1984')
    expect(await axeViolations(container)).toEqual([])
    await userEvent.click(within(group).getByRole('radio', { name: /Nový záznam/ }))
    await userEvent.click(within(card).getByRole('button', { name: 'Sloučit' }))
    await waitFor(() => expect(fake.calls.some((c) => c.method === 'POST' && c.path === '/v1/dedupe/candidates/1/decision')).toBe(true))
    const post = fake.calls.find((c) => c.path === '/v1/dedupe/candidates/1/decision')!
    expect(post.body).toEqual({ decision: 'accept', survivor: 'candidate', custom_fields: { datum_narozeni: 'merged' } })
    // Skóre spravované integrací přeživší kontakt drží dál, sloučení ho nemění (ADR-205, ADR-235).
    expect(fake.contacts[0]!.custom).toEqual({ datum_narozeni: '1984-05-18', mk_skore: '72' })
  })
})

describe('historie změn vlastních polí na detailu (ADR-207)', () => {
  it('bez oprávnění sekce chybí, s ním se rozbalí a ukáže změny, úprava přidá záznam', async () => {
    const without = fakeApi()
    const first = renderApp(without, ACCOUNT)
    expect(await screen.findByRole('heading', { name: 'Firma 00', level: 1 })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Historie změn vlastních polí' })).toBeNull()
    first.unmount()

    const fake = fakeApi({ permissions: ['crm:accounts:read', 'crm:accounts:write', 'crm:users:read', 'crm:custom_fields:history'] })
    const { container } = renderApp(fake, ACCOUNT)
    const toggle = await screen.findByRole('button', { name: 'Historie změn vlastních polí' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    await userEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(await screen.findByText(/Strojírenství → Energetika/)).toBeTruthy()
    expect(screen.getByText(/prázdné → Strojírenství/)).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])
  })

  it('hodnota osobního údaje bez zvláštního oprávnění je skrytá', async () => {
    const fake = fakeApi({ permissions: ['crm:contacts:read', 'crm:contacts:write', 'crm:accounts:read', 'crm:users:read', 'crm:custom_fields:history'] })
    fake.customFields.recordChanges('contact', fake.contacts[0]!.id, {}, { datum_narozeni: '1984-05-17' })
    renderApp(fake, `/contacts/${fake.contacts[0]!.id}`)
    await userEvent.click(await screen.findByRole('button', { name: 'Historie změn vlastních polí' }))
    expect(await screen.findByText(/hodnota osobního údaje je skrytá/)).toBeTruthy()
    expect(screen.queryByText(/17\. 5\. 1984 →|→ 17\. 5\. 1984/)).toBeNull()
  })
})
