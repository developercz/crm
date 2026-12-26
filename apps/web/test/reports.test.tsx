import { describe, expect, it } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import type { ReportDefinition, ReportResult } from '../src/api/types'
import { fakeApi } from './fakeApi'
import { apiProblem, moduleDisabled, rateLimited } from './problem'
import { axeViolations } from './axe'
import { emptyDraft, fromDefinition, toDefinition, validateDraft, withEntity } from '../src/features/reports/model'

const BASE = ['crm:accounts:read', 'crm:contacts:read', 'crm:deals:read', 'crm:leads:read', 'crm:activities:read', 'crm:tasks:read', 'crm:users:read']
const READ = [...BASE, 'crm:reports:read']
const WRITE = [...READ, 'crm:reports:write']
const SHARE = [...WRITE, 'crm:reports:share']
const renderApp = (fake: ReturnType<typeof fakeApi>, path: string) => render(<App api={fake.api} logout={() => {}} initialPath={path} />)
const posts = (fake: ReturnType<typeof fakeApi>, path: string) => fake.calls.filter((c) => c.method === 'POST' && c.path === path)

// Výběr v rozbalovacím seznamu podle popisku pole a textu volby.
async function choose(label: RegExp | string, option: RegExp | string, within_: HTMLElement = document.body) {
  await userEvent.click(within(within_).getByRole('button', { name: label }))
  await userEvent.click(await screen.findByRole('option', { name: option }))
}
const saveCompany = (fake: ReturnType<typeof fakeApi>, definition: ReportDefinition, name = 'Obchody podle fáze') => {
  const r = { id: `a2000000-0000-4000-8000-0000000009${String(fake.reports.reports.length).padStart(2, '0')}`, name, name_translations: {}, description: 'Pro celou firmu', visibility: 'company' as const, team_id: null, definition, created_by: fake.OTHER, owner_id: fake.OTHER, status: 'active' as const, version: 1, created_at: '2026-12-20T09:00:00Z', updated_at: '2026-12-20T09:00:00Z' }
  fake.reports.reports.push(r)
  return r
}
const byStage: ReportDefinition = { entity: 'deal', kind: 'summary', groupings: [{ field: 'stage_id' }], aggregates: [{ function: 'count' }, { function: 'sum', field: 'amount' }], currency_mode: 'legal_entity' }

describe('reporty: navigace a oprávnění (R3)', () => {
  it('položka Reporty je vidět s crm:reports:read a se zapnutým modulem', async () => {
    renderApp(fakeApi({ permissions: READ }), '/accounts')
    expect(await screen.findByRole('link', { name: 'Reporty' })).toBeTruthy()
  })

  it('bez oprávnění nebo s vypnutým modulem reports se položka nezobrazí', async () => {
    const { unmount } = renderApp(fakeApi({ permissions: BASE }), '/accounts')
    await screen.findByRole('link', { name: 'Firmy' })
    expect(screen.queryByRole('link', { name: 'Reporty' })).toBeNull()
    unmount()
    renderApp(fakeApi({ permissions: READ, disabledModules: ['reports'] }), '/accounts')
    await screen.findByRole('link', { name: 'Firmy' })
    expect(screen.queryByRole('link', { name: 'Reporty' })).toBeNull()
  })

  it('role jen pro čtení uložený report spustí, nový report ani úpravu nenabídne', async () => {
    const fake = fakeApi({ permissions: READ })
    const r = saveCompany(fake, byStage)
    const { container } = renderApp(fake, '/reports')
    const row = await screen.findByRole('row', { name: /Obchody podle fáze/ })
    expect(within(row).getByText('Celá firma')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Nový report' })).toBeNull()
    expect(await axeViolations(container)).toEqual([])
    await userEvent.click(within(row).getByText('Obchody podle fáze'))
    await screen.findByRole('heading', { level: 1, name: 'Obchody podle fáze' })
    const table = await screen.findByRole('table', { name: 'Obchody podle fáze' })
    expect(within(table).getByRole('columnheader', { name: 'Součet: Částka' })).toBeTruthy()
    expect(within(table).getByRole('rowheader', { name: 'Celkem' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Upravit report' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Archivovat report' })).toBeNull()
    expect(posts(fake, `/v1/reports/${r.id}/run`)).toHaveLength(1)
    // Editor bez crm:reports:write nepustí ani přímým odkazem.
    expect(await axeViolations(container)).toEqual([])
  })

  it('editor bez crm:reports:write ukáže odmítnutí', async () => {
    renderApp(fakeApi({ permissions: READ }), '/reports/new')
    expect((await screen.findByRole('alert')).textContent).toContain('Na tuto akci nemáte oprávnění')
  })
})

describe('reporty: editor, náhled a uložení (R3)', () => {
  it('souhrn obchodů podle fáze: náhled s celkovým součtem a informací o přepočtu, uložení soukromého reportu', async () => {
    const fake = fakeApi({ permissions: WRITE })
    const { container } = renderApp(fake, '/reports')
    await userEvent.click(await screen.findByRole('button', { name: 'Nový report' }))
    await screen.findByRole('heading', { level: 1, name: 'Nový report' })
    await choose(/Záznamy$/, 'Obchody')
    await choose(/Výpočet$/, 'Součet')
    await choose(/Z pole$/, 'Částka')
    await userEvent.click(screen.getByRole('button', { name: 'Přidat úroveň seskupení' }))
    await choose(/Úroveň 1$/, 'Fáze')
    await userEvent.click(screen.getByRole('button', { name: 'Zobrazit náhled' }))
    const table = await screen.findByRole('table', { name: 'Náhled reportu: Obchody' })
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Fáze', 'Součet: Částka'])
    expect(within(table).getByRole('rowheader', { name: 'Jednání' })).toBeTruthy()
    expect(screen.getByText(/Částky výpočtů jsou v měně CZK/)).toBeTruthy()
    expect(screen.getByText(/přepočtené kurzem ČNB/)).toBeTruthy()
    expect(posts(fake, '/v1/reports/preview')[0]!.body).toEqual({ definition: { entity: 'deal', kind: 'summary', groupings: [{ field: 'stage_id' }], aggregates: [{ function: 'sum', field: 'amount' }], currency_mode: 'legal_entity' } })
    expect(await axeViolations(container)).toEqual([])
    await userEvent.click(screen.getByRole('button', { name: 'Uložit report' }))
    const dialog = await screen.findByRole('dialog', { name: 'Uložit nový report' })
    // Bez crm:reports:share a správy se nabízí jen soukromý report.
    expect(within(dialog).queryByRole('radio', { name: 'Můj tým' })).toBeNull()
    expect(within(dialog).queryByRole('radio', { name: 'Celá firma' })).toBeNull()
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Název reportu/ }), 'Obchody podle fáze')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uložit' }))
    await screen.findByRole('heading', { level: 1, name: 'Obchody podle fáze' })
    expect(posts(fake, '/v1/reports')[0]!.body).toMatchObject({ name: 'Obchody podle fáze', visibility: 'private', definition: { entity: 'deal', groupings: [{ field: 'stage_id' }] } })
    await screen.findByRole('table', { name: 'Obchody podle fáze' })
  })

  it('seznam se sloupci, dvě úrovně seskupení s mezisoučty a období', async () => {
    const fake = fakeApi({ permissions: WRITE })
    renderApp(fake, '/reports/new?entity=deal')
    await screen.findByRole('heading', { level: 1, name: 'Nový report' })
    await userEvent.click(screen.getByRole('button', { name: 'Přidat úroveň seskupení' }))
    await choose(/Úroveň 1$/, 'Stav')
    await userEvent.click(screen.getByRole('button', { name: 'Přidat úroveň seskupení' }))
    await choose(/Úroveň 2$/, 'Fáze')
    await choose(/Podle pole$/, 'Předpokládané uzavření')
    await choose(/Období$/, 'Tento rok', screen.getByRole('group', { name: 'Období' }))
    await userEvent.click(screen.getByRole('button', { name: 'Zobrazit náhled' }))
    const table = await screen.findByRole('table', { name: /Náhled reportu/ })
    expect(within(table).getAllByRole('rowheader').some((h) => /Mezisoučet/.test(h.textContent ?? ''))).toBe(true)
    const body = posts(fake, '/v1/reports/preview')[0]!.body as { definition: ReportDefinition }
    expect(body.definition.groupings).toEqual([{ field: 'status' }, { field: 'stage_id' }])
    expect(body.definition.filters).toEqual([{ field: 'expected_close_date', operator: 'in_period', value: { unit: 'year', offset: 0 } }])
    // Přepnutí na seznam záznamů nabídne sloupce a seskupení zahodí.
    await userEvent.click(screen.getByRole('radio', { name: 'Seznam záznamů' }))
    expect(screen.queryByRole('button', { name: 'Přidat úroveň seskupení' })).toBeNull()
    await choose(/Přidat sloupec$/, 'Částka')
    await userEvent.click(screen.getByRole('button', { name: 'Posunout sloupec Částka výš' }))
    await userEvent.click(screen.getByRole('button', { name: 'Zobrazit náhled' }))
    await waitFor(() => expect(posts(fake, '/v1/reports/preview')).toHaveLength(2))
    expect((posts(fake, '/v1/reports/preview')[1]!.body as { definition: ReportDefinition }).definition.columns).toEqual(['amount', 'name'])
  })

  it('validace v editoru: seznam bez sloupců, neplatné číslo a osobní údaj podle hodnoty v ukládaném reportu', async () => {
    const fake = fakeApi({ permissions: WRITE })
    renderApp(fake, '/reports/new?entity=contact')
    await screen.findByRole('heading', { level: 1, name: 'Nový report' })
    await userEvent.click(screen.getByRole('radio', { name: 'Seznam záznamů' }))
    // Seznam začne prvním polem, po jeho odebrání nemá žádný sloupec.
    await userEvent.click(screen.getByRole('button', { name: 'Odebrat Jméno' }))
    await userEvent.click(screen.getByRole('button', { name: 'Zobrazit náhled' }))
    expect((await screen.findAllByRole('alert'))[0]!.textContent).toContain('Report obsahuje 1 chybu')
    expect(screen.getByText('Tabulka potřebuje aspoň jeden sloupec.')).toBeTruthy()
    expect(posts(fake, '/v1/reports/preview')).toHaveLength(0)
    await choose(/Přidat sloupec$/, 'Příjmení')
    await userEvent.click(screen.getByRole('button', { name: 'Přidat filtr' }))
    await choose(/Pole$/, 'Příjmení')
    await userEvent.type(screen.getByRole('textbox', { name: /^Hodnota/ }), 'Malá')
    // Náhled filtr podle osobního údaje smí, uložení ne.
    await userEvent.click(screen.getByRole('button', { name: 'Zobrazit náhled' }))
    await screen.findByRole('table', { name: /Náhled reportu/ })
    await userEvent.click(screen.getByRole('button', { name: 'Uložit report' }))
    expect(await screen.findByText(/Uložený report nesmí filtrovat osobní údaj podle hodnoty/)).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('neplatné číslo ve filtru částky a limit řádků nad strop', async () => {
    const fake = fakeApi({ permissions: WRITE })
    renderApp(fake, '/reports/new?entity=deal')
    await screen.findByRole('heading', { level: 1, name: 'Nový report' })
    await userEvent.click(screen.getByRole('button', { name: 'Přidat filtr' }))
    await choose(/Pole$/, 'Částka')
    await choose(/Podmínka$/, 'je větší než')
    // Desetinná tečka v češtině neprojde, oddělovač je čárka.
    await userEvent.type(screen.getByRole('textbox', { name: /Částka v měně záznamu/ }), '12.5')
    await userEvent.type(screen.getByRole('textbox', { name: /Nejvýš řádků/ }), '999999')
    await userEvent.click(screen.getByRole('button', { name: 'Zobrazit náhled' }))
    expect(await screen.findByText('Zadejte číslo.')).toBeTruthy()
    expect(screen.getByText(/Zadejte celé číslo od 1 do 5\s000/)).toBeTruthy()
    await userEvent.clear(screen.getByRole('textbox', { name: /Částka v měně záznamu/ }))
    await userEvent.type(screen.getByRole('textbox', { name: /Částka v měně záznamu/ }), '100 000,5')
    await userEvent.clear(screen.getByRole('textbox', { name: /Nejvýš řádků/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Zobrazit náhled' }))
    await screen.findByRole('table', { name: /Náhled reportu/ })
    expect((posts(fake, '/v1/reports/preview')[0]!.body as { definition: ReportDefinition }).definition.filters).toEqual([{ field: 'amount', operator: 'gt', value: '100000.5' }])
  })

  it('filtr přes odkaz: obchody aktivních firem, firma mimo rozsah dat obchod nikdy nevrátí', async () => {
    const fake = fakeApi({ permissions: WRITE, foreignAccount: true })
    renderApp(fake, '/reports/new?entity=deal')
    await screen.findByRole('heading', { level: 1, name: 'Nový report' })
    await userEvent.click(screen.getByRole('radio', { name: 'Seznam záznamů' }))
    await userEvent.click(screen.getByRole('button', { name: 'Přidat filtr' }))
    await userEvent.click(screen.getByRole('button', { name: /Pole$/ }))
    // Pole přes odkaz jsou v samostatné skupině podle odkazu.
    expect(await screen.findByText('Přes odkaz Firma')).toBeTruthy()
    await userEvent.click(screen.getByRole('option', { name: 'Firma › Stav' }))
    await choose(/Hodnota$/, 'Aktivní')
    await userEvent.click(screen.getByRole('button', { name: 'Zobrazit náhled' }))
    const table = await screen.findByRole('table', { name: /Náhled reportu/ })
    const names = within(table).getAllByRole('rowheader').map((h) => h.textContent)
    // Rozšíření úložiště je Janin obchod u firmy kolegy, kterou Jana nevidí.
    expect(names).toContain('Servis')
    expect(names).not.toContain('Rozšíření úložiště')
    expect((posts(fake, '/v1/reports/preview')[0]!.body as { definition: ReportDefinition }).definition.filters).toEqual([{ field: 'account_id', ref_field: 'status', operator: 'eq', value: 'active' }])
  })

  it('osobní údaj přes odkaz nabídne jen podmínky prázdné a vyplněné', async () => {
    renderApp(fakeApi({ permissions: WRITE }), '/reports/new?entity=deal')
    await screen.findByRole('heading', { level: 1, name: 'Nový report' })
    await userEvent.click(screen.getByRole('button', { name: 'Přidat filtr' }))
    await choose(/Pole$/, 'Hlavní kontakt › E-mail')
    await userEvent.click(screen.getByRole('button', { name: /Podmínka$/ }))
    expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual(['je prázdné', 'je vyplněné'])
  })

  it('úprava uloženého reportu posílá If-Match a konflikt 412 nabídne načíst znovu nebo přepsat', async () => {
    const fake = fakeApi({ permissions: WRITE })
    const saved = await fake.api.post<{ id: string }>('/v1/reports', { name: 'Moje obchody', visibility: 'private', definition: byStage }, { idempotencyKey: 'k1' })
    await fake.api.patch(`/v1/reports/${saved.id}`, { description: 'Mezitím změnil jiný' }, { ifMatch: 1 })
    renderApp(fake, `/reports/${saved.id}/edit`)
    await screen.findByRole('heading', { level: 1, name: 'Úprava reportu Moje obchody' })
    expect((screen.getByRole('button', { name: /Záznamy$/ }) as HTMLButtonElement).disabled).toBe(true)
    fake.failNext.set(`PATCH /v1/reports/${saved.id}`, apiProblem(412, 'precondition-failed'))
    await userEvent.click(screen.getByRole('button', { name: 'Uložit změny' }))
    const dialog = await screen.findByRole('dialog', { name: 'Uložit změny reportu' })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uložit' }))
    expect(await within(dialog).findByText(/Záznam mezitím změnil někdo jiný/)).toBeTruthy()
    const patch = fake.calls.filter((c) => c.method === 'PATCH' && c.path === `/v1/reports/${saved.id}`).at(-1)!
    expect((patch.opts as { ifMatch: number }).ifMatch).toBe(2)
    await userEvent.click(within(dialog).getByRole('button', { name: 'Přepsat mými hodnotami' }))
    await screen.findByRole('heading', { level: 1, name: 'Moje obchody' })
    expect(fake.reports.reports.find((r) => r.id === saved.id)!.version).toBe(3)
  })

  it('sdílení s týmem: manažer s crm:reports:share uloží report pro svůj tým', async () => {
    const fake = fakeApi({ permissions: SHARE })
    renderApp(fake, '/reports/new?entity=deal')
    await screen.findByRole('heading', { level: 1, name: 'Nový report' })
    await userEvent.click(screen.getByRole('button', { name: 'Uložit report' }))
    const dialog = await screen.findByRole('dialog', { name: 'Uložit nový report' })
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Název reportu/ }), 'Obchody týmu')
    await userEvent.click(within(dialog).getByRole('radio', { name: 'Můj tým' }))
    expect(within(dialog).getByRole('button', { name: /Tým$/ }).textContent).toContain('Prodej Praha')
    expect(within(dialog).queryByRole('radio', { name: 'Celá firma' })).toBeNull()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uložit' }))
    await screen.findByRole('heading', { level: 1, name: 'Obchody týmu' })
    expect(posts(fake, '/v1/reports')[0]!.body).toMatchObject({ visibility: 'team', team_id: '94000000-0000-4000-8000-000000000001' })
    expect(screen.getByText('Můj tým')).toBeTruthy()
  })
})

describe('reporty: chyby a informace k výsledku (R3)', () => {
  const openSaved = async (fake: ReturnType<typeof fakeApi>, definition: ReportDefinition = byStage) => {
    const r = saveCompany(fake, definition)
    renderApp(fake, `/reports/${r.id}`)
    await screen.findByRole('heading', { level: 1, name: 'Obchody podle fáze' })
    return r
  }

  it('překročený čas dotazu ukáže srozumitelný text a jde spustit znovu', async () => {
    const fake = fakeApi({ permissions: READ })
    const r = saveCompany(fake, byStage)
    fake.failNext.set(`POST /v1/reports/${r.id}/run`, apiProblem(422, 'report-timeout', { key: 'api.reports.cas_dotazu_vyprsel', params: { seconds: 10 } }))
    renderApp(fake, `/reports/${r.id}`)
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Report trval příliš dlouho')
    expect(alert.textContent).toContain('Zužte filtry nebo období')
    await userEvent.click(screen.getByRole('button', { name: 'Spustit znovu' }))
    await screen.findByRole('table', { name: 'Obchody podle fáze' })
  })

  it('kvóta 429 ukáže čekání a vypnutý modul 503 text o vypnuté části aplikace', async () => {
    const fake = fakeApi({ permissions: READ })
    const r = saveCompany(fake, byStage)
    fake.failNext.set(`POST /v1/reports/${r.id}/run`, rateLimited(5))
    const { unmount } = renderApp(fake, `/reports/${r.id}`)
    expect((await screen.findByRole('alert')).textContent).toMatch(/Akci můžete zopakovat za \d+ sekund/)
    unmount()
    fake.failNext.set(`POST /v1/reports/${r.id}/run`, moduleDisabled('tasks'))
    renderApp(fake, `/reports/${r.id}`)
    expect((await screen.findByRole('alert')).textContent).toContain('vypnut')
  })

  it('chybějící kurz 409 ukáže měnu a datum', async () => {
    const fake = fakeApi({ permissions: READ })
    const r = saveCompany(fake, byStage)
    fake.failNext.set(`POST /v1/reports/${r.id}/run`, apiProblem(409, 'exchange-rate-missing', { key: 'api.reports.kurz_chybi', params: { currency: 'EUR', date: '2026-01-05' } }))
    renderApp(fake, `/reports/${r.id}`)
    expect((await screen.findByRole('alert')).textContent).toContain('Chybí kurz měny EUR')
  })

  it('strop řádků, předběžný kurz a značka anonymizovaného kontaktu', async () => {
    const fake = fakeApi({ permissions: READ })
    const r = saveCompany(fake, byStage)
    const result: ReportResult = {
      entity: 'activity',
      kind: 'tabular',
      columns: [
        { key: 'contact_id', role: 'field', field: 'contact_id', function: null, period: null, type: 'ref', ref: 'contact', personal: false },
        { key: 'account_id', role: 'field', field: 'account_id', function: null, period: null, type: 'ref', ref: 'account', personal: false },
        { key: 'subject', role: 'field', field: 'subject', function: null, period: null, type: 'string', ref: null, personal: true },
      ],
      rows: [{ cells: [{ id: 'c1', label: null, anonymized: true }, { id: 'a1', label: null, restricted: true }, 'Schůzka'] }],
      subtotals: [],
      total: null,
      row_count: 1,
      truncated: true,
      row_limit: 1,
      currency: { mode: 'legal_entity', target: 'CZK', converted: true, provisional: true, rate_date_from: '2026-12-23', rate_date_to: '2026-12-23' },
      time_zone: 'Europe/Prague',
      today: '2026-12-26',
      source: 'primary',
      generated_at: '2026-12-26T09:00:00Z',
    }
    const original = fake.api.versioned
    fake.api.versioned = (async (method: 'GET' | 'POST', path: string, opts?: object) => (path === `/v1/reports/${r.id}/run` ? { body: result, etag: null } : original(method, path, opts))) as typeof fake.api.versioned
    renderApp(fake, `/reports/${r.id}`)
    const table = await screen.findByRole('table', { name: 'Obchody podle fáze' })
    const row = within(table).getAllByRole('row')[1]!
    expect(within(row).getByText('Anonymizováno')).toBeTruthy()
    expect(within(row).getByText('Skryto')).toBeTruthy()
    expect(screen.getByText(/zobrazeno je prvních 1\./)).toBeTruthy()
    expect(screen.getByText(/Některé kurzy jsou předběžné/)).toBeTruthy()
    expect(screen.getByText(/přepočtené kurzem ČNB z 23\. 12\. 2026\./)).toBeTruthy()
  })

  it('archivace reportu s potvrzením a If-Match', async () => {
    const fake = fakeApi({ permissions: WRITE })
    const saved = await fake.api.post<{ id: string; version: number }>('/v1/reports', { name: 'Obchody podle fáze', visibility: 'private', definition: byStage }, { idempotencyKey: 'k2' })
    renderApp(fake, `/reports/${saved.id}`)
    await userEvent.click(await screen.findByRole('button', { name: 'Archivovat report' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Archivovat report?' })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Archivovat report' }))
    await screen.findByRole('heading', { level: 1, name: 'Reporty' })
    expect(fake.reports.reports[0]!.status).toBe('archived')
    expect((fake.calls.find((c) => c.path.endsWith('/archive'))!.opts as { ifMatch: number }).ifMatch).toBe(1)
  })

  it('archivovaný report přímým odkazem: upozornění, žádné spuštění ani úprava', async () => {
    const fake = fakeApi({ permissions: WRITE })
    const saved = await fake.api.post<{ id: string }>('/v1/reports', { name: 'Starý report', visibility: 'private', definition: byStage }, { idempotencyKey: 'k4' })
    await fake.api.post(`/v1/reports/${saved.id}/archive`, {}, { idempotencyKey: 'k5', ifMatch: 1 })
    renderApp(fake, `/reports/${saved.id}`)
    expect(await screen.findByText(/Report je archivovaný/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Upravit report' })).toBeNull()
    expect(posts(fake, `/v1/reports/${saved.id}/run`)).toHaveLength(0)
  })

  it('seznam reportů filtruje podle pohledu a entity v URL', async () => {
    const fake = fakeApi({ permissions: WRITE })
    saveCompany(fake, byStage, 'Firemní obchody')
    await fake.api.post('/v1/reports', { name: 'Moje kontakty', visibility: 'private', definition: { entity: 'contact', kind: 'summary', aggregates: [{ function: 'count' }] } }, { idempotencyKey: 'k3' })
    renderApp(fake, '/reports')
    await screen.findByRole('row', { name: /Firemní obchody/ })
    await choose(/Pohled$/, 'Moje reporty')
    await waitFor(() => expect(screen.queryByRole('row', { name: /Firemní obchody/ })).toBeNull())
    expect(screen.getByRole('row', { name: /Moje kontakty/ })).toBeTruthy()
    await choose(/Záznamy$/, 'Obchody')
    expect(await screen.findByText('Zatím nemáte žádný vlastní report.')).toBeTruthy()
    expect(fake.calls.filter((c) => c.path === '/v1/reports').at(-1)!.query).toEqual({ visibility: 'private', entity: 'deal' })
  })
})

describe('model editoru reportu', () => {
  const catalog = {
    entities: [
      {
        entity: 'deal' as const,
        fields: [
          { key: 'id', type: 'ref' as const, ref: 'deal', personal: false, groupable: false, filter_through: false, operators: ['is_empty', 'is_not_empty'] as never, aggregations: [] },
          { key: 'name', type: 'string' as const, ref: null, personal: false, groupable: true, filter_through: false, operators: ['eq', 'contains'] as never, aggregations: [] },
          { key: 'amount', type: 'money' as const, ref: null, personal: false, groupable: false, filter_through: false, operators: ['gt', 'between'] as never, aggregations: ['sum'] as never },
          { key: 'account_id', type: 'ref' as const, ref: 'account', personal: false, groupable: true, filter_through: true, operators: ['is_empty'] as never, aggregations: [] },
        ],
      },
      { entity: 'account' as const, fields: [{ key: 'status', type: 'enum' as const, ref: null, values: ['active', 'archived'], personal: false, groupable: true, filter_through: false, operators: ['eq'] as never, aggregations: [] }] },
    ],
    time_zone: 'Europe/Prague',
    limits: { max_rows: 5000, statement_timeout_ms: 10000 },
  }
  const parse = (s: string) => (/^\d+(,\d+)?$/.test(s) ? s.replace(',', '.') : null)

  it('převod definice tam a zpět zachová filtr přes odkaz, období, řazení a limit', () => {
    const def: ReportDefinition = {
      entity: 'deal',
      kind: 'summary',
      filters: [
        { field: 'account_id', ref_field: 'status', operator: 'eq', value: 'active' },
        { field: 'amount', operator: 'between', value: ['10', '20.5'] },
        { field: 'name', operator: 'in_period', value: { unit: 'month', offset: -1 } },
      ],
      groupings: [{ field: 'name' }],
      aggregates: [{ function: 'count' }, { function: 'sum', field: 'amount' }],
      sort: [{ aggregate: 1, direction: 'desc' }],
      limit: 100,
      currency_mode: 'group',
    }
    const draft = fromDefinition(def, catalog, (v) => v.replace('.', ','))
    expect(draft.period).toEqual({ field: 'name', unit: 'month', offset: -1 })
    expect(draft.filters[1]!.text).toEqual(['10', '20,5'])
    expect(toDefinition(draft, catalog, parse)).toEqual(def)
  })

  it('validace hlídá stejné cesty jako API', () => {
    const d = { ...withEntity(emptyDraft(), 'deal', catalog), kind: 'tabular' as const, columns: [], aggregates: [] }
    expect(Object.keys(validateDraft(d, catalog, parse, { saved: false, maxRows: 5000 }))).toEqual(['definition.columns'])
    const bad = { ...d, columns: ['name'], filters: [{ field: 'amount', refField: null, operator: 'between' as const, value: undefined, text: ['20', '10'] as [string, string] }, { field: 'account_id', refField: 'neni', operator: 'eq' as const, value: 'x' }], limit: 0 }
    expect(validateDraft(bad, catalog, parse, { saved: false, maxRows: 5000 })).toEqual({
      'definition.filters.0.value': { key: 'reports.error_between' },
      'definition.filters.1.field': { key: 'reports.error_field' },
      'definition.limit': { key: 'reports.error_limit', params: { max: 5000 } },
    })
  })
})
