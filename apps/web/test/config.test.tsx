import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import { fakeApi } from './fakeApi'
import { axeViolations } from './axe'
import { conflictRef, isOverwritable, overwriteAll, packageError, visibleItems } from '../src/features/settings/configRules'
import type { ConfigDiffItem } from '../src/api/types'

const ADMIN = ['crm:settings:admin', 'crm:settings:config_export', 'crm:settings:config_import', 'crm:users:read', 'crm:accounts:read']
const renderApp = (fake: ReturnType<typeof fakeApi>, path: string) => render(<App api={fake.api} logout={() => {}} initialPath={path} />)
const FP = '0'.repeat(64)

// Balíček z jiného prostředí: nová položka, změna role s citlivým oprávněním, konflikt změny v ukázce a volitelně nepovolená změna typu pole.
function pkg(incompatible: boolean) {
  const items = [
    { kind: 'reason_code', key: 'deal_loss.termin', status: 'active', fingerprint: FP, data: { list: 'deal_loss', code: 'termin', label: 'Termín', label_translations: {}, order: 20 } },
    { kind: 'role', key: 'sales', status: 'active', fingerprint: FP, data: { permissions: ['crm:accounts:read', 'crm:accounts:write', 'crm:deals:read', 'crm:deals:write', 'crm:products:cost'] } },
    { kind: 'custom_field', key: 'account.obor', status: 'active', fingerprint: FP, data: { entity: 'account', key: 'obor', type: 'picklist', label: 'Obor podnikání', label_translations: {}, options: [{ code: 'it', label: 'IT', label_translations: {}, active: true }] } },
    ...(incompatible ? [{ kind: 'custom_field', key: 'contact.datum_narozeni', status: 'active', fingerprint: FP, data: { entity: 'contact', key: 'datum_narozeni', type: 'text', label: 'Datum narození', label_translations: {}, personal: true } }] : []),
  ]
  return { format: 'crm-config-package', format_version: 1, contract_version: '1.50.0', exported_at: '2026-12-27T08:00:00Z', source: { environment: 'staging' }, modules: ['access', 'settings'], kinds: ['role', 'custom_field', 'reason_code'], items, skipped: [], fingerprint: FP }
}
const file = (content: string, name = 'balicek.json') => new File([content], name, { type: 'application/json' })

describe('pravidla obrazovky Konfigurace', () => {
  const item = (over: Partial<ConfigDiffItem>): ConfigDiffItem => ({ kind: 'policy', key: 'x', module: 'settings', label: 'x', action: 'unchanged', reason: 'same', proposed: null, resolvable: false, incompatible: [], sensitive: [], changes: [], errors: [], ...over })
  it('konflikty první, beze změny skryté, přepsat jde jen konflikt změny v cíli', () => {
    const items = [item({ key: 'a' }), item({ key: 'b', action: 'add' }), item({ key: 'c', action: 'conflict', resolvable: true }), item({ key: 'd', action: 'conflict', reason: 'incompatible' })]
    expect(visibleItems(items, true).map((i) => i.key)).toEqual(['c', 'd', 'b'])
    expect(visibleItems(items, false).map((i) => i.key)).toEqual(['c', 'd', 'b', 'a'])
    expect(items.filter(isOverwritable).map(conflictRef)).toEqual(['policy/c'])
    expect([...overwriteAll(items, true)]).toEqual(['policy/c'])
    expect(packageError('{')).toEqual({ error: 'config.file_not_json' })
    expect(packageError('{"format":"jiny"}')).toEqual({ error: 'config.file_not_package' })
  })
})

describe('Konfigurace mezi prostředími (ADR-211, ADR-212)', () => {
  afterEach(() => cleanup())

  it('oddíl vidí jen držitel oprávnění konfigurace nebo správy, s vypnutým modulem se skryje', async () => {
    renderApp(fakeApi({ permissions: ['crm:accounts:read', 'crm:users:read'] }), '/settings')
    const nav = await screen.findByRole('navigation', { name: 'Sekce nastavení' })
    expect(within(nav).queryByRole('link', { name: 'Konfigurace' })).toBeNull()
    cleanup()
    renderApp(fakeApi({ permissions: ADMIN, disabledModules: ['config'] }), '/settings')
    expect(within(await screen.findByRole('navigation', { name: 'Sekce nastavení' })).queryByRole('link', { name: 'Konfigurace' })).toBeNull()
  })

  it('stažení balíčku uloží soubor JSON a ohlásí počet položek a vynechané druhy', async () => {
    const created: Blob[] = []
    URL.createObjectURL = (b: Blob) => (created.push(b), 'blob:konfigurace')
    URL.revokeObjectURL = () => {}
    const fake = fakeApi({ permissions: ADMIN })
    const { container } = renderApp(fake, '/settings/config')
    expect(await screen.findByRole('heading', { name: 'Konfigurace', level: 2 })).toBeTruthy()
    expect(await screen.findByRole('table', { name: 'Historie importů' })).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])
    await userEvent.click(screen.getByRole('button', { name: 'Stáhnout balíček konfigurace' }))
    expect(await screen.findByText(/Balíček s 5 položkami je stažený\. 1 položka zůstala mimo balíček: Firemní report\./)).toBeTruthy()
    const saved = JSON.parse(await created[0]!.text())
    expect(saved.format).toBe('crm-config-package')
  })

  it('neplatný soubor se nenahraje a ohlásí chybu', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    const { container } = renderApp(fake, '/settings/config')
    await screen.findByRole('heading', { name: 'Nahrání balíčku' })
    await userEvent.upload(container.querySelector('input[type=file]') as HTMLInputElement, file('není json'))
    expect((await screen.findByRole('alert')).textContent).toBe('Soubor není platný JSON.')
    expect(fake.calls.some((c) => c.method === 'POST' && c.path === '/v1/settings/config/imports')).toBe(false)
  })

  it('náhled rozdílů: nepovolená změna zablokuje použití, přepsání konfliktu a citlivá změna čeká na schválení, žadatel stáhne', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    const { container } = renderApp(fake, '/settings/config')
    await screen.findByRole('heading', { name: 'Nahrání balíčku' })
    await userEvent.upload(container.querySelector('input[type=file]') as HTMLInputElement, file(JSON.stringify(pkg(true))))
    expect(await screen.findByRole('heading', { name: 'Náhled importu konfigurace', level: 2 })).toBeTruthy()
    expect(screen.getByText('Tuto změnu pravidla nedovolují: změna typu pole.')).toBeTruthy()
    expect(screen.getByText(/Mění citlivá oprávnění: crm:products:cost/)).toBeTruthy()
    expect(screen.getByText('Zbývají 2 nevyřešené konflikty.')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Použít balíček' }) as HTMLButtonElement).disabled).toBe(true)
    expect(await axeViolations(container)).toEqual([])

    await userEvent.click(screen.getByRole('link', { name: 'Zpět na konfiguraci' }))
    await screen.findByRole('heading', { name: 'Nahrání balíčku' })
    await userEvent.upload(document.querySelector('input[type=file]') as HTMLInputElement, file(JSON.stringify(pkg(false))))
    await screen.findByRole('heading', { name: 'Náhled importu konfigurace', level: 2 })
    await userEvent.click(screen.getByRole('button', { name: 'Zobrazit 1 změnu položky Obor podnikání' }))
    expect(screen.getByRole('table', { name: 'Změny položky Obor podnikání' })).toBeTruthy()
    await userEvent.click(screen.getByRole('checkbox', { name: /Přepsat změnu v tomto prostředí \(Změnit: Obor podnikání\)/ }))
    expect(screen.getByText('Konflikty jsou vyřešené, balíček jde použít.')).toBeTruthy()
    await userEvent.type(screen.getByRole('textbox', { name: /Důvod změny/ }), 'Přenos z testu')
    await userEvent.click(screen.getByRole('button', { name: 'Použít balíček' }))
    expect(await screen.findByRole('heading', { name: 'Čeká na schválení' })).toBeTruthy()
    const apply = fake.calls.find((c) => c.method === 'POST' && c.path.endsWith('/apply'))!
    expect(apply.body).toEqual({ reason: 'Přenos z testu', overwrite: ['custom_field/account.obor'] })
    expect(screen.getByText('Svůj import schvalovat nemůžete, můžete ho stáhnout.')).toBeTruthy()
    await userEvent.type(screen.getByRole('textbox', { name: /Důvod stažení/ }), 'Omyl')
    await userEvent.click(screen.getByRole('button', { name: 'Stáhnout žádost' }))
    await waitFor(() => expect(screen.getAllByText('Staženo').length).toBeGreaterThan(0))
  })

  it('import čekající od jiného správce schválí správce a použije ho', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    renderApp(fake, '/settings/config')
    const table = await screen.findByRole('table', { name: 'Historie importů' })
    const pendingRow = within(table).getByText('Čeká na schválení').closest('tr')!
    await userEvent.click(within(pendingRow).getByRole('link'))
    expect(await screen.findByText(/Požádal Petr Svoboda/)).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: 'Schválit a použít' }))
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Čeká na schválení' })).toBeNull())
    expect(screen.getAllByText('Použito').length).toBeGreaterThan(0)
  })
})
