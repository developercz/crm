import { describe, expect, it } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import { fakeApi } from './fakeApi'
import { axeViolations } from './axe'
import { activitiesDefault, dryRunBody, pollInterval, toDraft, toWrite, customMappingErrors, unmapped } from '../src/features/settings/importRules'

const ADMIN = ['crm:settings:admin', 'crm:users:read', 'crm:accounts:read']
const renderApp = (fake: ReturnType<typeof fakeApi>, path: string) => render(<App api={fake.api} logout={() => {}} initialPath={path} />)
const SOURCE = '/settings/import/sources/hubspot'

// Vybere možnost ve výběru podle přístupného jména výběru.
async function choose(name: string | RegExp, option: string) {
  await userEvent.click(screen.getByRole('button', { name }))
  await userEvent.click(await screen.findByRole('option', { name: option }))
}

describe('pravidla importu (ADR-143, ADR-146)', () => {
  it('výchozí začátek aktivit je dnešek před 24 měsíci a chybějící den se zkrátí', () => {
    expect(activitiesDefault('2026-12-21')).toBe('2024-12-21')
    expect(activitiesDefault('2026-02-28')).toBe('2024-02-28')
    expect(activitiesDefault('2028-02-29')).toBe('2026-02-28')
  })

  it('zkušební běh posílá jen rozdíly proti výchozímu rozsahu', () => {
    const all = ['accounts', 'contacts', 'leads', 'deals', 'activities', 'tasks'] as const
    expect(dryRunBody('hubspot', { objects: [...all], since: '2024-12-21', defaultSince: '2024-12-21', ownerId: null, prefix: '+420' })).toEqual({ source: 'hubspot', mode: 'dry_run' })
    expect(dryRunBody('hubspot', { objects: ['deals', 'accounts'], since: '2025-06-01', defaultSince: '2024-12-21', ownerId: 'u1', prefix: '+421' })).toEqual({
      source: 'hubspot',
      mode: 'dry_run',
      scope: { objects: ['accounts', 'deals'], activities_since: '2025-06-01' },
      default_owner_id: 'u1',
      default_phone_prefix: '+421',
    })
  })

  it('dotazování na stav jen u běžícího běhu a s rostoucím odstupem', () => {
    expect(pollInterval(undefined, 0)).toBe(false)
    expect(pollInterval({ status: 'completed' }, 0)).toBe(false)
    expect(pollInterval({ status: 'queued' }, 0)).toBe(1000)
    expect(pollInterval({ status: 'running' }, 40)).toBe(3000)
    expect(pollInterval({ status: 'running' }, 100)).toBe(10_000)
  })

  it('nemapované položky počítá jako kontrola před během, uzavřené fáze a archivované pipeline vynechá', () => {
    const fake = fakeApi()
    const draft = toDraft(fake.imports.mapping)
    expect(unmapped(fake.imports.catalog, draft)).toEqual({ deals: 1, leads: 1, owners: 2 })
    expect(toWrite(draft)).toEqual({ deal_stages: fake.imports.mapping.deal_stages, lead_stages: fake.imports.mapping.lead_stages, owners: fake.imports.mapping.owners, ico_property: null, custom_fields: fake.imports.mapping.custom_fields, preferred_locale: fake.imports.mapping.preferred_locale })
  })

  it('mapování vlastních polí: rozpracovaný řádek se neukládá, chyby se stejnými cestami jako API (ADR-204)', () => {
    const fake = fakeApi()
    const fields = { account: fake.customFields.fields.filter((f) => f.entity === 'account'), contact: fake.customFields.fields.filter((f) => f.entity === 'contact') }
    const draft = toDraft(fake.imports.mapping)
    draft.custom.push({ object: 'contacts', property: '', field: '', valueMap: {} })
    expect(toWrite(draft).custom_fields).toEqual(fake.imports.mapping.custom_fields)
    draft.custom.push({ object: 'accounts', property: 'numberofemployees', field: 'obor', valueMap: {} }, { object: 'contacts', property: 'x', field: 'neni', valueMap: {} }, { object: 'contacts', property: 'date_of_birth', field: 'datum_narozeni', valueMap: { a: 'b' } })
    draft.custom[0]!.valueMap = { TECHNOLOGY: 'obchod' }
    expect(Object.fromEntries(customMappingErrors(draft, fields))).toEqual({
      'custom_fields[0].value_map': 'import.custom_value_map_inactive',
      'custom_fields[2].field_key': 'import.custom_field_twice',
      'custom_fields[3].field_key': 'import.custom_field_unknown',
      'custom_fields[4].value_map': 'import.custom_value_map_picklist',
    })
  })
})

describe('import dat (ADR-143)', () => {
  it('sekci vidí jen držitel crm:settings:admin a jen se zapnutým modulem import', async () => {
    const off = renderApp(fakeApi({ permissions: ADMIN, disabledModules: ['import'] }), '/settings/policies')
    let nav = await screen.findByRole('navigation', { name: 'Sekce nastavení' })
    expect(within(nav).queryByRole('link', { name: 'Import dat' })).toBeNull()
    off.unmount()

    const translator = renderApp(fakeApi({ permissions: ['crm:i18n:translate', 'crm:users:read'] }), '/settings/languages')
    nav = await screen.findByRole('navigation', { name: 'Sekce nastavení' })
    expect(within(nav).queryByRole('link', { name: 'Import dat' })).toBeNull()
    translator.unmount()

    renderApp(fakeApi({ permissions: ADMIN }), '/settings/policies')
    nav = await screen.findByRole('navigation', { name: 'Sekce nastavení' })
    expect(within(nav).getByRole('link', { name: 'Import dat' })).toBeTruthy()
  })

  it('přehled se zdroji ze seznamu API a historií běhů', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    const { container } = renderApp(fake, '/settings/import')
    expect(await screen.findByRole('heading', { name: 'Import dat', level: 2 })).toBeTruthy()
    const row = (await screen.findByRole('rowheader', { name: 'HubSpot' })).closest('tr')!
    expect(within(row).getByText('Připraven')).toBeTruthy()
    expect(within(row).getByText('Mapování verze 1')).toBeTruthy()
    expect(within(row).getByRole('link', { name: 'Mapování a spuštění: HubSpot' })).toBeTruthy()
    const runs = screen.getByRole('grid', { name: 'Historie běhů' })
    expect(within(runs).getAllByRole('row')).toHaveLength(3)
    expect(within(runs).getByText('Selhalo')).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])
  })

  it('zdroj Salesforce se v UI jmenuje jen jako zdroj importu dat (ADR-160)', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    fake.imports.sources.push({ source: 'salesforce', enabled: false, configured: false, mapping_version: 0 })
    renderApp(fake, '/settings/import')
    expect(await screen.findByRole('link', { name: 'Mapování a spuštění: Salesforce' })).toBeTruthy()
  })

  it('mapování ukáže nemapované položky a fázi s branou a uloží celé mapování s If-Match', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    const { container } = renderApp(fake, SOURCE)
    expect(await screen.findByRole('heading', { name: 'Import ze zdroje HubSpot', level: 2 })).toBeTruthy()
    expect(await screen.findByText(/Nemapováno: 1 otevřená fáze obchodů, 1 fáze leadů, 2 vlastníci/)).toBeTruthy()
    // Prezentace je mapovaná na Nabídku s branou schválení slevy (ADR-147).
    const gated = screen.getByRole('rowheader', { name: 'Prezentace' }).closest('tr')!
    expect(within(gated).getByText(/Import v ní obchod založí s auditem/)).toBeTruthy()
    expect(within(screen.getByRole('rowheader', { name: 'Uzavřeno vyhráno' }).closest('tr')!).getByText('Uzavřená, obchody se nepřevádějí')).toBeTruthy()
    // Leady HubSpotu jsou kontakty ve fázi lead, stav bez hodnoty pojmenuje UI (ADR-160).
    expect(screen.getByText(/Leady jsou kontakty zdroje ve fázi životního cyklu lead/)).toBeTruthy()
    expect(screen.getByRole('rowheader', { name: 'Bez stavu' })).toBeTruthy()
    expect(screen.getByRole('button', { name: /Stav leadu v CRM pro Bez stavu/ }).textContent).toContain('Nový')
    expect(await axeViolations(container)).toEqual([])

    await choose(/Fáze v CRM pro Smlouva odeslána/, 'Prodej · Jednání')
    await choose(/Stav leadu v CRM pro Bez zájmu/, 'Diskvalifikovaný')
    expect(screen.getAllByText('Ke stavu Diskvalifikovaný vyberte důvod.').length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: 'Uložit mapování' }).hasAttribute('disabled')).toBe(true)
    await choose(/Důvod diskvalifikace pro Bez zájmu/, 'Ztracený zájem')
    await choose(/Uživatel CRM pro Petr Svoboda/, 'Petr Svoboda')
    await choose(/Uživatel CRM pro byvaly@example.cz/, 'Jana Nováková')
    expect(screen.getByText('Všechny fáze a vlastníci zdroje jsou namapovaní.')).toBeTruthy()
    // Zkušební běh používá uložené mapování.
    expect(screen.getByText('Zkušební běh použije uložené mapování. Nejdřív uložte změny.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Spustit zkušební běh' }).hasAttribute('disabled')).toBe(true)

    await userEvent.click(screen.getByRole('button', { name: 'Uložit mapování' }))
    expect(await screen.findByText(/Mapování verze 2/)).toBeTruthy()
    const put = fake.calls.find((c) => c.method === 'PUT' && c.path === '/v1/import/sources/hubspot/mapping')!
    expect(put.opts).toEqual({ ifMatch: 1 })
    const body = put.body as ReturnType<typeof toWrite>
    expect(body.deal_stages).toContainEqual({ source_pipeline_id: 'default', source_stage_id: 'contractsent', stage_id: '40000000-0000-4000-8000-000000000003' })
    expect(body.lead_stages).toContainEqual({ source_pipeline_id: 'lead', source_stage_id: 'UNQUALIFIED', status: 'disqualified', disqualification_reason_code: 'lost' })
    expect(body.owners).toEqual([
      { source_owner_id: '101', user_id: fake.ME },
      { source_owner_id: '102', user_id: fake.OTHER },
      { source_owner_id: '103', user_id: fake.ME },
    ])
    expect(screen.getByRole('button', { name: 'Spustit zkušební běh' }).hasAttribute('disabled')).toBe(false)
  })

  it('konflikt 412 při uložení mapování nabídne načtení znovu', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    renderApp(fake, SOURCE)
    await screen.findByText(/Nemapováno:/)
    await choose(/Uživatel CRM pro Petr Svoboda/, 'Petr Svoboda')
    fake.failNext.set('PUT /v1/import/sources/hubspot/mapping', fake.problem(412, 'precondition-failed'))
    await userEvent.click(screen.getByRole('button', { name: 'Uložit mapování' }))
    expect(await screen.findByText(/Záznam mezitím změnil někdo jiný/)).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: 'Načíst znovu' }))
    await waitFor(() => expect(screen.queryByText(/Záznam mezitím změnil někdo jiný/)).toBeNull())
    expect(fake.calls.filter((c) => c.method === 'GET' && c.path === '/v1/import/sources/hubspot/mapping').length).toBeGreaterThan(1)
  })

  it('zdroj vypnutý v nasazení katalog nečte a zkušební běh nenabídne', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    fake.imports.sources[0]!.enabled = false
    renderApp(fake, SOURCE)
    expect(await screen.findByText(/Zdroj není zapnutý v konfiguraci nasazení/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Spustit zkušební běh' }).hasAttribute('disabled')).toBe(true)
    expect(fake.calls.some((c) => c.path.endsWith('/catalog'))).toBe(false)
  })

  it('zdroj nedostupný při čtení katalogu ukáže chybu 502 a jde načíst znovu', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    const err = fake.problem(502, 'connector-unavailable')
    fake.failNext.set('GET /v1/import/sources/hubspot/catalog', err)
    renderApp(fake, SOURCE)
    expect((await screen.findByRole('alert')).textContent).toContain('Konektor není dostupný')
    await userEvent.click(screen.getByRole('button', { name: 'Načíst zdroj znovu' }))
    expect(await screen.findByText(/Nemapováno:/)).toBeTruthy()
  })

  it('vypnutý modul import vrací 503 a obrazovka řekne, že je část aplikace vypnutá', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    fake.failNext.set('GET /v1/import/sources', fake.problem(503, 'module-disabled', { key: 'api.platform.modul_je_vypnuty', params: { module: 'import' } }))
    renderApp(fake, '/settings/import')
    expect((await screen.findByRole('alert')).textContent).toContain('Tato část aplikace je dočasně vypnutá.')
    expect(screen.queryByRole('button', { name: 'Zkusit znovu' })).toBeNull()
  })

  it('zkušební běh: rozsah, průběh, výsledek s počty a problémy se stránkováním a filtrem', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    const { container } = renderApp(fake, SOURCE)
    await screen.findByText(/Nemapováno:/)
    expect(screen.getByRole('checkbox', { name: 'Přílohy' }).hasAttribute('disabled')).toBe(true)
    await userEvent.click(screen.getByRole('checkbox', { name: 'Úkoly' }))
    await choose(/Výchozí vlastník/, 'Petr Svoboda')
    await userEvent.click(screen.getByRole('button', { name: 'Spustit zkušební běh' }))
    expect(await screen.findByRole('heading', { name: 'Zkušební běh ze zdroje HubSpot', level: 2 })).toBeTruthy()
    const post = fake.calls.find((c) => c.method === 'POST' && c.path === '/v1/import/runs')!
    expect(post.body).toEqual({ source: 'hubspot', mode: 'dry_run', scope: { objects: ['accounts', 'contacts', 'leads', 'deals', 'activities'] }, default_owner_id: fake.OTHER })
    expect((post.opts as { idempotencyKey: string }).idempotencyKey).toBeTruthy()
    expect(screen.getByRole('status').textContent).toContain('Běh čeká na zpracování.')

    fake.imports.advance()
    await userEvent.click(screen.getByRole('button', { name: 'Obnovit stav' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Právě převádí: Firmy.'))
    fake.imports.advance()
    await userEvent.click(screen.getByRole('button', { name: 'Obnovit stav' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Dokončeno'))
    expect(screen.queryByRole('button', { name: 'Zrušit běh' })).toBeNull()

    const counts = screen.getByRole('table', { name: 'Počty po druzích záznamů' })
    expect(within(counts).getByRole('columnheader', { name: 'Založí se' })).toBeTruthy()
    const contacts = within(counts).getByRole('rowheader', { name: 'Kontakty' }).closest('tr')!
    expect(within(contacts).getByText('401')).toBeTruthy()
    const tasks = within(counts).getByRole('rowheader', { name: 'Úkoly' }).closest('tr')!
    expect(within(tasks).getAllByText('0')).toHaveLength(7)

    // Nemapovaná fáze obchodu a leadu, vlastníky pokryje výchozí vlastník, a 55 problémů polí: dvě stránky.
    expect(await screen.findByRole('heading', { name: 'Problémy (57)' })).toBeTruthy()
    const issues = await screen.findByRole('grid', { name: 'Problémy (57)' })
    expect(within(issues).getAllByRole('row')).toHaveLength(51)
    expect(within(issues).getAllByText('fáze zdroje nemá mapování')).toHaveLength(2)
    await userEvent.click(screen.getByRole('button', { name: 'Načíst další' }))
    await waitFor(() => expect(within(screen.getByRole('grid', { name: 'Problémy (57)' })).getAllByRole('row')).toHaveLength(58))
    await choose(/Závažnost/, 'Varování')
    await waitFor(() => expect(fake.calls.some((c) => c.path.endsWith('/issues') && c.query?.severity === 'warning')).toBe(true))
    await waitFor(() => expect(within(screen.getByRole('grid', { name: 'Problémy (57)' })).queryByText('Chyba')).toBeNull())
    expect(await axeViolations(container)).toEqual([])
  })

  it('ostrý běh jen z dokončeného zkušebního se stejnou verzí mapování, s potvrzením', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    const dry = fake.imports.runId(1)
    renderApp(fake, `/settings/import/runs/${dry}`)
    await userEvent.click(await screen.findByRole('button', { name: 'Spustit ostrý běh' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Spustit ostrý běh?' })
    expect(within(dialog).getByText(/podle mapování verze 1 s rozsahem tohoto zkušebního běhu. Zkušební běh ohlásil 8 problémů/)).toBeTruthy()
    expect(await axeViolations(dialog)).toEqual([])
    await userEvent.click(within(dialog).getByRole('button', { name: 'Spustit ostrý běh' }))
    expect(await screen.findByRole('heading', { name: 'Ostrý běh ze zdroje HubSpot', level: 2 })).toBeTruthy()
    const post = fake.calls.find((c) => c.method === 'POST' && c.path === '/v1/import/runs')!
    expect(post.body).toEqual({ source: 'hubspot', mode: 'live', dry_run_id: dry })
    expect(screen.getByRole('link', { name: 'Zobrazit zkušební běh' }).getAttribute('href')).toBe(`/settings/import/runs/${dry}`)

    fake.imports.advance()
    fake.imports.advance()
    await userEvent.click(screen.getByRole('button', { name: 'Obnovit stav' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Zastaveno'))
    // Nemapovaná fáze obchodu zastaví ostrý běh, zapsané stránky zůstávají.
    expect(screen.getByText('Běh se zastavil')).toBeTruthy()
    expect(screen.getByText(/Zdroj má fázi bez mapování/)).toBeTruthy()
    expect(screen.getByText(/Záznamy, které ostrý běh už zapsal, zůstávají/)).toBeTruthy()
  })

  it('ze zkušebního běhu jen jeden ostrý běh: místo tlačítka odkaz na vzniklý ostrý běh (ADR-160)', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    const dry = fake.imports.runId(1)
    const view = renderApp(fake, `/settings/import/runs/${dry}`)
    await userEvent.click(await screen.findByRole('button', { name: 'Spustit ostrý běh' }))
    await userEvent.click(within(await screen.findByRole('alertdialog', { name: 'Spustit ostrý běh?' })).getByRole('button', { name: 'Spustit ostrý běh' }))
    expect(await screen.findByRole('heading', { name: 'Ostrý běh ze zdroje HubSpot', level: 2 })).toBeTruthy()
    const live = fake.imports.runs.find((r) => r.dry_run_id === dry)!
    await userEvent.click(screen.getByRole('link', { name: 'Zobrazit zkušební běh' }))
    expect(await screen.findByText(/Z tohoto zkušebního běhu už ostrý běh vznikl/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Spustit ostrý běh' })).toBeNull()
    expect(screen.getByRole('link', { name: 'Otevřít ostrý běh' }).getAttribute('href')).toBe(`/settings/import/runs/${live.id}`)
    expect(await axeViolations(view.container)).toEqual([])
    view.unmount()

    // Ostrý běh zrušený před zahájením nic nezapsal, tlačítko se vrátí.
    const other = fakeApi({ permissions: ADMIN })
    const otherDry = other.imports.runId(1)
    other.imports.post('/v1/import/runs', { source: 'hubspot', mode: 'live', dry_run_id: otherDry }, {})
    const queued = other.imports.runs.find((r) => r.dry_run_id === otherDry)!
    other.imports.post(`/v1/import/runs/${queued.id}/cancel`, undefined, { ifMatch: queued.version })
    renderApp(other, `/settings/import/runs/${otherDry}`)
    expect(await screen.findByRole('button', { name: 'Spustit ostrý běh' })).toBeTruthy()
    expect(screen.queryByText(/Z tohoto zkušebního běhu už ostrý běh vznikl/)).toBeNull()
  })

  it('po změně mapování ostrý běh ze staršího zkušebního nejde a 409 z API je srozumitelné', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    fake.imports.sources[0]!.mapping_version = 2
    const view = renderApp(fake, `/settings/import/runs/${fake.imports.runId(1)}`)
    expect(await screen.findByText(/Mapování se od tohoto zkušebního běhu změnilo \(nyní verze 2, běh použil verzi 1\)/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Spustit ostrý běh' })).toBeNull()
    view.unmount()

    // Jiný běh mezitím spustil jiný správce.
    const other = fakeApi({ permissions: ADMIN })
    renderApp(other, `/settings/import/runs/${other.imports.runId(1)}`)
    await userEvent.click(await screen.findByRole('button', { name: 'Spustit ostrý běh' }))
    const dialog = await screen.findByRole('alertdialog')
    other.imports.runs.push({ ...other.imports.runs[0]!, id: 'a1000000-0000-4000-8000-000000000999', status: 'running' })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Spustit ostrý běh' }))
    expect((await within(dialog).findByRole('alert')).textContent).toContain('Jiný běh importu čeká nebo běží')
  })

  it('zrušení běhu s If-Match a konflikt 412 nabídne načtení znovu', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    renderApp(fake, SOURCE)
    await screen.findByText(/Nemapováno:/)
    await userEvent.click(screen.getByRole('button', { name: 'Spustit zkušební běh' }))
    await screen.findByRole('heading', { name: 'Zkušební běh ze zdroje HubSpot', level: 2 })
    const runId = fake.imports.runs.at(-1)!.id

    fake.failNext.set(`POST /v1/import/runs/${runId}/cancel`, fake.problem(412, 'precondition-failed'))
    await userEvent.click(screen.getByRole('button', { name: 'Zrušit běh' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Zrušit běh importu?' })
    expect(within(dialog).getByText(/Záznamy, které ostrý běh už zapsal, zůstanou/)).toBeTruthy()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Zrušit běh' }))
    expect(await within(dialog).findByText(/Záznam mezitím změnil někdo jiný/)).toBeTruthy()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Načíst znovu' }))
    await waitFor(() => expect(within(dialog).queryByText(/Záznam mezitím změnil někdo jiný/)).toBeNull())
    await userEvent.click(within(dialog).getByRole('button', { name: 'Zrušit běh' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByRole('status').textContent).toContain('Zrušeno')
    const cancels = fake.calls.filter((c) => c.method === 'POST' && c.path === `/v1/import/runs/${runId}/cancel`)
    expect(cancels.map((c) => (c.opts as { ifMatch: number }).ifMatch)).toEqual([1, 1])
    // Zrušení i jeho opakování po konfliktu nesou stejný Idempotency-Key, dokud se akce nepovede.
    expect(new Set(cancels.map((c) => (c.opts as { idempotencyKey: string }).idempotencyKey)).size).toBe(1)
    expect(fake.imports.runs.at(-1)!.status).toBe('cancelled')
  })
})
