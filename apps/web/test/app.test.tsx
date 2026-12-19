import { describe, expect, it } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import { fakeApi } from './fakeApi'
import { ApiError } from '../src/api/client'
import { axeViolations } from './axe'

const renderApp = (fake: ReturnType<typeof fakeApi>, path = '/accounts') => render(<App api={fake.api} logout={() => {}} initialPath={path} />)

describe('rozvržení a pohled Firmy', () => {
  it('lišta, navigace podle oprávnění a texty z katalogu bez porušení přístupnosti', async () => {
    const fake = fakeApi()
    const { container } = renderApp(fake)
    expect(await screen.findByRole('heading', { name: 'Firmy', level: 1 })).toBeTruthy()
    const nav = screen.getByRole('navigation', { name: 'Navigace' })
    expect(within(nav).getByRole('link', { name: 'Firmy' }).getAttribute('aria-current')).toBe('page')
    expect(screen.getByRole('button', { name: /profil uživatele/ }).textContent).toBe('Jana Nováková')
    await screen.findByRole('rowheader', { name: 'Firma 00' })
    expect(await axeViolations(container)).toEqual([])
  })

  it('bez oprávnění ke čtení firem navigace položku nemá a tlačítko Nová firma chybí bez zápisu', async () => {
    renderApp(fakeApi({ permissions: ['crm:users:read'] }))
    await screen.findByRole('navigation', { name: 'Navigace' })
    expect(screen.queryByRole('link', { name: 'Firmy' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Nová firma' })).toBeNull()
  })

  it('kurzorové stránkování a hledání v URL', async () => {
    const fake = fakeApi()
    renderApp(fake)
    await screen.findByRole('rowheader', { name: 'Firma 49' })
    expect(screen.queryByRole('rowheader', { name: 'Firma 50' })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Načíst další' }))
    expect(await screen.findByRole('rowheader', { name: 'Firma 59' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Načíst další' })).toBeNull()

    await userEvent.type(screen.getByRole('searchbox', { name: 'Hledat podle názvu nebo IČO' }), 'nic{Enter}')
    expect(await screen.findByText('Hledání nic nenašlo.')).toBeTruthy()
    expect(fake.calls.at(-1)).toMatchObject({ path: '/v1/accounts', query: { q: 'nic' } })
  })
})

describe('založení firmy', () => {
  // Dva samostatné průchody dialogem místo jednoho dlouhého. Hodnoty, u kterých nejde o psaní po znacích, se vkládají
  // přes paste, protože každý stisk klávesy překresluje celou aplikaci a test se blížil limitu 5 s.
  const openDialog = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(await screen.findByRole('button', { name: 'Nová firma' }))
    return screen.findByRole('dialog', { name: 'Nová firma' })
  }
  const fill = async (user: ReturnType<typeof userEvent.setup>, field: HTMLElement, value: string) => {
    await user.clear(field)
    await user.click(field)
    await user.paste(value)
  }

  it('neplatné IČO zastaví odeslání už v prohlížeči a dialog nemá porušení přístupnosti', async () => {
    const fake = fakeApi()
    const user = userEvent.setup()
    renderApp(fake)
    const dialog = await openDialog(user)
    expect(await axeViolations(dialog)).toEqual([])
    await fill(user, within(dialog).getByRole('textbox', { name: /Název/ }), 'Gama s.r.o.')
    await fill(user, within(dialog).getByRole('textbox', { name: 'IČO' }), '1234')
    await user.click(within(dialog).getByRole('button', { name: 'Založit firmu' }))
    expect(await within(dialog).findByText('IČO má 8 číslic')).toBeTruthy()
    expect(fake.calls.some((c) => c.method === 'POST')).toBe(false)
  })

  it('chyba 422 z API se ukáže u pole a opakování pošle týž Idempotency-Key', async () => {
    const fake = fakeApi()
    const user = userEvent.setup()
    renderApp(fake)
    const dialog = await openDialog(user)
    await fill(user, within(dialog).getByRole('textbox', { name: /Název/ }), 'Gama s.r.o.')
    fake.failNext.set('POST /v1/accounts', fake.problem(422, 'validation', 'Neplatný požadavek', [{ field: 'ico', message: 'Aktivní firma se stejným IČO už existuje' }]))
    await fill(user, within(dialog).getByRole('textbox', { name: 'IČO' }), '12345678')
    await user.click(within(dialog).getByRole('button', { name: 'Založit firmu' }))
    expect(await within(dialog).findByText('Aktivní firma se stejným IČO už existuje')).toBeTruthy()

    await user.clear(within(dialog).getByRole('textbox', { name: 'IČO' }))
    await user.click(within(dialog).getByRole('button', { name: 'Založit firmu' }))
    expect(await screen.findByRole('heading', { name: 'Gama s.r.o.', level: 1 })).toBeTruthy()
    const posts = fake.calls.filter((c) => c.method === 'POST')
    expect(posts).toHaveLength(2)
    expect(posts[0]!.body).toEqual({ name: 'Gama s.r.o.', ico: '12345678', owner_id: fake.ME })
    expect(posts[1]!.body).toEqual({ name: 'Gama s.r.o.', owner_id: fake.ME })
    // Neúspěšný požadavek server vrátí i s rezervací klíče, opakování stejného pokusu tedy nese týž klíč (UX 9).
    expect((posts[0]!.opts as { idempotencyKey: string }).idempotencyKey).toBe((posts[1]!.opts as { idempotencyKey: string }).idempotencyKey)
  })
})

describe('stránka firmy', () => {
  it('souhrn, související kontakty a obchody s formátem částky a data', async () => {
    const fake = fakeApi()
    const { container } = renderApp(fake, `/accounts/${fake.accounts[0]!.id}`)
    expect(await screen.findByRole('heading', { name: 'Firma 00', level: 1 })).toBeTruthy()
    expect(screen.getByText('IČO 12345678')).toBeTruthy()
    await userEvent.click(screen.getByRole('tab', { name: 'Související' }))
    expect(await screen.findByRole('rowheader', { name: 'Eva Malá' })).toBeTruthy()
    expect(await screen.findByRole('rowheader', { name: 'Licence' })).toBeTruthy()
    expect(screen.getByText(/125\s000,00\sKč/)).toBeTruthy()
    expect(screen.getByText('15. 12. 2026')).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])
  })

  it('neexistující záznam vypadá stejně jako záznam mimo rozsah dat', async () => {
    renderApp(fakeApi(), '/accounts/10000000-0000-4000-8000-000000000999')
    expect(await screen.findByText('Záznam neexistuje nebo k němu nemáte přístup.')).toBeTruthy()
  })

  it('souběžná změna: 412 nabídne načtení nebo přepsání a přepsání použije novou verzi', async () => {
    const fake = fakeApi()
    const account = fake.accounts[1]!
    renderApp(fake, `/accounts/${account.id}`)
    await userEvent.click(await screen.findByRole('button', { name: 'Upravit' }))
    // Jiný uživatel mezitím změnil firmu.
    ;(account as { version: number }).version = 2
    const name = screen.getByRole('textbox', { name: /Název/ })
    await userEvent.clear(name)
    await userEvent.type(name, 'Nový název')
    await userEvent.click(screen.getByRole('button', { name: 'Uložit' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Záznam mezitím změnil někdo jiný')
    await userEvent.click(within(alert).getByRole('button', { name: 'Přepsat mými hodnotami' }))
    expect(await screen.findByRole('heading', { name: 'Nový název', level: 1 })).toBeTruthy()
    const patches = fake.calls.filter((c) => c.method === 'PATCH')
    expect(patches.map((p) => (p.opts as { ifMatch: number }).ifMatch)).toEqual([1, 2])
    expect(patches[1]!.body).toEqual({ name: 'Nový název' })
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })
})

describe('profil uživatele', () => {
  it('volba jazyka nabídne zapnuté jazyky, uloží s If-Match a znovu načte texty', async () => {
    const fake = fakeApi()
    renderApp(fake)
    await screen.findByRole('heading', { name: 'Firmy', level: 1 })
    await userEvent.click(screen.getByRole('button', { name: /profil uživatele/ }))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Jazyk' }))
    const dialog = await screen.findByRole('dialog', { name: 'Jazyk aplikace' })
    await userEvent.click(await within(dialog).findByRole('button', { name: /Jazyk/ }))
    expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual(['Výchozí jazyk firmy', 'Čeština'])
    await userEvent.click(screen.getByRole('option', { name: 'Výchozí jazyk firmy' }))
    const before = fake.calls.filter((c) => c.path === '/v1/users/me').length
    await userEvent.click(within(dialog).getByRole('button', { name: 'Uložit' }))
    await waitFor(() => expect(fake.calls.filter((c) => c.path === '/v1/users/me').length).toBe(before + 1))
    const put = fake.calls.find((c) => c.method === 'PUT')!
    expect([put.path, put.body, (put.opts as { ifMatch: number }).ifMatch]).toEqual(['/v1/users/me/preferences', { locale: null }, 2])
  })
})

describe('zapamatovaná karta stránky záznamu (UX 6)', () => {
  it('po návratu na firmu je otevřená poslední karta', async () => {
    const fake = fakeApi({ permissions: ['crm:accounts:read', 'crm:users:read'] })
    const first = renderApp(fake, `/accounts/${fake.accounts[0]!.id}`)
    await userEvent.click(await screen.findByRole('tab', { name: 'Související' }))
    first.unmount()
    renderApp(fake, `/accounts/${fake.accounts[1]!.id}`)
    expect((await screen.findByRole('tab', { name: 'Související' })).getAttribute('aria-selected')).toBe('true')
  })
})

describe('lišta a navigace (UX 3)', () => {
  it('+ Nový nabídne typy podle oprávnění a otevře dialog založení', async () => {
    const fake = fakeApi({ permissions: ['crm:accounts:read', 'crm:deals:read', 'crm:deals:write', 'crm:users:read'] })
    renderApp(fake, '/accounts')
    await screen.findByRole('heading', { name: 'Firmy', level: 1 })
    await userEvent.click(screen.getByRole('button', { name: '+ Nový' }))
    expect((await screen.findAllByRole('menuitem')).map((m) => m.textContent)).toEqual(['Obchod'])
    await userEvent.click(screen.getByRole('menuitem', { name: 'Obchod' }))
    expect(await screen.findByRole('dialog', { name: 'Nový obchod' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Obchody', level: 1, hidden: true })).toBeTruthy()
  })

  it('navigaci jde sbalit, názvy oblastí zůstanou přístupné', async () => {
    renderApp(fakeApi({ permissions: ['crm:accounts:read', 'crm:users:read'] }), '/accounts')
    const toggle = await screen.findByRole('button', { name: 'Sbalit navigaci' })
    await userEvent.click(toggle)
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('link', { name: 'Firmy' })).toBeTruthy()
    expect(window.localStorage.getItem('crm.nav.collapsed')).toBe('true')
  })
})

describe('hlášení chyb (UX 9)', () => {
  const forbidden = (fake: ReturnType<typeof fakeApi>) =>
    fake.failNext.set('GET /v1/accounts', new ApiError(403, { type: 'https://crm.example.cz/problems/forbidden', title: 'Zakázáno', status: 403, detail: 'Chybí oprávnění: crm:accounts:read' }))

  it('403 řekne, že akce není povolená, název oprávnění vidí jen správce', async () => {
    const user = fakeApi({ permissions: ['crm:accounts:read', 'crm:users:read'] })
    forbidden(user)
    const first = renderApp(user)
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Na tuto akci nemáte oprávnění.')
    expect(alert.textContent).not.toContain('crm:accounts:read')
    first.unmount()
    const admin = fakeApi({ permissions: ['crm:accounts:read', 'crm:users:read', 'crm:settings:admin'] })
    forbidden(admin)
    renderApp(admin)
    expect((await screen.findByRole('alert')).textContent).toContain('crm:accounts:read')
  })
})

describe('vypnutý modul (ADR-137)', () => {
  it('oblast vypnutého modulu chybí, oblasti a položky Nový jádra zůstanou, hledání a upozornění se skryjí s modulem', async () => {
    const permissions = ['crm:accounts:read', 'crm:deals:read', 'crm:deals:write', 'crm:accounts:write', 'crm:tasks:read', 'crm:users:read']
    renderApp(fakeApi({ permissions, disabledModules: ['tasks', 'search', 'notifications'] }), '/accounts')
    const nav = await screen.findByRole('navigation', { name: 'Navigace' })
    expect(within(nav).queryByRole('link', { name: 'Úkoly' })).toBeNull()
    expect(within(nav).getByRole('link', { name: 'Obchody' })).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: '+ Nový' }))
    expect((await screen.findAllByRole('menuitem')).map((m) => m.textContent)).toEqual(['Firma', 'Obchod'])
    expect(screen.queryByRole('button', { name: /^Hledat/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /^Upozornění/ })).toBeNull()
  })

  it('se zapnutými moduly hledání i upozornění v liště jsou', async () => {
    renderApp(fakeApi(), '/accounts')
    expect(await screen.findByRole('button', { name: /^Hledat/ })).toBeTruthy()
    expect(await screen.findByRole('button', { name: /^Upozornění/ })).toBeTruthy()
  })

  it('503 module-disabled řekne, že je část aplikace vypnutá, bez opakování', async () => {
    const fake = fakeApi({ permissions: ['crm:accounts:read', 'crm:users:read'] })
    fake.failNext.set('GET /v1/accounts', new ApiError(503, { type: 'https://crm.example.cz/problems/module-disabled', title: 'Modul je vypnutý', status: 503, detail: 'Modul core je dočasně vypnutý.' }))
    renderApp(fake)
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Tato část aplikace je dočasně vypnutá.')
    expect(alert.textContent).not.toContain('core')
    expect(within(alert).queryByRole('button', { name: 'Zkusit znovu' })).toBeNull()
  })
})

describe('hustota zobrazení (UX 14)', () => {
  it('volba v profilu přepne pohodlnou hustotu a zapamatuje si ji', async () => {
    renderApp(fakeApi({ permissions: ['crm:accounts:read', 'crm:users:read'] }))
    await screen.findByRole('heading', { name: 'Firmy', level: 1 })
    expect(document.documentElement.dataset.density).toBe('compact')
    await userEvent.click(screen.getByRole('button', { name: /profil uživatele/ }))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Hustota zobrazení' }))
    await userEvent.click(await screen.findByRole('radio', { name: /Pohodlná/ }))
    expect(document.documentElement.dataset.density).toBe('comfortable')
    expect(window.localStorage.getItem('crm.density')).toBe('comfortable')
  })
})

describe('leady z konverze na stránce firmy (UX 6.1, ADR-124)', () => {
  it('související ukazují leady, ze kterých firma vznikla', async () => {
    const fake = fakeApi({ permissions: ['crm:accounts:read', 'crm:leads:read', 'crm:users:read'] })
    renderApp(fake, `/accounts/${fake.accounts[0]!.id}`)
    await userEvent.click(await screen.findByRole('tab', { name: 'Související' }))
    const section = await screen.findByRole('region', { name: 'Leady z konverze' })
    expect((await within(section).findByRole('link', { name: 'Rudolf Převedený' })).getAttribute('href')).toBe('/leads/60000000-0000-4000-8000-000000000004')
  })
})
