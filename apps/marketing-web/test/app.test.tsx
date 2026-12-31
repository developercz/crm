import { describe, expect, it } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import { axeViolations } from './axe'
import { fakeApi } from './fakeApi'

const open = async (path: string, heading: RegExp | string, opts: { role?: 'admin' | 'analyst' } = {}) => {
  const fake = fakeApi(opts)
  const view = render(<App api={fake.api} logout={() => undefined} initialPath={path} />)
  await screen.findByRole('heading', { level: 1, name: heading })
  return { ...fake, view }
}

// Obrazovky Marketingu nad testovacím API v jsdom, přístupnost přes axe (ADR-111, UX 15).
describe('web Marketingu', () => {
  it('úvodní stránka přejde na první obrazovku podle oprávnění a navigace odpovídá oprávněním', async () => {
    const { view } = await open('/', 'Odběratelé', { role: 'analyst' })
    const nav = screen.getByRole('navigation', { name: 'Hlavní navigace' })
    expect(within(nav).getAllByRole('link').map((l) => l.textContent)).toEqual(['Odběratelé', 'Účely souhlasu', 'Formuláře', 'Šablony e-mailů', 'Potlačené adresy', 'Nastavení'])
    expect(await axeViolations(view.container)).toEqual([])
  })

  it('odběratelé: seznam, hledání přesnou adresou a detail se souhlasy a důkazy', async () => {
    const user = userEvent.setup()
    const { view } = await open('/subscribers', 'Odběratelé')
    expect(await screen.findByText('jana.novakova@example.com')).toBeTruthy()
    expect(screen.getByText('Vymazaná adresa')).toBeTruthy()
    expect(screen.getByText(/zamčeno žádostí o výmaz/)).toBeTruthy()
    await user.type(screen.getByRole('searchbox', { name: 'Hledat podle celé e-mailové adresy' }), 'PETR.svoboda@example.com')
    await user.click(screen.getByRole('button', { name: 'Hledat' }))
    await waitFor(() => expect(screen.queryByText('jana.novakova@example.com')).toBeNull())
    await user.click(screen.getByRole('link', { name: 'petr.svoboda@example.com' }))
    await screen.findByRole('heading', { level: 1, name: 'petr.svoboda@example.com' })
    expect(screen.getByText('Jméno a další údaje kontaktu se spravují v CRM.')).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Důkazy souhlasu' })).toBeTruthy()
    expect(await axeViolations(view.container)).toEqual([])
  })

  it('odvolání souhlasu za odběratele s důvodem v dialogu', async () => {
    const user = userEvent.setup()
    const { calls } = await open('/subscribers/9c000000-0000-4000-8000-000000000001', 'jana.novakova@example.com')
    await user.click(screen.getByRole('button', { name: 'Odvolat souhlas newsletter' }))
    const dialog = await screen.findByRole('dialog', { name: 'Odvolat souhlas za odběratele' })
    expect(await axeViolations(dialog)).toEqual([])
    await user.type(within(dialog).getByRole('textbox', { name: /Důvod/ }), 'Telefonická žádost')
    await user.click(within(dialog).getByRole('button', { name: 'Odvolat souhlas' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.getAllByText('Odvoláno').length).toBeGreaterThan(0)
    expect(calls.find((c) => c.method === 'POST')).toMatchObject({ path: '/v1/subscribers/9c000000-0000-4000-8000-000000000001/consents/newsletter/withdraw', body: { reason: 'Telefonická žádost' } })
  })

  it('účely: nový účel, chyba pole z API a nová verze po změně textu', async () => {
    const user = userEvent.setup()
    const { view, data } = await open('/purposes', 'Účely souhlasu')
    expect(await axeViolations(view.container)).toEqual([])
    await user.click(screen.getByRole('button', { name: 'Nový účel' }))
    const dialog = await screen.findByRole('dialog', { name: 'Nový účel' })
    await user.type(within(dialog).getByRole('textbox', { name: /Klíč/ }), 'Akce')
    await user.type(within(dialog).getByRole('textbox', { name: /Název/ }), 'Akce a webináře')
    await user.type(within(dialog).getByRole('textbox', { name: /Popis/ }), 'Pozvánky')
    await user.click(within(dialog).getByRole('button', { name: 'Uložit' }))
    expect(await within(dialog).findByText('Hodnota nemá požadovaný tvar.')).toBeTruthy()
    const key = within(dialog).getByRole('textbox', { name: /Klíč/ })
    await user.clear(key)
    await user.type(key, 'akce')
    await user.click(within(dialog).getByRole('button', { name: 'Uložit' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(await screen.findByText('Akce a webináře')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Upravit účel newsletter' }))
    const edit = await screen.findByRole('dialog', { name: 'Upravit účel' })
    const label = within(edit).getByRole('textbox', { name: /Název/ })
    await user.clear(label)
    await user.type(label, 'Měsíční novinky')
    await user.click(within(edit).getByRole('button', { name: 'Uložit' }))
    await waitFor(() => expect(data.purposes[0]!.current_version).toBe(3))
  })

  it('formuláře: nový formulář s účely a povolenými weby a kód pro vložení', async () => {
    const user = userEvent.setup()
    const { view, calls } = await open('/forms', 'Formuláře')
    expect(await screen.findByRole('link', { name: 'Patička webu' })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Nový formulář' }))
    await screen.findByRole('heading', { level: 1, name: 'Nový formulář' })
    await user.type(screen.getByRole('textbox', { name: /Název/ }), 'Blog')
    await user.click(screen.getByRole('button', { name: 'Uložit' }))
    expect(await screen.findByText('Formulář musí mít aspoň jeden účel pro obchodní sdělení.')).toBeTruthy()
    await user.click(screen.getByRole('checkbox', { name: /Newsletter/ }))
    await user.click(screen.getByRole('checkbox', { name: 'https://www.example.com' }))
    await user.click(screen.getByRole('button', { name: 'Uložit' }))
    await screen.findByRole('heading', { level: 1, name: 'Blog' })
    expect(await screen.findByRole('heading', { name: 'Kód pro vložení' })).toBeTruthy()
    expect((screen.getByRole('textbox', { name: 'HTML formuláře' }) as HTMLTextAreaElement).value).toContain('data-mk-form')
    expect(calls.filter((c) => c.method === 'POST').at(-1)).toMatchObject({ body: { name: 'Blog', allowed_origins: ['https://www.example.com'], locale: 'cs-CZ' } })
    expect(await axeViolations(view.container)).toEqual([])
  })

  it('potlačené adresy: přidání, otisk bez adresy a odebrání jen ruční položky', async () => {
    const user = userEvent.setup()
    const { view } = await open('/suppressions', 'Potlačené adresy')
    expect(await screen.findByText('Adresa není známá, uložený je jen otisk')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Odebrat potlačení Adresa není známá/ })).toBeNull()
    await user.type(screen.getByRole('textbox', { name: /E-mailová adresa/ }), 'neplatna@example')
    await user.click(screen.getByRole('button', { name: 'Potlačit adresu' }))
    expect(await screen.findByText('Zadejte platnou e-mailovou adresu.')).toBeTruthy()
    await user.clear(screen.getByRole('textbox', { name: /E-mailová adresa/ }))
    await user.type(screen.getByRole('textbox', { name: /E-mailová adresa/ }), 'ruce@example.com')
    await user.click(screen.getByRole('button', { name: 'Potlačit adresu' }))
    expect(await screen.findByText('Adresa je potlačená.')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Odebrat potlačení jana.novakova@example.com' }))
    expect(await screen.findByText('Potlačení je odebrané.')).toBeTruthy()
    expect(await axeViolations(view.container)).toEqual([])
  })

  it('analytik vidí nastavení jen ke čtení a nemá akce zápisu', async () => {
    await open('/settings', 'Nastavení', { role: 'analyst' })
    expect(screen.queryByRole('button', { name: 'Přidat web' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Uložit' })).toBeNull()
  })

  it('nastavení: přidání povoleného webu a změna politiky podle jazyka', async () => {
    const user = userEvent.setup()
    const { view, data } = await open('/settings', 'Nastavení')
    await user.type(screen.getByRole('textbox', { name: /Adresa webu/ }), 'https://shop.example.com')
    await user.click(screen.getByRole('button', { name: 'Přidat web' }))
    expect(await screen.findByText('https://shop.example.com')).toBeTruthy()
    const ttl = await screen.findByRole('textbox', { name: /Platnost potvrzovacího odkazu/ })
    await user.clear(ttl)
    await user.type(ttl, '48')
    await user.type(screen.getByRole('textbox', { name: /Důvod změny/ }), 'Kratší platnost')
    await user.click(screen.getByRole('button', { name: 'Uložit' }))
    expect(await screen.findByText('Pravidla jsou uložená.')).toBeTruthy()
    expect(data.policies.values.double_opt_in_ttl_hours).toBe(48)
    expect(await axeViolations(view.container)).toEqual([])
  })
})
