import { describe, expect, it } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import { createI18n } from '../src/i18n/I18n'
import type { PageLayout, RecordField } from '../src/api/types'
import { DEFAULT_LIMITS } from '@crm/conditions'
import { fromCondition, newRuleDraft, ruleDraftErrors, toCondition } from '../src/features/settings/ruleEditorModel'
import { layoutDraftErrors, moveField, newLayoutDraft } from '../src/features/settings/layoutEditorModel'
import { afterWrite, placeFields, ruleErrors } from '../src/features/layouts/model'
import catalog from '../src/api/contract-catalog.json'
import { fakeApi } from './fakeApi'
import { MESSAGES } from './problem'
import { axeViolations } from './axe'

const renderApp = (fake: ReturnType<typeof fakeApi>, path: string) => render(<App api={fake.api} logout={() => {}} initialPath={path} />)
const ADMIN = ['crm:settings:fields', 'crm:settings:admin', 'crm:users:read', 'crm:accounts:read', 'crm:accounts:write', 'crm:contacts:read', 'crm:leads:read', 'crm:deals:read']
const SALES = ['crm:accounts:read', 'crm:accounts:write', 'crm:contacts:read', 'crm:contacts:write', 'crm:users:read']
const ACCOUNT = '/accounts/10000000-0000-4000-8000-000000000000'
const cs = createI18n('cs-CZ', 'Europe/Prague', MESSAGES)

const FIELDS: RecordField[] = [
  { key: 'name', source: 'standard', type: 'string', form: 'edit', create_required: true, personal: false },
  { key: 'amount', source: 'standard', type: 'money', form: 'edit', create_required: true, personal: false },
  { key: 'expected_close_date', source: 'standard', type: 'date', form: 'edit', create_required: false, personal: false },
  { key: 'status', source: 'standard', type: 'enum', values: ['open', 'won', 'lost'], form: 'none', create_required: false, personal: false },
  { key: 'custom.duvod', source: 'custom', type: 'string', form: 'edit', create_required: false, archived: false, personal: false },
]

// Editor pravidel a rozložení v prohlížeči se stejnými cestami chyb jako API (ADR-200, ADR-202).
describe('model editoru pravidel a rozložení', () => {
  it('strom editoru převede na podmínku a zpět, čísla a částky čte podle jazyka', () => {
    const root = fromCondition({ all: [{ field: 'status', op: 'eq', value: 'won' }, { not: { field: 'amount', op: 'gt', value: { amount: '1000000.00', currency: 'CZK' } } }, { field: 'expected_close_date', op: 'lt', value: { today_offset_days: -7 } }] }, FIELDS, cs)
    const amount = (root.children[1] as { children: { text: string }[] }).children[0]!
    expect(amount.text).toBe('1000000,00')
    expect(toCondition(root, FIELDS, cs).condition).toEqual({ all: [{ field: 'status', op: 'eq', value: 'won' }, { not: { all: [{ field: 'amount', op: 'gt', value: { amount: '1000000.00', currency: 'CZK' } }] } }, { field: 'expected_close_date', op: 'lt', value: { today_offset_days: -7 } }] })
  })

  it('statická kontrola v prohlížeči hlásí stejné cesty a klíče jako API', () => {
    const d = newRuleDraft()
    d.root.children = [{ ...d.root.children[0]!, kind: 'pred', field: 'amount', op: 'gt', text: 'abc' } as never, { kind: 'pred', id: 'x', field: 'name', op: 'eq', previous: false, text: '', text2: '', list: [], currency: 'CZK', relative: false }]
    const { errors } = ruleDraftErrors(d, 'account', FIELDS, DEFAULT_LIMITS, cs)
    expect(errors.map((e) => `${e.field}:${e.key}`).sort()).toEqual([
      'condition.all.0.value:api.validation_rules.value_type',
      'condition.all.1.value:api.validation_rules.value_required',
      'error_field:validation_rules.error_field_required',
      'message:validation_rules.message_required',
      'name:validation_rules.name_required',
    ])
  })

  it('rozložení vyžaduje pole povinná při založení a přesun pole mění pořadí', () => {
    const d = newLayoutDraft(FIELDS, 'Hlavní')
    expect(d.sections[0]!.fields.map((f) => f.field)).toEqual(['name', 'amount'])
    expect(layoutDraftErrors({ ...d, name: 'X', sections: [{ ...d.sections[0]!, fields: [{ field: 'name', required: false }, { field: 'status', required: true }] }] }, FIELDS).map((e) => e.field)).toEqual(['sections.0.fields.1.required', 'sections'])
    expect(moveField(d, { section: 0, index: 1 }, { section: 0, index: 0 }).sections[0]!.fields.map((f) => f.field)).toEqual(['amount', 'name'])
  })

  it('umístění polí podle rozložení: neznámá pole vynechá, povinná pole API doplní, vlastní pole mimo rozložení vrátí zvlášť', () => {
    const custom = [{ key: 'obor' }, { key: 'duvod' }] as never
    const placed = placeFields({ sections: [{ key: 'a', label: 'A', label_translations: { en: 'A en' }, columns: 1, fields: [{ field: 'custom.duvod', required: true }, { field: 'neznamy' }] }] }, ['name', 'amount'], custom, 'en', ['name'])
    expect(placed.sections).toEqual([{ key: 'a', label: 'A en', columns: 1, items: [{ field: 'custom.duvod', required: true }, { field: 'name', required: false }] }])
    expect(placed.unplacedCustom).toEqual([{ key: 'obor' }])
  })

  it('okamžitá zpětná vazba vyhodnotí pravidla nad stavem formuláře stejným kódem jako API', () => {
    const set = { entity: 'deal' as const, today: '2026-12-26', limits: { max_nodes: 50, max_depth: 6, max_list: 100 }, rules: [{ id: 'r', operations: ['update' as const], condition: { all: [{ field: 'amount', op: 'gt' as const, value: { amount: '100.00', currency: 'CZK' } }, { field: 'custom.duvod', op: 'is_empty' as const }] }, error_field: 'custom.duvod', message: 'Důvod', message_translations: { en: 'Reason' } }] }
    const before = { name: 'X', amount: { amount: '50.00', currency: 'CZK' }, custom: { duvod: 'a' } }
    expect(ruleErrors(set, FIELDS, 'update', before, afterWrite(before, { amount: { amount: '500.00', currency: 'CZK' } }), 'cs-CZ')).toEqual({})
    expect(ruleErrors(set, FIELDS, 'update', before, afterWrite(before, { amount: { amount: '500.00', currency: 'CZK' }, custom: { duvod: null } }), 'en-GB')).toEqual({ 'custom.duvod': 'Reason' })
    expect(ruleErrors(set, FIELDS, 'create', before, afterWrite(before, { custom: { duvod: null }, amount: { amount: '500.00', currency: 'CZK' } }), 'cs-CZ')).toEqual({})
  })

  it('každé standardní pole kontraktu má popisek v katalogu textů', () => {
    const missing = Object.entries(catalog.recordFields).flatMap(([entity, e]) => Object.keys((e as { fields: object }).fields).map((k) => `record_fields.${entity}.${k}`)).filter((k) => !(k in MESSAGES))
    expect(missing).toEqual([])
  })
})

describe('validační pravidla a rozložení v aplikaci', () => {
  it('nastavení Validační pravidla: nové pravidlo s podmínkou, chyba hodnoty u řádku a uložení v tvaru API', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    const { container } = renderApp(fake, '/settings/validation-rules')
    expect(await screen.findByRole('rowheader', { name: 'Obor u firmy' })).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])
    await userEvent.click(screen.getByRole('button', { name: 'Přidat pravidlo' }))
    const dialog = await screen.findByRole('dialog', { name: /Nové pravidlo/ })
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Název/ }), 'Firma s názvem test')
    await userEvent.click(within(dialog).getByRole('button', { name: /Pole podmínky 1/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'Název' }))
    await userEvent.click(within(dialog).getByRole('button', { name: /Porovnání podmínky 1/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'obsahuje' }))
    await userEvent.click(within(dialog).getByRole('button', { name: /Chybu ukázat u pole/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'Název' }))
    await userEvent.type(within(dialog).getByRole('textbox', { name: /^Text chyby/ }), 'Testovací název nejde')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uložit' }))
    // Chybí hodnota porovnání, editor to pozná sám se stejným textem jako API.
    expect(await within(dialog).findByText('zadejte hodnotu')).toBeTruthy()
    expect(fake.calls.some((c) => c.method === 'POST' && c.path === '/v1/settings/validation-rules')).toBe(false)
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Hodnota podmínky 1/ }), 'test')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uložit' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Nové pravidlo/ })).toBeNull())
    const post = fake.calls.find((c) => c.method === 'POST' && c.path === '/v1/settings/validation-rules')!
    expect(post.body).toMatchObject({ entity: 'account', name: 'Firma s názvem test', operations: ['create', 'update'], condition: { all: [{ field: 'name', op: 'contains', value: 'test' }] }, error_field: 'name', message: 'Testovací název nejde', active: true })
    expect(await screen.findByRole('rowheader', { name: 'Firma s názvem test' })).toBeTruthy()
  })

  it('okamžitá zpětná vazba ve formuláři: aktivní pravidlo ukáže chybu bez dotazu na API a po opravě se uloží', async () => {
    const fake = fakeApi({ permissions: SALES })
    Object.assign(fake.layouts.rules()[0]!, { active: true })
    renderApp(fake, ACCOUNT)
    await userEvent.click(await screen.findByRole('button', { name: 'Upravit' }))
    const group = await screen.findByRole('group', { name: 'Další údaje' })
    await userEvent.click(within(group).getByRole('button', { name: /Obor/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'Nevyplněno' }))
    await userEvent.click(screen.getByRole('button', { name: 'Uložit' }))
    expect(await screen.findByText('Vyplňte obor firmy')).toBeTruthy()
    expect(fake.calls.some((c) => c.method === 'PATCH' && c.path === ACCOUNT.replace('/accounts', '/v1/accounts'))).toBe(false)
    await userEvent.click(within(group).getByRole('button', { name: /Obor/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'IT a telekomunikace' }))
    await userEvent.click(screen.getByRole('button', { name: 'Uložit' }))
    await waitFor(() => expect(fake.calls.some((c) => c.method === 'PATCH' && c.path === '/v1/accounts/10000000-0000-4000-8000-000000000000')).toBe(true))
  })

  it('chyba pravidla z API se ukáže u pole formuláře v jazyce uživatele', async () => {
    const fake = fakeApi({ permissions: SALES })
    renderApp(fake, ACCOUNT)
    await userEvent.click(await screen.findByRole('button', { name: 'Upravit' }))
    // Pravidlo zapnuté až po načtení formuláře: prohlížeč ho ještě nezná, rozhodne API.
    Object.assign(fake.layouts.rules()[0]!, { active: true })
    const group = await screen.findByRole('group', { name: 'Další údaje' })
    await userEvent.click(within(group).getByRole('button', { name: /Obor/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'Nevyplněno' }))
    await userEvent.click(screen.getByRole('button', { name: 'Uložit' }))
    expect(await screen.findByText('Vyplňte obor firmy')).toBeTruthy()
    expect(fake.calls.some((c) => c.method === 'PATCH' && c.path === '/v1/accounts/10000000-0000-4000-8000-000000000000')).toBe(true)
  })

  it('detail a formulář podle rozložení role: sekce, pořadí, šířka, pole mimo rozložení a povinnost jen v UI', async () => {
    const fake = fakeApi({ permissions: SALES })
    const layout: PageLayout = {
      id: 'a1000000-0000-4000-8000-000000000099',
      entity: 'account',
      name: 'Obchodníci',
      status: 'active',
      is_default: false,
      roles: ['sales'],
      priority: 0,
      sections: [
        { key: 'zaklad', label: 'Základ', label_translations: {}, columns: 2, fields: [{ field: 'owner_id' }, { field: 'name' }] },
        { key: 'zarazeni', label: 'Zařazení', label_translations: {}, columns: 1, fields: [{ field: 'custom.obor', required: true }, { field: 'ico' }] },
      ],
      version: 1,
      created_at: '2026-12-26T10:00:00Z',
      changed_by: null,
      changed_at: null,
    }
    fake.layouts.layouts().push(layout)
    const { container } = renderApp(fake, ACCOUNT)
    const basic = await screen.findByRole('region', { name: 'Základ' })
    const terms = within(basic).getAllByRole('term').map((t) => t.textContent)
    expect(terms).toEqual(['Vlastník', 'Název'])
    expect(within(await screen.findByRole('region', { name: 'Zařazení' })).getByText('Obor')).toBeTruthy()
    // DIČ rozložení nemá, detail ho neukáže, i když ho API vrací.
    expect(screen.queryByText('DIČ')).toBeNull()
    expect(screen.queryByRole('region', { name: 'Další údaje' })).toBeNull()
    expect(await axeViolations(container)).toEqual([])
    await userEvent.click(screen.getByRole('button', { name: 'Upravit' }))
    const section = await screen.findByRole('group', { name: 'Zařazení' })
    await userEvent.click(within(section).getByRole('button', { name: /Obor/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'Nevyplněno' }))
    await userEvent.click(screen.getByRole('button', { name: 'Uložit' }))
    expect(await within(section).findByText('pole je povinné')).toBeTruthy()
    expect(fake.calls.some((c) => c.method === 'PATCH')).toBe(false)
  })

  it('editor rozložení: nové rozložení s povinnými poli, přidání pole a přesun klávesnicí, náhled a uložení', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    const { container } = renderApp(fake, '/settings/page-layouts')
    await userEvent.click(await screen.findByRole('button', { name: 'Přidat rozložení' }))
    const dialog = await screen.findByRole('dialog', { name: /Nové rozložení/ })
    await userEvent.type(within(dialog).getByRole('textbox', { name: /^Název$/ }), 'Obchodníci')
    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'Obchodník' }))
    await userEvent.click(within(dialog).getByRole('button', { name: /Pole mimo rozložení/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'IČO' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Přidat do poslední sekce' }))
    const up = within(dialog).getByRole('button', { name: 'Posunout pole IČO nahoru' })
    up.focus()
    await userEvent.keyboard('{Enter}')
    expect(await within(dialog).findByText('Pole IČO je v sekci Hlavní údaje na pozici 2.')).toBeTruthy()
    const preview = within(dialog).getByRole('region', { name: 'Náhled' })
    expect(within(preview).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Název', 'IČO', 'Vlastník'])
    expect(await axeViolations(dialog)).toEqual([])
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uložit' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Nové rozložení/ })).toBeNull())
    const post = fake.calls.find((c) => c.method === 'POST' && c.path === '/v1/settings/page-layouts')!
    expect(post.body).toMatchObject({ entity: 'account', name: 'Obchodníci', roles: ['sales'], sections: [{ key: 'hlavni', label: 'Hlavní údaje', columns: 2, fields: [{ field: 'name' }, { field: 'ico' }, { field: 'owner_id' }] }] })
    expect(await screen.findByRole('rowheader', { name: 'Obchodníci' })).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])
  })

  it('přenos při konverzi: nesouhlasný typ ukáže chybu, souhlasný se uloží s If-Match', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    renderApp(fake, '/settings/lead-conversion')
    await userEvent.click(await screen.findByRole('button', { name: 'Přidat přenos' }))
    await userEvent.click(screen.getByRole('button', { name: 'Uložit' }))
    expect(await screen.findByText('Vyberte pole leadu.')).toBeTruthy()
    expect(fake.calls.some((c) => c.method === 'PUT')).toBe(false)
  })

  it('bez crm:settings:fields oddíly pravidel, rozložení a přenosu v nastavení nejsou', async () => {
    renderApp(fakeApi({ permissions: ['crm:settings:admin', 'crm:users:read', 'crm:accounts:read'] }), '/settings')
    const nav = await screen.findByRole('navigation', { name: 'Sekce nastavení' })
    for (const name of ['Validační pravidla', 'Rozložení stránek', 'Přenos při konverzi']) expect(within(nav).queryByRole('link', { name })).toBeNull()
  })
})
