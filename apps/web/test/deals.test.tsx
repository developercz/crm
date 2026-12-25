import { describe, expect, it } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import { fakeApi } from './fakeApi'
import { axeViolations } from './axe'

const WRITER = ['crm:accounts:read', 'crm:deals:read', 'crm:deals:write', 'crm:users:read']
const renderApp = (fake: ReturnType<typeof fakeApi>, path: string) => render(<App api={fake.api} logout={() => {}} initialPath={path} />)
const LICENCE = '/deals/30000000-0000-4000-8000-000000000001'
const SERVIS = '/deals/30000000-0000-4000-8000-000000000002'
const stageCalls = (fake: ReturnType<typeof fakeApi>) => fake.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/stage'))
// Schvalovatel dokončí běžící schválení slevy obchodu Licence. Brána Nabídky pak platí pro Nabídku i pozdější fáze (ADR-72).
const approveDiscount = (fake: ReturnType<typeof fakeApi>) => {
  const p = fake.processes.find((x) => x.type === 'discount_approval' && x.parent_id === fake.deals[0]!.id)!
  for (const step of p.approval!.steps!) Object.assign(step, { decision: 'approved', decided_by: step.approver_id })
  Object.assign(p, { status: 'approved', version: p.version + 1 })
}

describe('pohled Obchody (UX 5)', () => {
  it('výchozí filtr otevřené, firma, fáze a částka, filtr stavu v URL', async () => {
    const fake = fakeApi({ permissions: WRITER })
    const { container } = renderApp(fake, '/deals')
    expect(await screen.findByRole('heading', { name: 'Obchody', level: 1 })).toBeTruthy()
    const row = (await screen.findByRole('rowheader', { name: 'Licence' })).closest('tr')!
    expect(within(row).getByText('Firma 00')).toBeTruthy()
    expect(await within(row).findByText('Kvalifikace')).toBeTruthy()
    expect(screen.queryByRole('rowheader', { name: 'Servis' })).toBeNull()
    expect(await axeViolations(container)).toEqual([])

    await userEvent.click(screen.getByRole('button', { name: /Stav/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'Vyhrané' }))
    expect(await screen.findByRole('rowheader', { name: 'Servis' })).toBeTruthy()
    expect(fake.calls.filter((c) => c.path === '/v1/deals').at(-1)!.query).toMatchObject({ status: 'won' })
  })
})

describe('stránka obchodu a pruh fází (UX 6.4)', () => {
  it('pruh fází ukazuje stav fází a bránu, přesun do další fáze pošle If-Match', async () => {
    const fake = fakeApi({ permissions: WRITER })
    const { container } = renderApp(fake, LICENCE)
    expect(await screen.findByRole('heading', { name: 'Licence', level: 1 })).toBeTruthy()
    const bar = screen.getByRole('navigation', { name: 'Pruh fází' })
    expect(within(bar).getByRole('button', { name: /Kvalifikace, aktuální fáze/ }).getAttribute('aria-current')).toBe('step')
    // Stav bran z API: zámek má jen fáze s nesplněnou branou a popis říká, co chybí (ADR-119).
    expect(await within(bar).findByRole('button', { name: /Nabídka, budoucí fáze, Chybí: schválení slevy běží/ })).toBeTruthy()
    expect(within(bar).getByRole('button', { name: /Kvalifikace/ }).textContent).not.toContain('Chybí')
    expect(await axeViolations(container)).toEqual([])

    // Schválení mezitím doběhne. Přechod brány vyhodnotí znovu, takže projde, i když pruh ukázal stav před schválením (getDealGates).
    approveDiscount(fake)
    await userEvent.click(within(bar).getByRole('button', { name: /Jednání/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Přesunout do fáze Jednání' }))
    await waitFor(() => expect(within(bar).getByRole('button', { name: /Jednání, aktuální fáze/ })).toBeTruthy())
    expect(stageCalls(fake).map((c) => [c.body, (c.opts as { ifMatch: number }).ifMatch])).toEqual([[{ stage_id: '40000000-0000-4000-8000-000000000003' }, 1]])

    await userEvent.click(screen.getByRole('tab', { name: 'Historie' }))
    expect(await screen.findByText('Kvalifikace → Jednání')).toBeTruthy()
  })

  it('výběr fáze s nesplněnou branou ukáže, co chybí, s odkazem na podproces', async () => {
    const fake = fakeApi({ permissions: WRITER })
    renderApp(fake, LICENCE)
    const bar = await screen.findByRole('navigation', { name: 'Pruh fází' })
    await userEvent.click(await within(bar).findByRole('button', { name: /Jednání.*Chybí/ }))
    const status = await screen.findByText('Do vybrané fáze teď obchod nepustí brány:')
    const box = status.closest('[role="status"]')!
    expect(within(box as HTMLElement).getByText(/schválení slevy běží/)).toBeTruthy()
    expect(within(box as HTMLElement).getByRole('link', { name: 'otevřít podproces' }).getAttribute('href')).toBe('/processes/70000000-0000-4000-8000-000000000012')
  })

  it('nesplněná brána: 409 ukáže seznam bran z odpovědi', async () => {
    const fake = fakeApi({ permissions: WRITER })
    renderApp(fake, LICENCE)
    const bar = await screen.findByRole('navigation', { name: 'Pruh fází' })
    await userEvent.click(within(bar).getByRole('button', { name: /Nabídka/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Přesunout do fáze Nabídka' }))
    const alert = await screen.findByRole('alert')
    // Titulek a detail jako z API, bez interních odkazů na rozhodnutí.
    expect(within(alert).getByText('Přechod stavu není povolen')).toBeTruthy()
    expect(within(alert).getByText('Nesplněné brány')).toBeTruthy()
    expect(alert.textContent).not.toMatch(/ADR/)
    expect(within(alert).getByRole('listitem').textContent).toBe('Chybí schválení slevy')
  })

  it('prohra vyžaduje důvod z číselníku, skutečná částka výhry se jen ukáže', async () => {
    const fake = fakeApi({ permissions: WRITER })
    renderApp(fake, LICENCE)
    const bar = await screen.findByRole('navigation', { name: 'Pruh fází' })
    await userEvent.click(within(bar).getByRole('button', { name: /Uzavření/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Uzavřít obchod' }))
    const dialog = await screen.findByRole('dialog', { name: 'Uzavřít obchod' })
    expect(within(dialog).getByText(/Skutečná částka bude 125\s000,00\sKč/)).toBeTruthy()
    expect(await axeViolations(dialog)).toEqual([])

    await userEvent.click(within(dialog).getByRole('radio', { name: 'Prohra' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uzavřít jako prohru' }))
    expect(stageCalls(fake)).toHaveLength(0)
    await userEvent.click(within(dialog).getByRole('button', { name: /Důvod prohry/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'Cena' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uzavřít jako prohru' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(stageCalls(fake)[0]!.body).toMatchObject({ stage_id: '40000000-0000-4000-8000-000000000005', loss_reason_code: 'price' })
    expect((stageCalls(fake)[0]!.body as { closed_at: string }).closed_at).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(await within(bar).findByRole('button', { name: /Prohráno, aktuální fáze/ })).toBeTruthy()
    // Tlačítko, které dialog otevřelo, po uzavření zmizelo. Fokus se vrátí na nadpis, ne na začátek stránky (WCAG 2.4.3).
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Licence', level: 1 })))
  })

  it('titulek karty nese nadpis obrazovky a přechod na záznam přesune fokus na jeho nadpis (WCAG 2.4.2, 2.4.3)', async () => {
    const fake = fakeApi({ permissions: WRITER })
    renderApp(fake, '/deals')
    await screen.findByRole('rowheader', { name: /Licence/ })
    await waitFor(() => expect(document.title).toBe('Obchody · CRM'))
    await userEvent.click(screen.getByRole('rowheader', { name: /Licence/ }))
    const h1 = await screen.findByRole('heading', { name: 'Licence', level: 1 })
    await waitFor(() => expect(document.title).toBe('Licence · CRM'))
    await waitFor(() => expect(document.activeElement).toBe(h1))
  })

  it('znovuotevření jen s oprávněním a s povinným důvodem', async () => {
    const reader = fakeApi({ permissions: WRITER })
    renderApp(reader, SERVIS)
    const bar = await screen.findByRole('navigation', { name: 'Pruh fází' })
    await userEvent.click(within(bar).getByRole('button', { name: /Jednání/ }))
    expect(screen.getByText('Uzavřený obchod nemůžete znovu otevřít.')).toBeTruthy()
  })

  it('znovuotevření do otevřené fáze s důvodem', async () => {
    const fake = fakeApi({ permissions: [...WRITER, 'crm:deals:reopen'] })
    renderApp(fake, SERVIS)
    const bar = await screen.findByRole('navigation', { name: 'Pruh fází' })
    await userEvent.click(within(bar).getByRole('button', { name: /Jednání/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Znovu otevřít do fáze Jednání' }))
    const dialog = await screen.findByRole('dialog', { name: 'Znovu otevřít obchod' })
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Důvod změny/ }), 'Zákazník se vrátil')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Znovu otevřít' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(stageCalls(fake)[0]!.body).toEqual({ stage_id: '40000000-0000-4000-8000-000000000003', reason: 'Zákazník se vrátil' })
    expect(await within(bar).findByRole('button', { name: /Jednání, aktuální fáze/ })).toBeTruthy()
  })

  it('souběžná změna: 412 nabídne načtení znovu', async () => {
    const fake = fakeApi({ permissions: WRITER })
    approveDiscount(fake)
    renderApp(fake, LICENCE)
    const bar = await screen.findByRole('navigation', { name: 'Pruh fází' })
    ;(fake.deals[0] as { version: number }).version = 2
    await userEvent.click(within(bar).getByRole('button', { name: /Jednání/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Přesunout do fáze Jednání' }))
    const alert = await screen.findByRole('alert')
    await userEvent.click(within(alert).getByRole('button', { name: 'Načíst znovu' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    await userEvent.click(within(bar).getByRole('button', { name: /Jednání/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Přesunout do fáze Jednání' }))
    await waitFor(() => expect(within(bar).getByRole('button', { name: /Jednání, aktuální fáze/ })).toBeTruthy())
    expect(stageCalls(fake).map((c) => (c.opts as { ifMatch: number }).ifMatch)).toEqual([1, 2])
  })
})

describe('založení, úprava a pozastavení obchodu', () => {
  it('změna pipeline nabídne jen fáze bez bran a pošle důvod s If-Match (ADR-87)', async () => {
    const fake = fakeApi({ permissions: WRITER })
    renderApp(fake, LICENCE)
    await userEvent.click(await screen.findByRole('button', { name: 'Změnit pipeline' }))
    const dialog = await screen.findByRole('dialog', { name: 'Změnit pipeline obchodu' })
    expect(await axeViolations(dialog)).toEqual([])
    await userEvent.click(within(dialog).getByRole('button', { name: /Fáze/ }))
    expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual(['Poptávka', 'Analýza'])
    await userEvent.click(screen.getByRole('option', { name: 'Analýza' }))
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Důvod změny/ }), 'Projektový prodej')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Změnit pipeline' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const post = fake.calls.find((c) => c.path.endsWith('/pipeline'))!
    expect([post.body, (post.opts as { ifMatch: number }).ifMatch]).toEqual([{ pipeline_id: '50000000-0000-4000-8000-000000000002', stage_id: '41000000-0000-4000-8000-000000000002', reason: 'Projektový prodej' }, 1])
    expect(await screen.findByRole('button', { name: /Analýza, aktuální fáze/ })).toBeTruthy()
  })

  it('nový obchod ze stránky firmy: fáze jen před první branou, částka s desetinnou čárkou', async () => {
    const fake = fakeApi({ permissions: WRITER })
    renderApp(fake, `/accounts/${fake.accounts[0]!.id}`)
    await userEvent.click(await screen.findByRole('tab', { name: 'Související' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Nový obchod' }))
    const dialog = await screen.findByRole('dialog', { name: 'Nový obchod' })
    expect(within(dialog).queryByRole('combobox', { name: /Firma/ })).toBeNull()
    await userEvent.click(within(dialog).getByRole('button', { name: /Fáze/ }))
    expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual(['Kvalifikace'])
    await userEvent.keyboard('{Escape}')
    expect(await axeViolations(dialog)).toEqual([])
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Název/ }), 'Rozšíření licencí')
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Částka/ }), '12 500,5')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Založit obchod' }))
    expect(await screen.findByRole('heading', { name: 'Rozšíření licencí', level: 1 })).toBeTruthy()
    const post = fake.calls.find((c) => c.method === 'POST' && c.path === '/v1/deals')!
    expect(post.body).toEqual({
      name: 'Rozšíření licencí',
      account_id: fake.accounts[0]!.id,
      pipeline_id: '50000000-0000-4000-8000-000000000001',
      stage_id: '40000000-0000-4000-8000-000000000001',
      amount: { amount: '12500.50', currency: 'CZK' },
      owner_id: fake.ME,
    })
  })

  it('nový obchod z pohledu vybere firmu hledáním', async () => {
    const fake = fakeApi({ permissions: WRITER })
    renderApp(fake, '/deals')
    await userEvent.click(await screen.findByRole('button', { name: 'Nový obchod' }))
    const dialog = await screen.findByRole('dialog', { name: 'Nový obchod' })
    await userEvent.type(within(dialog).getByRole('combobox', { name: /Firma/ }), 'Firma 07')
    await userEvent.click(await screen.findByRole('option', { name: 'Firma 07' }))
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Název/ }), 'Servis')
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Částka/ }), '1000')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Založit obchod' }))
    await screen.findByRole('heading', { name: 'Servis', level: 1 })
    expect(fake.calls.find((c) => c.method === 'POST' && c.path === '/v1/deals')!.body).toMatchObject({ account_id: fake.accounts[7]!.id, amount: { amount: '1000.00', currency: 'CZK' } })
  })

  it('úprava posílá jen změněná pole s If-Match', async () => {
    const fake = fakeApi({ permissions: WRITER })
    renderApp(fake, LICENCE)
    await userEvent.click(await screen.findByRole('button', { name: 'Upravit' }))
    const amount = screen.getByRole('textbox', { name: /Částka/ })
    expect((amount as HTMLInputElement).value).toBe('125000,00')
    await userEvent.clear(amount)
    await userEvent.type(amount, '130000')
    await userEvent.click(screen.getByRole('button', { name: 'Uložit' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Uložit' })).toBeNull())
    const patch = fake.calls.find((c) => c.method === 'PATCH')!
    expect([patch.body, (patch.opts as { ifMatch: number }).ifMatch]).toEqual([{ amount: { amount: '130000.00', currency: 'CZK' } }, 1])
  })

  it('konflikt při úpravě porovná moje hodnoty s aktuálními a označí změnu jiného uživatele (UX 9)', async () => {
    const fake = fakeApi({ permissions: WRITER })
    renderApp(fake, LICENCE)
    await userEvent.click(await screen.findByRole('button', { name: 'Upravit' }))
    Object.assign(fake.deals[0]!, { amount: { amount: '140000.00', currency: 'CZK' }, version: 2 })
    const amount = screen.getByRole('textbox', { name: /Částka/ })
    await userEvent.clear(amount)
    await userEvent.type(amount, '130000')
    await userEvent.click(screen.getByRole('button', { name: 'Uložit' }))
    const alert = await screen.findByRole('alert')
    const row = (await within(alert).findByRole('rowheader', { name: 'Částka' })).closest('tr')!
    expect(within(row).getByText(/^130\s000,00\sKč$/)).toBeTruthy()
    expect(within(row).getByText(/^140\s000,00\sKč$/)).toBeTruthy()
    expect(within(row).getByText(/změnil někdo jiný/)).toBeTruthy()
    await userEvent.click(within(alert).getByRole('button', { name: /Přepsat/ }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(fake.calls.filter((c) => c.method === 'PATCH').map((c) => (c.opts as { ifMatch: number }).ifMatch)).toEqual([1, 2])
  })

  it('pozastavení s datem a důvodem zamkne pruh fází, obnovení ho odemkne', async () => {
    const fake = fakeApi({ permissions: WRITER })
    renderApp(fake, LICENCE)
    await userEvent.click(await screen.findByRole('button', { name: 'Pozastavit' }))
    const dialog = await screen.findByRole('dialog', { name: 'Pozastavit obchod' })
    await userEvent.type(within(dialog).getByLabelText(/Obnovit dne/), '2099-01-31')
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Důvod pozastavení/ }), 'Čeká na rozpočet')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Pozastavit' }))
    expect(await screen.findByText(/Pozastaveno do 31\. 1\. 2099/)).toBeTruthy()
    const bar = screen.getByRole('navigation', { name: 'Pruh fází' })
    expect((within(bar).getByRole('button', { name: /Jednání/ }) as HTMLButtonElement).disabled).toBe(true)
    expect(fake.calls.find((c) => c.path.endsWith('/hold'))!.body).toEqual({ on_hold: true, on_hold_until: '2099-01-31', reason: 'Čeká na rozpočet' })

    await userEvent.click(screen.getByRole('button', { name: 'Obnovit' }))
    await waitFor(() => expect(screen.queryByText(/Pozastaveno do/)).toBeNull())
    expect((within(bar).getByRole('button', { name: /Jednání/ }) as HTMLButtonElement).disabled).toBe(false)
  })
})

describe('tabule pipeline (UX 5, 6.4)', () => {
  it('sloupce podle otevřených fází s počtem a součtem, přepínač v URL', async () => {
    const fake = fakeApi({ permissions: WRITER })
    const { container } = renderApp(fake, '/deals?view=board')
    const column = await screen.findByRole('region', { name: /Kvalifikace/ })
    expect(within(column).getByText('Licence')).toBeTruthy()
    expect(within(column).getByText(/1 obchod · 125\s000,00\sKč/)).toBeTruthy()
    expect(screen.getByRole('region', { name: /Nabídka/ })).toBeTruthy()
    expect(screen.queryByRole('region', { name: /Vyhráno/ })).toBeNull()
    expect(screen.getByRole('link', { name: 'Tabule' }).getAttribute('aria-current')).toBe('page')
    expect(fake.calls.find((c) => c.path === '/v1/deals')!.query).toMatchObject({ status: 'open', pipeline_id: '50000000-0000-4000-8000-000000000001' })
    expect(await axeViolations(container)).toEqual([])
  })

  it('přesun tlačítkem pošle přechod s If-Match a karta se přesune', async () => {
    const fake = fakeApi({ permissions: WRITER })
    approveDiscount(fake)
    renderApp(fake, '/deals?view=board')
    await screen.findByRole('region', { name: /Kvalifikace/ })
    await userEvent.click(screen.getByRole('button', { name: 'Přesunout obchod Licence' }))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Jednání' }))
    await waitFor(() => expect(within(screen.getByRole('region', { name: /Jednání/ })).getByText('Licence')).toBeTruthy())
    expect(stageCalls(fake).map((c) => [c.body, (c.opts as { ifMatch: number }).ifMatch])).toEqual([[{ stage_id: '40000000-0000-4000-8000-000000000003' }, 1]])
  })

  it('odmítnutý přesun přes bránu nechá kartu na místě a ukáže důvod', async () => {
    const fake = fakeApi({ permissions: WRITER })
    renderApp(fake, '/deals?view=board')
    await screen.findByRole('region', { name: /Kvalifikace/ })
    await userEvent.click(screen.getByRole('button', { name: 'Přesunout obchod Licence' }))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Nabídka' }))
    expect(await screen.findByText('Obchod Licence zůstal ve své fázi.')).toBeTruthy()
    expect(within(screen.getByRole('alert')).getByRole('listitem').textContent).toBe('Chybí schválení slevy')
    expect(within(screen.getByRole('region', { name: /Kvalifikace/ })).getByText('Licence')).toBeTruthy()
  })

  it('součty sloupce po měnách a pozastavený obchod bez tlačítka Přesunout', async () => {
    const fake = fakeApi({ permissions: WRITER })
    renderApp(fake, '/deals?view=board')
    const column = await screen.findByRole('region', { name: /Jednání/ })
    expect(within(column).getByText(/2 obchody · 9\s800,00\s€ · 210\s000,00\sKč/)).toBeTruthy()
    expect(within(column).queryByRole('button', { name: 'Přesunout obchod Servisní smlouva 2027' })).toBeNull()
  })

  it('bez oprávnění k zápisu karty nejdou přesunout', async () => {
    renderApp(fakeApi({ permissions: ['crm:deals:read', 'crm:users:read'] }), '/deals?view=board')
    await screen.findByRole('region', { name: /Kvalifikace/ })
    expect(screen.queryByRole('button', { name: /Přesunout obchod/ })).toBeNull()
  })
})

describe('pozdě načtení uživatelé', () => {
  it('tabule i seznam doplní jméno vlastníka, i když uživatelé přijdou až po obchodech', async () => {
    const board = fakeApi({ permissions: WRITER, slowUsers: true })
    const { unmount } = renderApp(board, '/deals?view=board')
    const card = await screen.findByRole('row', { name: /Licence/ })
    await waitFor(() => expect(card.textContent).toContain('Marie Horáková'))
    unmount()
    renderApp(fakeApi({ permissions: WRITER, slowUsers: true }), '/deals')
    const row = (await screen.findByRole('rowheader', { name: 'Licence' })).closest('tr')!
    await waitFor(() => expect(row.textContent).toContain('Marie Horáková'))
  })
})
