import { describe, expect, it } from 'vitest'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import { fakeApi } from './fakeApi'
import { axeViolations } from './axe'

const ADMIN = ['crm:settings:admin', 'crm:users:read', 'crm:accounts:read']
const renderApp = (fake: ReturnType<typeof fakeApi>, path: string) => render(<App api={fake.api} logout={() => {}} initialPath={path} />)

describe('nastavení (UX 12)', () => {
  it('bez oprávnění ke správě nabídne Nastavení jen kurzy měn a s vypnutým konektorem kurzů nic', async () => {
    renderApp(fakeApi({ permissions: ['crm:accounts:read', 'crm:users:read'] }), '/accounts')
    await userEvent.click(await screen.findByRole('link', { name: 'Nastavení' }))
    expect(await screen.findByRole('heading', { name: 'Kurzy měn', level: 2 })).toBeTruthy()
    const nav = screen.getByRole('navigation', { name: 'Sekce nastavení' })
    expect(within(nav).getAllByRole('link').map((l) => l.textContent)).toEqual(['Kurzy měn'])
    cleanup()
    renderApp(fakeApi({ permissions: ['crm:accounts:read', 'crm:users:read'], disabledModules: ['fx'] }), '/accounts')
    await screen.findByRole('navigation', { name: 'Navigace' })
    expect(screen.queryByRole('link', { name: 'Nastavení' })).toBeNull()
  })

  it('politiky: aktuální a výchozí hodnota, způsob vyhodnocení, změna posílá jen změněné hodnoty s důvodem a If-Match', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    const { container } = renderApp(fake, '/settings')
    expect(await screen.findByRole('heading', { name: 'Politiky', level: 2 })).toBeTruthy()
    expect(await screen.findByText(/Naposledy změnil Petr Svoboda/)).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Nedostupný schvalovatel' })).toBeTruthy()
    expect(screen.getAllByText(/Podproces si hodnotu uloží při spuštění: Schválení slevy/).length).toBeGreaterThan(0)
    expect(await axeViolations(container)).toEqual([])

    await userEvent.click(screen.getByRole('button', { name: 'Upravit' }))
    await userEvent.click(screen.getByRole('switch', { name: /Znovuotevření uzavřeného obchodu/ }))
    const hours = screen.getByRole('textbox', { name: 'Lhůta první reakce na lead' })
    await userEvent.clear(hours)
    await userEvent.type(hours, '8')
    expect(screen.getByText('2 změněné politiky')).toBeTruthy()
    await userEvent.type(screen.getByRole('textbox', { name: /Důvod změny/ }), 'Rozhodnutí vedení obchodu')
    await userEvent.click(screen.getByRole('button', { name: 'Uložit' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Uložit' })).toBeNull())
    const patch = fake.calls.find((c) => c.method === 'PATCH' && c.path === '/v1/settings/policies')!
    expect([patch.body, (patch.opts as { ifMatch: number }).ifMatch]).toEqual([{ values: { deal_reopen_enabled: false, lead_first_response_hours: 8 }, reason: 'Rozhodnutí vedení obchodu' }, 3])
    expect(await screen.findByText(/Naposledy změnil Jana Nováková/)).toBeTruthy()
  })

  it('číselníky: neaktivní položky jsou vidět, nová položka a deaktivace s If-Match', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    const { container } = renderApp(fake, '/settings/reason-codes')
    await userEvent.click(await screen.findByRole('tab', { name: 'Důvody prohry obchodu' }))
    expect(await screen.findByRole('rowheader', { name: 'Bez rozhodnutí' })).toBeTruthy()
    expect(within(screen.getByRole('rowheader', { name: 'Bez rozhodnutí' }).closest('tr')!).getByText('Neaktivní')).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])

    await userEvent.click(screen.getByRole('button', { name: 'Nová položka' }))
    let dialog = await screen.findByRole('dialog', { name: 'Nová položka číselníku' })
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Kód/ }), 'Termín')
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Popis/ }), 'Nevyhovující termín')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uložit' }))
    expect(await within(dialog).findByText(/Kód začíná malým písmenem/)).toBeTruthy()
    await userEvent.clear(within(dialog).getByRole('textbox', { name: /Kód/ }))
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Kód/ }), 'timing')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uložit' }))
    expect(await screen.findByRole('rowheader', { name: 'Nevyhovující termín' })).toBeTruthy()
    expect(fake.calls.find((c) => c.method === 'POST' && c.path === '/v1/settings/reason-codes')!.body).toEqual({ list: 'deal_loss', code: 'timing', label: 'Nevyhovující termín', order: 0, active: true })

    await userEvent.click(screen.getByRole('button', { name: 'Upravit Cena' }))
    dialog = await screen.findByRole('dialog', { name: 'Upravit položku číselníku' })
    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'Aktivní' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uložit' }))
    await waitFor(() => expect(within(screen.getByRole('rowheader', { name: 'Cena' }).closest('tr')!).getByText('Neaktivní')).toBeTruthy())
    const patch = fake.calls.find((c) => c.method === 'PATCH')!
    expect([patch.path, patch.body, (patch.opts as { ifMatch: number }).ifMatch]).toEqual(['/v1/settings/reason-codes/deal_loss/price', { active: false }, 1])
  })
})

describe('editor pipeline (UX 12)', () => {
  it('nová pipeline: pravidla hlídá hned a uložení pošle pořadí a brány', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    const { container } = renderApp(fake, '/settings/pipelines/new')
    expect(await screen.findByRole('heading', { name: 'Nová pipeline', level: 2 })).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])
    await userEvent.type(screen.getByRole('textbox', { name: 'Název' }), 'Projekty')
    const first = screen.getByRole('listitem', { name: 'Kvalifikace' })
    await userEvent.click(within(first).getByRole('checkbox', { name: 'Brána: předprodej' }))
    expect(screen.getByText('První otevřená fáze nesmí mít bránu, vzniká v ní obchod.')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Uložit' }) as HTMLButtonElement).disabled).toBe(true)
    await userEvent.click(within(first).getByRole('checkbox', { name: 'Brána: předprodej' }))

    await userEvent.click(screen.getByRole('button', { name: 'Přidat fázi' }))
    const added = screen.getByRole('listitem', { name: 'Fáze 2' })
    await userEvent.type(within(added).getByRole('textbox', { name: /Název fáze/ }), 'Analýza')
    await userEvent.click(within(screen.getByRole('listitem', { name: 'Analýza' })).getByRole('checkbox', { name: 'Brána: předprodej' }))
    await userEvent.click(screen.getByRole('button', { name: 'Uložit' }))
    expect(await screen.findByRole('heading', { name: 'Pipeline Projekty', level: 2 })).toBeTruthy()
    const post = fake.calls.find((c) => c.method === 'POST' && c.path === '/v1/pipelines')!.body as { name: string; stages: { name: string; order: number; gates: unknown[] }[] }
    expect(post.name).toBe('Projekty')
    expect(post.stages.map((s) => [s.name, s.order, s.gates])).toEqual([
      ['Kvalifikace', 10, []],
      ['Analýza', 20, [{ process_type: 'presales', required_outcome: 'completed' }]],
      ['Vyhráno', 30, []],
      ['Prohráno', 40, []],
    ])
  })

  it('úprava existující pipeline: fázi nejde odebrat, jen archivovat, PUT s If-Match', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    renderApp(fake, '/settings/pipelines/50000000-0000-4000-8000-000000000001')
    const stage = await screen.findByRole('listitem', { name: 'Jednání' })
    expect(within(stage).queryByRole('button', { name: /Odebrat/ })).toBeNull()
    await userEvent.click(within(stage).getByRole('checkbox', { name: 'Archivovaná' }))
    await userEvent.click(within(stage).getByRole('button', { name: 'Posunout fázi Jednání výš' }))
    await userEvent.click(screen.getByRole('button', { name: 'Uložit' }))
    await waitFor(() => expect(fake.calls.some((c) => c.method === 'PUT')).toBe(true))
    const put = fake.calls.find((c) => c.method === 'PUT')!
    const stages = (put.body as { stages: { name: string; archived: boolean; id?: string }[] }).stages
    expect(stages.map((s) => s.name)).toEqual(['Kvalifikace', 'Jednání', 'Nabídka', 'Vyhráno', 'Prohráno'])
    expect(stages[1]).toMatchObject({ archived: true, id: '40000000-0000-4000-8000-000000000003' })
    expect((put.opts as { ifMatch: number }).ifMatch).toBe(1)
  })
})

describe('role a oprávnění (UX 12, ADR-78, ADR-90)', () => {
  it('matice s citlivými oprávněními a čekající žádost jiného správce ke schválení', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    const { container } = renderApp(fake, '/settings/roles')
    expect(await screen.findByRole('table', { name: 'Oprávnění rolí' })).toBeTruthy()
    const row = screen.getByRole('rowheader', { name: /Čtení auditu/ }).closest('tr')!
    expect(within(row).getByText('citlivé')).toBeTruthy()
    const request = screen.getByRole('article', { name: 'Žádost o změnu role Manažer' })
    expect(within(request).getByText('Přidat: Čtení auditu')).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])
    await userEvent.click(within(request).getByRole('button', { name: 'Schválit' }))
    await waitFor(() => expect(screen.queryByRole('article', { name: 'Žádost o změnu role Manažer' })).toBeNull())
    const decision = fake.calls.find((c) => c.path.endsWith('/decision'))!
    expect([decision.body, (decision.opts as { ifMatch: number }).ifMatch]).toEqual([{ decision: 'approve' }, 1])
  })

  it('změna role: necitlivá část platí hned, citlivá vytvoří žádost, kterou žadatel jen stáhne', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    renderApp(fake, '/settings/roles')
    await userEvent.click(await screen.findByRole('button', { name: 'Upravit roli Obchodník' }))
    await userEvent.click(screen.getByRole('checkbox', { name: /Čtení nákupních cen a marže/ }))
    expect(screen.getByText(/vytvoří žádost, kterou musí schválit jiný správce/)).toBeTruthy()
    await userEvent.click(screen.getByRole('checkbox', { name: /Znovuotevření uzavřeného obchodu/ }))
    await userEvent.type(screen.getByRole('textbox', { name: /Důvod změny/ }), 'Pilot marže')
    await userEvent.click(screen.getByRole('button', { name: 'Uložit' }))
    expect(await screen.findByText(/Necitlivé změny platí/)).toBeTruthy()
    const put = fake.calls.find((c) => c.method === 'PUT')!
    expect(put.path).toBe('/v1/settings/roles/sales')
    expect((put.body as { permissions: string[] }).permissions).toEqual(expect.arrayContaining(['crm:products:cost', 'crm:deals:reopen']))
    await userEvent.click(screen.getByRole('button', { name: 'Hotovo' }))
    const own = await screen.findByRole('article', { name: 'Žádost o změnu role Obchodník' })
    expect(within(own).queryByRole('button', { name: 'Schválit' })).toBeNull()
    expect(within(own).getByRole('button', { name: 'Stáhnout žádost' })).toBeTruthy()
  })

  it('roli Admin nejde odebrat správu nastavení', async () => {
    renderApp(fakeApi({ permissions: ADMIN }), '/settings/roles')
    await userEvent.click(await screen.findByRole('button', { name: 'Upravit roli Admin' }))
    expect((screen.getByRole('checkbox', { name: /Číselníky, pravidla slev/ }) as HTMLInputElement).disabled).toBe(true)
  })
})

describe('pravidla slev (UX 12, ADR-50, ADR-77, ADR-81)', () => {
  it('bez crm:products:cost je podmínka marže skrytá a při uložení se neodešle', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    const { container } = renderApp(fake, '/settings/discount-rules')
    const row = (await screen.findByRole('rowheader', { name: 'Úroveň 2' })).closest('tr')!
    expect(within(row).getByText(/sleva aspoň 15\s?% nebo sleva aspoň 50\s000,00\sKč, 2\s000,00\s€, 8\s500,00\sPLN, 1\s700,00\s£ nebo 2\s200,00\sUS\$ nebo Podmínka marže, skryto/)).toBeTruthy()
    expect(within(row).getByText('fronta role Admin')).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])
    await userEvent.click(within(row).getByRole('button', { name: 'Upravit pravidlo úrovně 2' }))
    const dialog = await screen.findByRole('dialog', { name: 'Pravidlo úrovně 2' })
    expect(within(dialog).queryByRole('textbox', { name: /Marže/ })).toBeNull()
    expect(within(dialog).getByText(/podmínku marže, kterou bez oprávnění/)).toBeTruthy()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uložit' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const put = fake.calls.find((c) => c.method === 'PUT')!
    expect(put.body).not.toHaveProperty('max_margin_percent')
    expect(put.body).toMatchObject({ level: 2, min_discount_percent: 15, min_discount_amounts: [{ amount: '50000.00', currency: 'CZK' }, { amount: '2000.00', currency: 'EUR' }, { amount: '8500.00', currency: 'PLN' }, { amount: '1700.00', currency: 'GBP' }, { amount: '2200.00', currency: 'USD' }], approver: { kind: 'role', role: 'admin' } })
  })

  it('měna přidaná do politiky bez prahu má u pravidla štítek a uložení si práh vyžádá (ADR-181)', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    const current = await fake.api.get<{ version: number }>('/v1/settings/policies')
    await fake.api.patch('/v1/settings/policies', { values: { allowed_currencies: ['CZK', 'EUR', 'PLN', 'GBP', 'USD', 'CHF'] }, reason: 'Švýcarsko' }, { ifMatch: current.version })
    renderApp(fake, '/settings/discount-rules')
    const row = (await screen.findByRole('rowheader', { name: 'Úroveň 2' })).closest('tr')!
    expect(within(row).getByText(/Bez prahu pro CHF, sleva v této měně vždy vyžaduje schválení/)).toBeTruthy()
    // Pravidlo jen s procentem práh nepotřebuje.
    const first = (await screen.findByRole('rowheader', { name: 'Úroveň 1' })).closest('tr')!
    expect(within(first).queryByText(/Bez prahu/)).toBeNull()
    await userEvent.click(within(row).getByRole('button', { name: 'Upravit pravidlo úrovně 2' }))
    const dialog = await screen.findByRole('dialog', { name: 'Pravidlo úrovně 2' })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uložit' }))
    expect(await within(dialog).findByText('Práh částky zadejte pro všechny povolené měny, chybí CHF.')).toBeTruthy()
    await userEvent.type(within(dialog).getByRole('textbox', { name: 'Sleva aspoň v CHF' }), '1800')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uložit' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(fake.calls.find((c) => c.method === 'PUT')!.body).toMatchObject({ min_discount_amounts: expect.arrayContaining([{ amount: '1800.00', currency: 'CHF' }]) })
  })

  it('nové pravidlo: práh částky pro všechny měny a aspoň jedna podmínka', async () => {
    const fake = fakeApi({ permissions: [...ADMIN, 'crm:products:cost'] })
    renderApp(fake, '/settings/discount-rules')
    await userEvent.click(await screen.findByRole('button', { name: 'Nové pravidlo' }))
    const dialog = await screen.findByRole('dialog', { name: 'Nové pravidlo' })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uložit' }))
    expect(await within(dialog).findByText('Pravidlo potřebuje aspoň jednu podmínku.')).toBeTruthy()
    await userEvent.type(within(dialog).getByRole('textbox', { name: 'Sleva aspoň v CZK' }), '100 000')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uložit' }))
    expect(await within(dialog).findByText('Práh částky zadejte pro všechny povolené měny, chybí EUR, PLN, GBP a USD.')).toBeTruthy()
    await userEvent.type(within(dialog).getByRole('textbox', { name: 'Sleva aspoň v EUR' }), '4000')
    await userEvent.type(within(dialog).getByRole('textbox', { name: 'Sleva aspoň v PLN' }), '17 000')
    await userEvent.type(within(dialog).getByRole('textbox', { name: 'Sleva aspoň v GBP' }), '3400')
    await userEvent.type(within(dialog).getByRole('textbox', { name: 'Sleva aspoň v USD' }), '4500')
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Marže nejvýš/ }), '12,5')
    await userEvent.clear(within(dialog).getByRole('textbox', { name: 'Úroveň' }))
    await userEvent.type(within(dialog).getByRole('textbox', { name: 'Úroveň' }), '3')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uložit' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(fake.calls.find((c) => c.method === 'POST' && c.path === '/v1/settings/discount-rules')!.body).toEqual({
      level: 3,
      combine: 'any',
      min_discount_percent: null,
      min_discount_amounts: [
        { amount: '100000.00', currency: 'CZK' },
        { amount: '4000.00', currency: 'EUR' },
        { amount: '17000.00', currency: 'PLN' },
        { amount: '3400.00', currency: 'GBP' },
        { amount: '4500.00', currency: 'USD' },
      ],
      max_margin_percent: 12.5,
      approver: { kind: 'manager_level', manager_level: 1 },
      sla_hours: null,
      active: true,
    })
  })
})

describe('definice podprocesů (UX 12, ADR-54)', () => {
  it('uložení vytvoří novou verzi a editor hlídá pravidla fází', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    const { container } = renderApp(fake, '/settings/definitions')
    await userEvent.click(await screen.findByRole('rowheader', { name: 'Předprodej' }))
    expect(await screen.findByRole('heading', { name: 'Předprodej, verze 1' })).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])
    const last = screen.getByRole('listitem', { name: 'Dokončeno' })
    await userEvent.click(within(last).getByRole('button', { name: /Výsledek po dokončení/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'Schváleno' }))
    expect(screen.getByText(/Poslední fáze musí mít výsledek Dokončeno/)).toBeTruthy()
    await userEvent.click(within(last).getByRole('button', { name: /Výsledek po dokončení/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'Dokončeno' }))
    const first = screen.getByRole('listitem', { name: 'Analýza' })
    await userEvent.click(within(first).getByRole('button', { name: /Řešitel/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'fronta role Manažer' }))
    await userEvent.click(screen.getByRole('button', { name: 'Uložit novou verzi' }))
    expect(await screen.findByText(/Nová verze je uložená/)).toBeTruthy()
    const put = fake.calls.find((c) => c.method === 'PUT' && c.path.startsWith('/v1/process-definitions/'))!
    expect((put.opts as { ifMatch: number }).ifMatch).toBe(1)
    expect((put.body as { stages: { name: string; assignee_role: string | null; order: number }[] }).stages[0]).toMatchObject({ name: 'Analýza', assignee_role: 'manager', order: 10 })
  })

  // Role řešitelů (ADR-175). Fronta role musí patřit mezi role řešitelů, uloží se seznam ve stálém pořadí výčtu.
  it('role řešitelů se uloží a fronta mimo ně je chyba', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    renderApp(fake, '/settings/definitions/71000000-0000-4000-8000-000000000001')
    expect(await screen.findByRole('heading', { name: 'Předprodej, verze 1' })).toBeTruthy()
    const roles = screen.getByRole('group', { name: 'Role řešitelů' })
    expect(within(roles).getAllByRole('checkbox').filter((c) => (c as HTMLInputElement).checked).map((c) => c.closest('label')!.textContent)).toEqual(['Admin', 'Manažer', 'Obchodník'])
    const first = screen.getByRole('listitem', { name: 'Analýza' })
    await userEvent.click(within(first).getByRole('button', { name: /Řešitel/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'fronta role Právník' }))
    expect(screen.getByText('Fronta role musí patřit mezi role řešitelů.')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Uložit novou verzi' }) as HTMLButtonElement).disabled).toBe(true)
    await userEvent.click(within(first).getByRole('button', { name: /Řešitel/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'Určí se při spuštění' }))
    await userEvent.click(within(roles).getByRole('checkbox', { name: 'Admin' }))
    await userEvent.click(screen.getByRole('button', { name: 'Uložit novou verzi' }))
    expect(await screen.findByText(/Nová verze je uložená/)).toBeTruthy()
    const put = fake.calls.find((c) => c.method === 'PUT' && c.path.startsWith('/v1/process-definitions/'))!
    expect((put.body as { resolver_roles: string[] }).resolver_roles).toEqual(['manager', 'sales'])
  })

  it('schválení slevy fáze neupravuje', async () => {
    renderApp(fakeApi({ permissions: ADMIN }), '/settings/definitions/71000000-0000-4000-8000-000000000002')
    expect(await screen.findByText(/Úrovně schválení slevy určují pravidla slev/)).toBeTruthy()
    expect((screen.getAllByRole('textbox', { name: /Název fáze/ })[0] as HTMLInputElement).disabled).toBe(true)
  })
})

describe('organizace (UX 12, ADR-58, ADR-70)', () => {
  it('lidé s dnešním týmem a nadřízeným, změna přiřazení od data se zpětným důvodem', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    const { container } = renderApp(fake, '/settings/org')
    const me = (await screen.findByRole('rowheader', { name: 'Jana Nováková' })).closest('tr')!
    await waitFor(() => expect(within(me).getByText('Prodej Praha')).toBeTruthy())
    expect(within(me).getByText('Petr Svoboda')).toBeTruthy()
    expect(fake.calls.find((c) => c.path === '/v1/org/assignments')!.query).toMatchObject({ at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) })
    expect(await axeViolations(container)).toEqual([])

    await userEvent.click(within(me).getByRole('button', { name: 'Změnit přiřazení uživatele Jana Nováková' }))
    const dialog = await screen.findByRole('dialog', { name: 'Přiřazení uživatele Jana Nováková' })
    await userEvent.click(within(dialog).getByRole('button', { name: /Nadřízený/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'Bez nadřízeného' }))
    const from = within(dialog).getByLabelText('Platí od')
    await userEvent.clear(from)
    await userEvent.type(from, '2026-11-01')
    expect(within(dialog).getByText(/Zpětná změna vyžaduje důvod/)).toBeTruthy()
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Důvod změny/ }), 'Reorganizace')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uložit' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(fake.calls.find((c) => c.method === 'POST' && c.path === '/v1/org/assignments')!.body).toEqual({
      user_id: fake.ME,
      team_id: '94000000-0000-4000-8000-000000000001',
      manager_id: null,
      valid_from: '2026-11-01',
      reason: 'Reorganizace',
    })
  })

  it('historie přiřazení a ukončení s důvodem a If-Match', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    renderApp(fake, '/settings/org')
    await userEvent.click(await screen.findByRole('button', { name: 'Historie přiřazení uživatele Jana Nováková' }))
    const dialog = await screen.findByRole('dialog', { name: 'Historie přiřazení: Jana Nováková' })
    expect(await within(dialog).findByText('od 1. 1. 2026')).toBeTruthy()
    expect(within(dialog).getByText('1. 6. 2025 až 31. 12. 2025')).toBeTruthy()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Ukončit přiřazení' }))
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Důvod změny/ }), 'Odchod z firmy')
    await userEvent.click(within(dialog).getAllByRole('button', { name: 'Ukončit přiřazení' }).at(-1)!)
    await waitFor(() => expect(fake.calls.some((c) => c.method === 'PATCH')).toBe(true))
    const patch = fake.calls.find((c) => c.method === 'PATCH')!
    expect([patch.path, (patch.body as { reason: string }).reason, (patch.opts as { ifMatch: number }).ifMatch]).toEqual(['/v1/org/assignments/95000000-0000-4000-8000-000000000001', 'Odchod z firmy', 1])
  })

  it('tým s platnými členy nejde archivovat a UI ukáže důvod', async () => {
    renderApp(fakeApi({ permissions: ADMIN }), '/settings/org')
    await userEvent.click(await screen.findByRole('button', { name: 'Upravit tým Prodej Praha' }))
    const dialog = await screen.findByRole('dialog', { name: 'Upravit tým' })
    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'Archivovaný' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uložit' }))
    expect(await within(dialog).findByText('Tým má platná nebo budoucí přiřazení')).toBeTruthy()
  })
})

describe('jazyky a překlady (UX 12, ADR-96, ADR-108)', () => {
  it('překladatel bez crm:settings:admin vidí jazyky s pokrytím a může překládat, ne upravovat', async () => {
    const fake = fakeApi({ permissions: ['crm:i18n:translate', 'crm:users:read'] })
    const { container } = renderApp(fake, '/settings')
    expect(await screen.findByRole('heading', { name: 'Jazyky', level: 2 })).toBeTruthy()
    const en = (await screen.findByRole('rowheader', { name: 'English' })).closest('tr')!
    expect(within(en).getByText('Vypnutý')).toBeTruthy()
    expect(within(en).getByRole('link', { name: 'Přeložit texty do jazyka English' })).toBeTruthy()
    expect(within(en).queryByRole('button', { name: /Upravit jazyk/ })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Nový jazyk' })).toBeNull()
    expect(await axeViolations(container)).toEqual([])
  })

  it('editor překladů hlídá proměnné ICU a uloží celý balíček s If-Match', async () => {
    const fake = fakeApi({ permissions: ['crm:i18n:translate', 'crm:users:read'] })
    renderApp(fake, '/settings/languages/en')
    expect(await screen.findByRole('heading', { name: 'Překlad textů UI do jazyka en' })).toBeTruthy()
    await userEvent.type(screen.getByRole('searchbox', { name: 'Hledat podle klíče nebo textu' }), 'accounts.owner_value')
    const field = await screen.findByRole('textbox', { name: 'Překlad textu accounts.owner_value' })
    await userEvent.type(field, 'Owner {{user}')
    expect(await screen.findByText(/Proměnné neodpovídají zdroji. Chybí: name. Navíc: user./)).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Uložit překlady' }) as HTMLButtonElement).disabled).toBe(true)
    await userEvent.clear(field)
    await userEvent.type(field, 'Owner {{name}')
    await userEvent.click(screen.getByRole('button', { name: 'Uložit překlady' }))
    expect(await screen.findByText(/Překlady jsou uložené/)).toBeTruthy()
    const put = fake.calls.find((c) => c.method === 'PUT')!
    expect([put.path, (put.opts as { ifMatch: number }).ifMatch]).toEqual(['/v1/i18n/messages/en', 4])
    expect((put.body as { messages: Record<string, string> }).messages).toEqual({ 'nav.accounts': 'Accounts', 'common.save': 'Save', 'accounts.owner_value': 'Owner {name}' })
  })

  it('správce přidá jazyk vypnutý se záložním jazykem', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    renderApp(fake, '/settings/languages')
    await userEvent.click(await screen.findByRole('button', { name: 'Nový jazyk' }))
    const dialog = await screen.findByRole('dialog', { name: 'Nový jazyk' })
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Kód/ }), 'de-DE')
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Název jazyka/ }), 'Deutsch')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uložit' }))
    expect(await screen.findByRole('rowheader', { name: 'Deutsch' })).toBeTruthy()
    expect(fake.calls.find((c) => c.method === 'POST' && c.path === '/v1/settings/locales')!.body).toEqual({ code: 'de-DE', name: 'Deutsch', enabled: false })
  })
})

describe('náhled e-mailů podřízených (ADR-42, ADR-109)', () => {
  it('tým bez vlastního nastavení dědí firmu, zapnutí pro tým vyžaduje důvod a pošle se bez If-Match', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    const { container } = renderApp(fake, '/settings/mail')
    const praha = (await screen.findByRole('rowheader', { name: 'Prodej Praha' })).closest('tr')!
    expect(within(praha).getByText('nastavení firmy')).toBeTruthy()
    expect(screen.getByRole('note').textContent).toContain('stanovisko interního právníka')
    expect(await axeViolations(container)).toEqual([])
    await userEvent.click(within(praha).getByRole('button', { name: 'Upravit náhled e-mailů pro Prodej Praha' }))
    const dialog = await screen.findByRole('dialog', { name: 'Náhled e-mailů: Prodej Praha' })
    await userEvent.click(within(dialog).getByRole('switch'))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uložit' }))
    expect(fake.calls.some((c) => c.method === 'POST' && c.path === '/v1/settings/mail-visibility')).toBe(false)
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Důvod změny/ }), 'Stanovisko PR-12')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uložit' }))
    await waitFor(() => expect(within(screen.getByRole('rowheader', { name: 'Prodej Praha' }).closest('tr')!).getByText('Zapnutý')).toBeTruthy())
    const post = fake.calls.find((c) => c.method === 'POST' && c.path === '/v1/settings/mail-visibility')!
    expect(post.body).toEqual({ scope_type: 'team', scope_id: '94000000-0000-4000-8000-000000000001', manager_metadata_visible: true, reason: 'Stanovisko PR-12' })
    expect((post.opts as { ifMatch?: number }).ifMatch).toBeUndefined()
  })
})

describe('audit (crm:audit:read)', () => {
  it('auditor bez crm:settings:admin vidí jen audit, filtry jdou na API', async () => {
    const fake = fakeApi({ permissions: ['crm:audit:read', 'crm:users:read'] })
    const { container } = renderApp(fake, '/settings')
    expect(await screen.findByRole('heading', { name: 'Audit', level: 2 })).toBeTruthy()
    const row = (await screen.findByText('deal.reopened')).closest('tr')!
    await waitFor(() => expect(within(row).getByText('Petr Svoboda')).toBeTruthy())
    expect(within(row).getByText('Zákazník se vrátil')).toBeTruthy()
    expect(screen.getByText('Systém')).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])
    await userEvent.type(screen.getByRole('textbox', { name: 'Akce' }), 'deal.hold_expired')
    await userEvent.click(screen.getByRole('button', { name: 'Hledat v auditu' }))
    await waitFor(() => expect(screen.queryByText('deal.reopened')).toBeNull())
    expect(fake.calls.filter((c) => c.path === '/v1/audit').at(-1)!.query).toMatchObject({ action: 'deal.hold_expired' })
  })
})

describe('poslední změna v nastavení (UX 12, ADR-123)', () => {
  it('seznam pipeline ukáže, kdo a kdy ji naposledy změnil', async () => {
    renderApp(fakeApi({ permissions: ADMIN }), '/settings/pipelines')
    const row = (await screen.findByRole('rowheader', { name: 'Prodej' })).closest('tr')!
    await waitFor(() => expect(within(row).getByText(/Petr Svoboda/)).toBeTruthy())
    expect(screen.getByRole('columnheader', { name: 'Naposledy změněno' })).toBeTruthy()
  })
})

describe('moduly a funkce (ADR-137, ADR-151)', () => {
  it('výpis s nevypnutelnými moduly, vypnutí s povinným důvodem a důsledky, první změna bez If-Match', async () => {
    // Na úkolech závisí import, ten je proto vypnutý, aby šly vypnout úkoly (ADR-155).
    const fake = fakeApi({ permissions: ADMIN, disabledModules: ['import'] })
    const { container } = renderApp(fake, '/settings/features')
    expect(await screen.findByRole('heading', { name: 'Moduly a funkce', level: 2 })).toBeTruthy()
    const org = (await screen.findByRole('rowheader', { name: 'Organizace a uživatelé' })).closest('tr')!
    expect(within(org).getByText('Nelze vypnout')).toBeTruthy()
    expect(within(org).queryByRole('button')).toBeNull()
    const margin = screen.getByRole('rowheader', { name: 'Pravidla podle marže' }).closest('tr')!
    expect(within(margin).getByText('Funkce')).toBeTruthy()
    expect(within(margin).getByText('Vypnuto')).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])

    await userEvent.click(screen.getByRole('button', { name: 'Vypnout: Úkoly' }))
    const dialog = await screen.findByRole('dialog', { name: 'Vypnout: Úkoly' })
    expect(within(dialog).getByText(/Výmaz osobních údajů běží dál/)).toBeTruthy()
    expect(within(dialog).getByText(/počkají a po zapnutí doběhnou/)).toBeTruthy()
    expect(await axeViolations(dialog)).toEqual([])
    await userEvent.click(within(dialog).getByRole('button', { name: 'Vypnout' }))
    expect(fake.calls.some((c) => c.method === 'PUT')).toBe(false)
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Důvod změny/ }), 'Údržba úkolů')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Vypnout' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const put = fake.calls.find((c) => c.method === 'PUT' && c.path === '/v1/settings/features/module.tasks')!
    expect([put.body, put.opts]).toEqual([{ enabled: false, reason: 'Údržba úkolů' }, {}])
    const tasks = (await screen.findByRole('rowheader', { name: 'Úkoly' })).closest('tr')!
    await waitFor(() => expect(within(tasks).getByText('Vypnuto')).toBeTruthy())
  })

  it('bez nákupních cen z ERP je vypínač pravidel podle marže zablokovaný s vysvětlením, s nimi jde zapnout (ADR-155)', async () => {
    const blocked = renderApp(fakeApi({ permissions: ADMIN }), '/settings/features')
    const row = (await screen.findByRole('rowheader', { name: 'Pravidla podle marže' })).closest('tr')!
    expect(within(row).queryByRole('button')).toBeNull()
    expect(within(row).getByText('Nejde zapnout, chybí předpoklad: nákupní ceny produktů z ERP')).toBeTruthy()
    blocked.unmount()

    const fake = fakeApi({ permissions: ADMIN, costPrices: true })
    renderApp(fake, '/settings/features')
    await userEvent.click(await screen.findByRole('button', { name: 'Zapnout: Pravidla podle marže' }))
    const dialog = await screen.findByRole('dialog', { name: 'Zapnout: Pravidla podle marže' })
    expect(within(dialog).queryByRole('note')).toBeNull()
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Důvod změny/ }), 'Nákupní ceny z ERP běží')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Zapnout' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(fake.calls.find((c) => c.method === 'PUT')!.path).toBe('/v1/settings/features/feature.margin_rules')
  })

  it('modul se zapnutými závislými moduly nejde vypnout a dialog je vyjmenuje (ADR-155)', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    renderApp(fake, '/settings/features')
    await userEvent.click(await screen.findByRole('button', { name: 'Vypnout: Aktivity' }))
    const dialog = await screen.findByRole('dialog', { name: 'Vypnout: Aktivity' })
    expect(within(dialog).getByRole('note').textContent).toBe('Modul nejde vypnout, dokud jsou zapnuté moduly, které na něm závisí: Přílohy a\u00a0Import dat. Vypněte nejdřív je.')
    expect(within(dialog).getByText(/^Na modulu závisí: Přílohy a\sImport dat$/)).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: 'Vypnout' }).hasAttribute('disabled')).toBe(true)
    expect(await axeViolations(dialog)).toEqual([])
    expect(fake.calls.some((c) => c.method === 'PUT')).toBe(false)
  })

  it('modul s vypnutou závislostí nejde zapnout, změna uloženého flagu jde s If-Match a 412 ukáže konflikt', async () => {
    const blocked = renderApp(fakeApi({ permissions: ADMIN, disabledModules: ['activities', 'attachments'] }), '/settings/features')
    await userEvent.click(await screen.findByRole('button', { name: 'Zapnout: Přílohy' }))
    const dialog = await screen.findByRole('dialog', { name: 'Zapnout: Přílohy' })
    expect(within(dialog).getByRole('note').textContent).toBe('Modul nejde zapnout, dokud jsou vypnuté moduly, na kterých závisí: Aktivity. Zapněte nejdřív je.')
    expect(within(dialog).getByRole('button', { name: 'Zapnout' }).hasAttribute('disabled')).toBe(true)
    blocked.unmount()

    const fake = fakeApi({ permissions: ADMIN, disabledModules: ['notifications'] })
    renderApp(fake, '/settings/features')
    await userEvent.click(await screen.findByRole('button', { name: 'Zapnout: Upozornění' }))
    const again = await screen.findByRole('dialog', { name: 'Zapnout: Upozornění' })
    fake.failNext.set('PUT /v1/settings/features/module.notifications', fake.problem(412, 'precondition-failed'))
    await userEvent.type(within(again).getByRole('textbox', { name: /Důvod změny/ }), 'Konec údržby')
    await userEvent.click(within(again).getByRole('button', { name: 'Zapnout' }))
    expect(await within(again).findByText(/Záznam mezitím změnil někdo jiný/)).toBeTruthy()
    expect((fake.calls.find((c) => c.method === 'PUT')!.opts as { ifMatch: number }).ifMatch).toBe(1)
  })

  it('sekce modulů jádra jsou vidět vždy a maržové pravidlo má štítek neaktivní (ADR-155)', async () => {
    renderApp(fakeApi({ permissions: ADMIN }), '/settings/discount-rules')
    const nav = await screen.findByRole('navigation', { name: 'Sekce nastavení' })
    for (const name of ['Pipeline', 'Pravidla slev', 'Definice podprocesů', 'Moduly a funkce']) expect(within(nav).getByRole('link', { name })).toBeTruthy()
    const row = (await screen.findByRole('rowheader', { name: 'Úroveň 2' })).closest('tr')!
    expect(within(row).getByText(/Neaktivní, dokud není zapnuta funkce Pravidla podle marže/)).toBeTruthy()
    const plain = screen.getByRole('rowheader', { name: 'Úroveň 1' }).closest('tr')!
    expect(within(plain).queryByText(/Neaktivní, dokud/)).toBeNull()
  })

  it('se zapnutou funkcí maržové pravidlo štítek nemá', async () => {
    renderApp(fakeApi({ permissions: ADMIN, marginRules: true, costPrices: true }), '/settings/discount-rules')
    const row = (await screen.findByRole('rowheader', { name: 'Úroveň 2' })).closest('tr')!
    expect(within(row).queryByText(/Neaktivní, dokud/)).toBeNull()
  })

  it('moduly doménového jádra mají štítek Nelze vypnout a žádnou akci (ADR-155)', async () => {
    renderApp(fakeApi({ permissions: ADMIN }), '/settings/features')
    for (const name of ['Firmy a kontakty', 'Obchody', 'Leady', 'Procesy obchodu', 'Duplicity', 'Příchozí integrace']) {
      const row = (await screen.findByRole('rowheader', { name })).closest('tr')!
      expect(within(row).getByText('Nelze vypnout'), name).toBeTruthy()
      expect(within(row).queryByRole('button'), name).toBeNull()
    }
  })
})
