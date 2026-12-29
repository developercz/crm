import { describe, expect, it } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import { createI18n } from '../src/i18n/I18n'
import type { CustomField } from '../src/api/types'
import { collectCustom, displayValue } from '../src/features/customFields/model'
import { draftErrors, draftOf, newDraft, toUpdate } from '../src/features/settings/customFieldRules'
import { fakeApi } from './fakeApi'
import { fakeCustomFieldSeed } from './fakeCustomFields'
import { MESSAGES } from './problem'
import { axeViolations } from './axe'

const renderApp = (fake: ReturnType<typeof fakeApi>, path: string) => render(<App api={fake.api} logout={() => {}} initialPath={path} />)
const ADMIN = ['crm:settings:fields', 'crm:settings:admin', 'crm:users:read', 'crm:accounts:read', 'crm:accounts:write', 'crm:contacts:read']
const SALES = ['crm:accounts:read', 'crm:accounts:write', 'crm:contacts:read', 'crm:contacts:write', 'crm:users:read']

const field = (patch: Partial<CustomField>): CustomField => ({
  id: 'x',
  entity: 'account',
  key: 'pole',
  type: 'text',
  label: 'Pole',
  label_translations: {},
  help_text: null,
  help_text_translations: {},
  required: false,
  default_value: null,
  personal: false,
  status: 'active',
  position: 0,
  options: [],
  max_length: null,
  scale: null,
  ref_entity: null,
  owner_client_id: null,
  version: 1,
  created_at: '2026-12-26T10:00:00Z',
  ...patch,
})
const form = (values: Record<string, string | string[]>) => {
  const d = new FormData()
  for (const [k, v] of Object.entries(values)) for (const x of [v].flat()) d.append(k, x)
  return d
}
const limits = { text_max_length: 10, long_text_max_length: 100 }

// Pravidla vlastních polí ve webu se stejnými cestami chyb jako API (ADR-196, ADR-199).
describe('vlastní pole: model formuláře', () => {
  const cs = createI18n('cs-CZ', 'Europe/Prague', MESSAGES)
  const en = createI18n('en-GB', 'Europe/London', MESSAGES)
  const fields = [
    field({ key: 'text', type: 'text', required: true }),
    field({ key: 'cislo', type: 'number', scale: 2 }),
    field({ key: 'castka', type: 'money' }),
    field({ key: 'ano', type: 'boolean' }),
    field({ key: 'vice', type: 'multi_picklist', options: [{ code: 'a', label: 'A', label_translations: {}, active: true }, { code: 'b', label: 'B', label_translations: {}, active: true }] }),
    field({ key: 'cas', type: 'datetime' }),
    field({ key: 'stare', type: 'text', status: 'archived' }),
  ]

  it('založení posílá vyplněná pole v tvaru API a čte čísla podle jazyka', () => {
    const r = collectCustom(fields, form({ 'custom.text': ' ahoj ', 'custom.cislo': '1 234,5', 'custom.castka.amount': '10,5', 'custom.castka.currency': 'EUR', 'custom.ano': 'false', 'custom.vice': ['b', 'a'], 'custom.cas': '2026-12-26T10:30' }), cs, limits)
    expect(r.errors).toEqual({})
    expect(r.custom).toEqual({ text: 'ahoj', cislo: '1234.5', castka: { amount: '10.50', currency: 'EUR' }, ano: false, vice: ['b', 'a'], cas: '2026-12-26T09:30:00.000Z' })
    expect(collectCustom(fields, form({ 'custom.text': 'x', 'custom.cislo': '1234.5' }), en, limits).custom).toMatchObject({ cislo: '1234.5' })
  })

  it('povinné pole, příliš dlouhý text a číslo s více místy vrací chybu u custom.<klíč>', () => {
    const r = collectCustom(fields, form({ 'custom.text': '', 'custom.cislo': '1,234' }), cs, limits)
    expect(Object.keys(r.errors).sort()).toEqual(['custom.cislo', 'custom.text'])
    expect(r.errors['custom.text']).toBe('pole je povinné')
    expect(collectCustom(fields, form({ 'custom.text': 'x'.repeat(11) }), cs, limits).errors['custom.text']).toBe('Text může mít nejvýš 10 znaků.')
  })

  it('úprava posílá jen změny, null u vymazaného pole a archivované pole neposílá', () => {
    const current = { text: 'ahoj', cislo: '5', ano: true, stare: 'drží' }
    const r = collectCustom(fields, form({ 'custom.text': 'ahoj', 'custom.cislo': '', 'custom.ano': 'true' }), cs, limits, current)
    expect(r).toEqual({ custom: { cislo: null }, errors: {} })
    expect(collectCustom(fields, form({ 'custom.text': 'ahoj', 'custom.cislo': '5', 'custom.ano': 'true' }), cs, limits, current).custom).toBeUndefined()
    // Povinné pole jde nechat prázdné jen u starého záznamu, který hodnotu nikdy neměl.
    expect(collectCustom(fields, form({ 'custom.text': '' }), cs, limits, current).errors['custom.text']).toBeTruthy()
    expect(collectCustom(fields, form({ 'custom.text': '' }), cs, limits, {}).errors).toEqual({})
  })

  it('hodnoty zobrazuje přes formátovače jazyka', () => {
    const [obor] = fakeCustomFieldSeed('u')
    expect(displayValue(obor!, 'energetika', cs)).toBe('Energetika')
    expect(displayValue(field({ type: 'number', scale: 2 }), '1234.5', cs)).toBe(cs.number('1234.5', { maxFraction: 2 }))
    expect(displayValue(field({ type: 'money' }), { amount: '10.50', currency: 'EUR' }, cs)).toBe(cs.money('10.50', 'EUR'))
    expect(displayValue(field({ type: 'boolean' }), false, cs)).toBe('Ne')
  })

  it('editor pole hlídá klíč, volby a mění jen změněné vlastnosti', () => {
    const d = { ...newDraft('account'), key: 'Obor', type: 'picklist' as const, label: 'Obor', options: [{ code: 'a', label: 'A', label_translations: {}, active: true, stored: false }, { code: 'a', label: '', label_translations: {}, active: true, stored: false }] }
    expect(draftErrors(d, null).map((e) => e.field)).toEqual(['key', 'options.1.code', 'options.1.label'])
    const [obor] = fakeCustomFieldSeed('u')
    const edit = draftOf(obor!)
    edit.label = 'Odvětví'
    edit.options = edit.options.map((o) => (o.code === 'it' ? { ...o, active: false } : o))
    expect(Object.keys(toUpdate(edit, obor!)).sort()).toEqual(['label', 'options'])
  })
})

describe('vlastní pole: obrazovky', () => {
  it('nastavení Vlastní pole: seznam podle entity, nové pole s číselníkem a překladem, archivace s potvrzením', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    const { container } = renderApp(fake, '/settings/custom-fields')
    expect(await screen.findByRole('heading', { name: 'Vlastní pole', level: 2 })).toBeTruthy()
    expect(await screen.findByRole('rowheader', { name: 'Obor' })).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])

    await userEvent.click(screen.getByRole('button', { name: 'Přidat pole' }))
    const dialog = await screen.findByRole('dialog', { name: /Nové pole/ })
    await userEvent.type(within(dialog).getByRole('textbox', { name: /^Klíč/ }), 'Velikost')
    await userEvent.type(within(dialog).getByRole('textbox', { name: /^Popisek$/ }), 'Velikost firmy')
    await userEvent.click(within(dialog).getByRole('button', { name: /Typ/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'Číselník' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Přidat volbu' }))
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Kód volby 1/ }), 'mala')
    await userEvent.type(within(dialog).getByRole('textbox', { name: /^Popisek volby 1$/ }), 'Malá')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uložit' }))
    expect(await within(dialog).findByText(/Klíč musí začínat malým písmenem/)).toBeTruthy()
    const key = within(dialog).getByRole('textbox', { name: /^Klíč/ })
    await userEvent.clear(key)
    await userEvent.type(key, 'velikost')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uložit' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Nové pole/ })).toBeNull())
    const post = fake.calls.find((c) => c.method === 'POST' && c.path === '/v1/settings/custom-fields')!
    expect(post.body).toMatchObject({ entity: 'account', key: 'velikost', type: 'picklist', label: 'Velikost firmy', options: [{ code: 'mala', label: 'Malá', active: true }] })
    expect(await screen.findByRole('rowheader', { name: 'Velikost firmy' })).toBeTruthy()

    await userEvent.click(screen.getByRole('button', { name: 'Archivovat pole Obor' }))
    const confirm = await screen.findByRole('alertdialog', { name: 'Archivovat pole Obor?' })
    await userEvent.click(within(confirm).getByRole('button', { name: 'Archivovat' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    const patch = fake.calls.find((c) => c.method === 'PATCH' && c.path.startsWith('/v1/settings/custom-fields/'))!
    expect([patch.body, (patch.opts as { ifMatch: number }).ifMatch]).toEqual([{ status: 'archived' }, 1])
    expect(await screen.findByRole('button', { name: 'Obnovit pole Obor' })).toBeTruthy()
  })

  it('bez crm:settings:fields oddíl Vlastní pole v nastavení není', async () => {
    renderApp(fakeApi({ permissions: ['crm:settings:admin', 'crm:users:read', 'crm:accounts:read'] }), '/settings')
    const nav = await screen.findByRole('navigation', { name: 'Sekce nastavení' })
    expect(within(nav).queryByRole('link', { name: 'Vlastní pole' })).toBeNull()
  })

  it('detail firmy ukáže Další údaje a úprava pošle jen změněné vlastní pole s If-Match', async () => {
    const fake = fakeApi({ permissions: SALES })
    const { container } = renderApp(fake, '/accounts/10000000-0000-4000-8000-000000000000')
    const section = await screen.findByRole('region', { name: 'Další údaje' })
    expect(within(section).getByText('Obor')).toBeTruthy()
    expect(await within(section).findByText('Energetika')).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])
    await userEvent.click(screen.getByRole('button', { name: 'Upravit' }))
    const group = await screen.findByRole('group', { name: 'Další údaje' })
    await userEvent.click(within(group).getByRole('button', { name: /Obor/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'IT a telekomunikace' }))
    // Neaktivní volba Obchod se jako nová hodnota nenabízí.
    expect(screen.queryByRole('option', { name: 'Obchod' })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Uložit' }))
    await waitFor(() => expect(fake.calls.some((c) => c.method === 'PATCH' && c.path === '/v1/accounts/10000000-0000-4000-8000-000000000000')).toBe(true))
    const patch = fake.calls.find((c) => c.method === 'PATCH' && c.path === '/v1/accounts/10000000-0000-4000-8000-000000000000')!
    expect(patch.body).toEqual({ custom: { obor: 'it' } })
    expect(await within(await screen.findByRole('region', { name: 'Další údaje' })).findByText('IT a telekomunikace')).toBeTruthy()
  })

  it('chyba vlastního pole z API se ukáže u pole formuláře', async () => {
    const fake = fakeApi({ permissions: SALES })
    renderApp(fake, '/contacts/20000000-0000-4000-8000-000000000001')
    const section = await screen.findByRole('region', { name: 'Další údaje' })
    expect(within(section).getByText('Datum narození')).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: 'Upravit' }))
    const date = await screen.findByLabelText(/Datum narození/)
    await userEvent.clear(date)
    // Pole se mezitím stalo povinným, formulář to ze schématu nenačteného znovu neví a chybu vrátí API u custom.datum_narozeni.
    fake.customFields.fields[1]!.required = true
    await userEvent.click(screen.getByRole('button', { name: 'Uložit' }))
    expect(await screen.findByText('pole je povinné')).toBeTruthy()
  })

  it('report obchodů firem z oboru přes odkaz s popiskem vlastního pole a volby', async () => {
    const fake = fakeApi({ permissions: ['crm:accounts:read', 'crm:contacts:read', 'crm:deals:read', 'crm:users:read', 'crm:reports:read', 'crm:reports:write'] })
    renderApp(fake, '/reports/new?entity=deal')
    await screen.findByRole('heading', { level: 1, name: 'Nový report' })
    await userEvent.click(screen.getByRole('radio', { name: 'Seznam záznamů' }))
    await userEvent.click(screen.getByRole('button', { name: 'Přidat filtr' }))
    await userEvent.click(screen.getByRole('button', { name: /Pole$/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'Firma › Obor' }))
    await userEvent.click(screen.getByRole('button', { name: /Hodnota$/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'Energetika' }))
    await userEvent.click(screen.getByRole('button', { name: 'Zobrazit náhled' }))
    await screen.findByRole('table', { name: /Náhled reportu/ })
    const preview = fake.calls.filter((c) => c.method === 'POST' && c.path === '/v1/reports/preview')[0]!
    expect((preview.body as { definition: { filters: unknown[] } }).definition.filters).toEqual([{ field: 'account_id', ref_field: 'cf_obor', operator: 'eq', value: 'energetika' }])
  })
})
