import { describe, expect, it } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { TemplateContent } from '@crm/email-templates'
import { App } from '../src/app/App'
import { check, errorsByItem, fromCondition, newGroup, newRow, paths, toCondition, type EditorField } from '../src/features/conditions/conditionModel'
import messages from '../../../i18n/marketing/cs-CZ.json'
import { axeViolations } from './axe'
import { fakeApi } from './fakeApi'

const catalog = messages as Record<string, string>
const t = (key: string, params: Record<string, string | number> = {}) => Object.entries(params).reduce((m, [k, v]) => m.replace(`{${k}}`, String(v)), catalog[key] ?? key)

const open = async (path: string, heading: RegExp | string, opts: { role?: 'admin' | 'analyst' } = {}) => {
  const fake = fakeApi(opts)
  const view = render(<App api={fake.api} logout={() => undefined} initialPath={path} />)
  await screen.findByRole('heading', { level: 1, name: heading })
  return { ...fake, view }
}

const FIELDS: EditorField[] = [
  { key: 'attr.obrat', type: 'number', group: 'attribute', label: 'Roční obrat', personal: false },
  { key: 'attr.jmeno', type: 'string', group: 'attribute', label: 'Jméno', personal: true },
  { key: 'consent.newsletter', type: 'enum', values: ['none', 'granted'], group: 'consent', label: 'Newsletter', personal: false },
  { key: 'created_at', type: 'datetime', group: 'subscriber', label: null, personal: false },
]
const CTX = { parseDecimal: (v: string) => (/^-?\d+(,\d+)?$/.test(v) ? v.replace(',', '.') : null), instant: (v: string) => new Date(`${v}:00+01:00`).toISOString() }

// Model editoru podmínek (ADR-288): cesty chyb jsou stejné jako cesty API, kontrola je stejná funkce sdíleného balíčku.
describe('model editoru podmínek', () => {
  it('převod na strom, cesty řádků a chyby kontroly u řádku stejně jako v API', () => {
    const g = newGroup('all', [{ ...newRow(), field: 'attr.obrat', op: 'gte', value: '1,5' }, newGroup('any', [{ ...newRow(), field: 'attr.jmeno', op: 'eq', value: 'Jana' }, { ...newRow(), field: 'consent.newsletter', op: 'in', value: 'granted\nnone' }])])
    const c = toCondition(g, FIELDS, CTX)
    expect(c).toEqual({ all: [{ field: 'attr.obrat', op: 'gte', value: '1.5' }, { any: [{ field: 'attr.jmeno', op: 'eq', value: 'Jana' }, { field: 'consent.newsletter', op: 'in', value: ['granted', 'none'] }] }] })
    const errors = check(c, FIELDS, t, { list: (x) => x.join(', ') })
    // Osobní údaj jen jako prázdný nebo vyplněný, cesta jako v API.
    expect(errors).toEqual([{ field: 'condition.all.1.any.0.op', message: t('api.conditions.personal_value_filter', { field: 'attr.jmeno' }) }])
    const sub = g.items[1] as ReturnType<typeof newGroup>
    const byItem = errorsByItem(g, [...errors, { field: 'condition.all.0.value', message: 'API' }, { field: 'condition', message: 'celek' }])
    expect(byItem.items.get(sub.items[0]!.id)).toEqual([errors[0]!.message])
    expect(byItem.items.get(g.items[0]!.id)).toEqual(['API'])
    expect(byItem.general).toEqual(['celek'])
    expect([...paths(g).values()]).toEqual(['condition', 'condition.all.0', 'condition.all.1', 'condition.all.1.any.0', 'condition.all.1.any.1'])
  })

  it('uložená podmínka jde zpět do editoru a nepodporovaný tvar editor nepřepíše', () => {
    const fmt = { zonedInput: (v: string) => v.slice(0, 16), decimalInput: (v: string | number) => String(v).replace('.', ',') }
    const g = fromCondition({ any: [{ field: 'attr.obrat', op: 'between', value: ['1.5', '10'] }, { field: 'consent.newsletter', op: 'eq', value: 'granted' }] }, FIELDS, fmt)!
    expect(g.mode).toBe('any')
    expect(g.items[0]).toMatchObject({ field: 'attr.obrat', op: 'between', value: '1,5', value2: '10' })
    expect(toCondition(g, FIELDS, CTX)).toEqual({ any: [{ field: 'attr.obrat', op: 'between', value: ['1.5', '10'] }, { field: 'consent.newsletter', op: 'eq', value: 'granted' }] })
    expect(fromCondition({ not: { field: 'attr.obrat', op: 'is_empty' } }, FIELDS, fmt)).toBeNull()
    expect(fromCondition({ all: [{ any: [{ all: [{ field: 'attr.obrat', op: 'is_empty' }] }] }] }, FIELDS, fmt)).toBeNull()
  })
})

describe('segmenty ve webu', () => {
  it('nový segment: chyba hodnoty u řádku před odesláním, osobní pole jen prázdné nebo vyplněné, náhled počtu a uložení', async () => {
    const user = userEvent.setup()
    const { view, calls } = await open('/segments/new', 'Nový segment')
    expect(await axeViolations(view.container)).toEqual([])
    await user.type(screen.getByRole('textbox', { name: /Název/ }), 'Velcí odběratelé')
    await user.selectOptions(screen.getByRole('combobox', { name: 'Pole podmínky 1' }), 'attr.jmeno')
    expect(within(screen.getByRole('combobox', { name: 'Porovnání podmínky 1' })).getAllByRole('option').map((o) => o.textContent)).toEqual(['Vyberte porovnání', 'je prázdné', 'je vyplněné'])
    await user.selectOptions(screen.getByRole('combobox', { name: 'Pole podmínky 1' }), 'attr.obrat')
    await user.selectOptions(screen.getByRole('combobox', { name: 'Porovnání podmínky 1' }), 'gte')
    await user.type(screen.getByRole('textbox', { name: 'Hodnota podmínky 1' }), 'hodně')
    await user.click(screen.getByRole('button', { name: 'Uložit' }))
    expect(await screen.findByText('Hodnota neodpovídá typu pole.')).toBeTruthy()
    expect(calls.filter((c) => c.method === 'POST')).toEqual([])
    await user.clear(screen.getByRole('textbox', { name: 'Hodnota podmínky 1' }))
    await user.type(screen.getByRole('textbox', { name: 'Hodnota podmínky 1' }), '100000')
    await user.click(screen.getByRole('button', { name: 'Přidat podmínku' }))
    await user.selectOptions(screen.getByRole('combobox', { name: 'Pole podmínky 2' }), 'consent.newsletter')
    await user.selectOptions(screen.getByRole('combobox', { name: 'Hodnota podmínky 2' }), 'granted')
    expect(await axeViolations(view.container)).toEqual([])
    await user.selectOptions(screen.getByRole('combobox', { name: 'Účel souhlasu kampaně' }), 'newsletter')
    await user.click(screen.getByRole('button', { name: 'Spočítat odběratele' }))
    expect((await screen.findByText(/^Podmínku splňuje/)).textContent).toBe('Podmínku splňuje 2 odběratelé.')
    expect(screen.getByText(/^Kampaň by šla/).textContent).toBe('Kampaň by šla 1 příjemci.')
    expect(screen.getByText('Vynechaní: bez souhlasu 0, potlačená adresa 0, zámek výmazu 1.')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Uložit' }))
    await screen.findByRole('heading', { level: 1, name: 'Velcí odběratelé' })
    expect(calls.find((c) => c.method === 'POST' && c.path === '/v1/segments')!.body).toEqual({ name: 'Velcí odběratelé', description: null, condition: { all: [{ field: 'attr.obrat', op: 'gte', value: '100000' }, { field: 'consent.newsletter', op: 'eq', value: 'granted' }] } })
  })

  it('uložený segment se načte do editoru a analytik ho jen čte', async () => {
    const { view } = await open('/segments/9a500000-0000-4000-8000-000000000001', 'Velkoobchod', { role: 'analyst' })
    expect((screen.getByRole('textbox', { name: 'Hodnota podmínky 1' }) as HTMLInputElement).value).toBe('Velkoobchod')
    expect((screen.getByRole('textbox', { name: 'Hodnota podmínky 2' }) as HTMLInputElement).value).toBe('100000')
    expect(screen.queryByRole('button', { name: 'Uložit' })).toBeNull()
    expect(await axeViolations(view.container)).toEqual([])
  })
})

describe('kampaně ve webu', () => {
  it('průvodce: povinná pole v kroku, šablona s verzí, segment s účelem a náhledem, naplánování na místní čas', async () => {
    const user = userEvent.setup()
    const { view, calls } = await open('/campaigns/new', 'Nová kampaň')
    expect(await axeViolations(view.container)).toEqual([])
    await user.click(screen.getByRole('button', { name: 'Pokračovat' }))
    expect(screen.getAllByText('Vyplňte toto pole.').length).toBe(2)
    await user.type(screen.getByRole('textbox', { name: /Název/ }), 'Lednový newsletter')
    await user.selectOptions(screen.getByRole('combobox', { name: 'Šablona' }), 'Prosincový newsletter')
    await waitFor(() => expect(screen.getByRole('combobox', { name: /Verze šablony/ })).toBeTruthy())
    await user.selectOptions(screen.getByRole('combobox', { name: /Verze šablony/ }), '1')
    await user.click(screen.getByRole('button', { name: 'Pokračovat' }))
    await screen.findByRole('heading', { level: 2, name: 'Příjemci' })
    await user.selectOptions(screen.getByRole('combobox', { name: 'Segment' }), 'Velkoobchod')
    await user.selectOptions(screen.getByRole('combobox', { name: /Účel souhlasu$/ }), 'newsletter')
    await user.click(screen.getByRole('button', { name: 'Spočítat odběratele' }))
    expect((await screen.findByText(/^Kampaň by šla/)).textContent).toBe('Kampaň by šla 1 příjemci.')
    expect(await axeViolations(view.container)).toEqual([])
    await user.click(screen.getByRole('button', { name: 'Pokračovat' }))
    await screen.findByRole('heading', { level: 2, name: 'Kontrola a odeslání' })
    expect(screen.getByText('Prosincový newsletter, verze 1')).toBeTruthy()
    await user.click(screen.getByRole('radio', { name: 'Naplánovat na čas' }))
    await user.type(screen.getByLabelText(/Datum a čas odeslání/), '2027-01-15T09:00')
    expect(await axeViolations(view.container)).toEqual([])
    await user.click(screen.getByRole('button', { name: 'Uložit a naplánovat' }))
    await screen.findByRole('heading', { level: 1, name: 'Lednový newsletter' })
    expect(screen.getByText('Naplánovaná')).toBeTruthy()
    expect(calls.find((c) => c.method === 'POST' && c.path === '/v1/campaigns')!.body).toEqual({ name: 'Lednový newsletter', template_id: '9a200000-0000-4000-8000-000000000001', template_version: 1, segment_id: '9a500000-0000-4000-8000-000000000001', purpose_key: 'newsletter' })
    expect(calls.find((c) => c.path.endsWith('/schedule'))!.body).toEqual({ send_at_local: '2027-01-15T09:00' })
  })

  it('přehled odeslané kampaně jen s počty a zrušení konceptu s potvrzením', async () => {
    const user = userEvent.setup()
    const { view } = await open('/campaigns', 'Kampaně')
    expect(await axeViolations(view.container)).toEqual([])
    await user.click(screen.getByRole('link', { name: 'Prosincový newsletter' }))
    await screen.findByRole('heading', { level: 1, name: 'Prosincový newsletter' })
    const overview = screen.getByRole('region', { name: 'Přehled' })
    expect(within(overview).getByText('Odesláno').nextElementSibling?.textContent).toMatch(/^1\s238$/)
    expect(within(overview).getByText('Mezitím bez souhlasu').nextElementSibling?.textContent).toBe('7')
    // Kliknutí a otevření jen od příjemců se souhlasem s měřením, skenery a strojová otevření zvlášť (ADR-297).
    expect(within(overview).getByRole('heading', { level: 3, name: 'Kliknutí a otevření' })).toBeTruthy()
    expect(within(overview).getByText(/Měřených zpráv: 512/)).toBeTruthy()
    const value = (label: string) => within(overview).getByText(label).nextElementSibling?.textContent
    expect([value('Zprávy s kliknutím'), value('Kliknutí celkem'), value('Kliknutí skenerů')]).toEqual(['64', '81', '37'])
    expect([value('Otevřené zprávy'), value('Otevření celkem'), value('Strojová otevření')]).toEqual(['201', '284', '143'])
    expect(within(overview).getByText(/Otevření jsou jen orientační/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Zrušit kampaň' })).toBeNull()
    expect(await axeViolations(view.container)).toEqual([])
    await user.click(screen.getByRole('link', { name: 'Zpět na kampaně' }))
    await user.click(await screen.findByRole('link', { name: 'Lednová nabídka' }))
    await screen.findByRole('heading', { level: 1, name: 'Lednová nabídka' })
    await user.click(screen.getByRole('button', { name: 'Zrušit kampaň' }))
    const dialog = await screen.findByRole('dialog', { name: 'Zrušit kampaň' })
    expect(await axeViolations(dialog)).toEqual([])
    await user.click(within(dialog).getByRole('button', { name: 'Zrušit kampaň' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.getByText('Zrušená')).toBeTruthy()
  })

  it('analytik vidí přehled bez akcí a průvodce nemá', async () => {
    await open('/campaigns/9a600000-0000-4000-8000-000000000002', 'Lednová nabídka', { role: 'analyst' })
    expect(screen.queryByRole('button', { name: 'Naplánovat' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Zrušit kampaň' })).toBeNull()
  })
})

describe('podmínka zobrazení bloku šablony', () => {
  it('blok jde omezit podmínkou nad atributem s účelem personalizace a proměnná atributu projde kontrolou', async () => {
    const user = userEvent.setup()
    const { view, calls } = await open('/templates/9a200000-0000-4000-8000-000000000001', 'Prosincový newsletter')
    await user.click(screen.getByRole('row', { name: /tlačítko: Vyzkoušet/ }))
    await user.click(await screen.findByRole('checkbox', { name: 'Zobrazit jen příjemcům, kteří splní podmínku' }))
    await user.selectOptions(screen.getByRole('combobox', { name: 'Pole podmínky 1' }), 'attr.vip')
    await user.selectOptions(screen.getByRole('combobox', { name: 'Hodnota podmínky 1' }), 'true')
    expect(await axeViolations(view.container)).toEqual([])
    await user.click(screen.getByRole('row', { name: /text: Máme pro vás/ }))
    const field = await screen.findByRole('textbox', { name: 'Text' })
    expect(screen.getAllByText(/\{\{attr\.obrat\}\}/).length).toBeGreaterThan(0)
    await user.click(field)
    await user.keyboard('{End}')
    await user.paste(' Obrat {{{{attr.obrat|neuvedeno}}')
    await user.click(screen.getByRole('button', { name: 'Uložit' }))
    expect(await screen.findByText('Uloženo jako verze 3.')).toBeTruthy()
    const patch = calls.find((c) => c.method === 'PATCH') as { body: { content: TemplateContent } }
    expect(patch.body.content.blocks[2]).toMatchObject({ type: 'button', visible_if: { all: [{ field: 'attr.vip', op: 'eq', value: true }] } })
    expect(JSON.stringify(patch.body.content.blocks[1])).toContain('"name":"attr.obrat","fallback":"neuvedeno"')
  })
})
