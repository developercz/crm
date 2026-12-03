import { describe, expect, it } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import { fakeApi } from './fakeApi'
import { axeViolations } from './axe'

const ADMIN = ['crm:settings:admin', 'crm:users:read', 'crm:accounts:read']
const renderApp = (fake: ReturnType<typeof fakeApi>, path: string) => render(<App api={fake.api} logout={() => {}} initialPath={path} />)

describe('nastavení (UX 12)', () => {
  it('oblast Nastavení vidí jen držitel crm:settings:admin', async () => {
    renderApp(fakeApi({ permissions: ['crm:accounts:read', 'crm:users:read'] }), '/accounts')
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
