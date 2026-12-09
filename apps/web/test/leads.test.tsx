import { describe, expect, it } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import { fakeApi } from './fakeApi'
import { axeViolations } from './axe'

const WRITER = ['crm:accounts:read', 'crm:accounts:write', 'crm:contacts:read', 'crm:contacts:write', 'crm:leads:read', 'crm:leads:write', 'crm:deals:read', 'crm:deals:write', 'crm:processes:read', 'crm:users:read']
const renderApp = (fake: ReturnType<typeof fakeApi>, path: string) => render(<App api={fake.api} logout={() => {}} initialPath={path} />)
const lead = (n: number) => `/leads/60000000-0000-4000-8000-00000000000${n}`
const posts = (fake: ReturnType<typeof fakeApi>, suffix: string) => fake.calls.filter((c) => c.method === 'POST' && c.path.endsWith(suffix))

describe('leady (UX 6.3)', () => {
  it('pohled ukazuje otevřené leady s prošlou lhůtou, filtr stavu je v URL', async () => {
    const fake = fakeApi({ permissions: WRITER })
    const { container } = renderApp(fake, '/leads')
    const row = (await screen.findByRole('rowheader', { name: 'Jan Nový' })).closest('tr')!
    expect(within(row).getByText(/lhůta uplynula/)).toBeTruthy()
    expect(screen.getByRole('rowheader', { name: 'Petra Kvalitní' })).toBeTruthy()
    expect(screen.queryByRole('rowheader', { name: 'Ota Odmítnutý' })).toBeNull()
    expect(fake.calls.find((c) => c.path === '/v1/leads')!.query).toMatchObject({ active: true })
    expect(await axeViolations(container)).toEqual([])
    await userEvent.click(screen.getByRole('button', { name: /Stav/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'Diskvalifikované' }))
    expect(await screen.findByRole('rowheader', { name: 'Ota Odmítnutý' })).toBeTruthy()
  })

  it('založení leadu ukáže možné duplicity', async () => {
    const fake = fakeApi({ permissions: WRITER })
    renderApp(fake, '/leads')
    await userEvent.click(await screen.findByRole('button', { name: 'Nový lead' }))
    const dialog = await screen.findByRole('dialog', { name: 'Nový lead' })
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Příjmení/ }), 'Nový')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Založit lead' }))
    const notice = (await screen.findByText(/Našli jsme 1 možnou duplicitu/)).closest('[role="status"]') as HTMLElement
    expect((await within(notice).findByRole('link', { name: 'Petra Kvalitní, Omega a.s.' })).getAttribute('href')).toBe('/leads/60000000-0000-4000-8000-000000000002')
    expect(posts(fake, '/v1/leads')[0]!.body).toEqual({ last_name: 'Nový', source: 'manual', owner_id: fake.ME })
  })

  it('telefon leadu se převede na E.164 a neplatný formulář neodešle (ADR-128)', async () => {
    const fake = fakeApi({ permissions: WRITER })
    renderApp(fake, '/leads')
    await userEvent.click(await screen.findByRole('button', { name: 'Nový lead' }))
    const dialog = await screen.findByRole('dialog', { name: 'Nový lead' })
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Příjmení/ }), 'Telefon')
    const phone = within(dialog).getByRole('textbox', { name: /Telefon/ })
    await userEvent.type(phone, '601 123')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Založit lead' }))
    expect(posts(fake, '/v1/leads')).toEqual([])
    await userEvent.clear(phone)
    await userEvent.type(phone, '+420 601 123 456')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Založit lead' }))
    await waitFor(() => expect(posts(fake, '/v1/leads')[0]!.body).toMatchObject({ last_name: 'Telefon', phone: '+420601123456' }))
  })

  it('pruh stavů, označení kontaktu a diskvalifikace s povinným důvodem', async () => {
    const fake = fakeApi({ permissions: WRITER })
    const { container } = renderApp(fake, lead(1))
    const bar = await screen.findByRole('navigation', { name: 'Pruh stavů leadu' })
    expect(within(bar).getByText(/Nový/).closest('[aria-current]')).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])
    await userEvent.click(screen.getByRole('button', { name: 'Označit jako kontaktovaný' }))
    await waitFor(() => expect(within(bar).getByText(/Kontaktovaný/).closest('[aria-current]')).toBeTruthy())
    expect(screen.queryByRole('button', { name: 'Označit jako kontaktovaný' })).toBeNull()

    await userEvent.click(screen.getByRole('button', { name: 'Diskvalifikovat' }))
    const dialog = await screen.findByRole('dialog', { name: 'Diskvalifikovat lead' })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Diskvalifikovat' }))
    expect(posts(fake, '/status')).toHaveLength(1)
    await userEvent.click(within(dialog).getByRole('button', { name: /Důvod diskvalifikace/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'Nelze kontaktovat' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Diskvalifikovat' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(posts(fake, '/status').map((c) => [c.body, (c.opts as { ifMatch: number }).ifMatch])).toEqual([
      [{ status: 'contacted' }, 1],
      [{ status: 'disqualified', reason_code: 'cannot_contact' }, 2],
    ])
    expect(await screen.findByText('Nelze kontaktovat')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Znovu otevřít' })).toBeNull()
  })

  it('znovuotevření jen s crm:leads:reopen', async () => {
    const fake = fakeApi({ permissions: [...WRITER, 'crm:leads:reopen'] })
    renderApp(fake, lead(3))
    await userEvent.click(await screen.findByRole('button', { name: 'Znovu otevřít' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Znovu otevřít' })).toBeNull())
    expect(posts(fake, '/status')[0]!.body).toEqual({ status: 'new' })
  })

  it('konverze ve třech krocích s přenosem podprocesů na obchod', async () => {
    const fake = fakeApi({ permissions: WRITER })
    renderApp(fake, lead(2))
    await userEvent.click(await screen.findByRole('button', { name: 'Konvertovat' }))
    const dialog = await screen.findByRole('dialog', { name: 'Konverze leadu' })
    expect(within(dialog).getByRole('radio', { name: 'Nová firma Omega a.s.' })).toHaveProperty('checked', true)
    expect(await axeViolations(dialog)).toEqual([])
    await userEvent.click(within(dialog).getByRole('button', { name: 'Další' }))
    await userEvent.click(within(dialog).getByRole('radio', { name: 'Existující kontakt' }))
    expect((within(dialog).getByRole('button', { name: 'Další' }) as HTMLButtonElement).disabled).toBe(true)
    await userEvent.click(within(dialog).getByRole('radio', { name: 'Nový kontakt z údajů leadu' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Další' }))
    expect(await within(dialog).findByText(/předprodej: přenese se na obchod/)).toBeTruthy()
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Částka obchodu/ }), '50 000')
    await userEvent.click(within(dialog).getByRole('button', { name: /Měna/ }))
    await userEvent.click(await screen.findByRole('option', { name: 'EUR' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Konvertovat' }))
    expect(await screen.findByRole('heading', { name: 'Licence', level: 1 })).toBeTruthy()
    const convert = posts(fake, '/convert')[0]!
    expect([convert.body, (convert.opts as { ifMatch: number }).ifMatch]).toEqual([{ create_deal: true, deal_name: 'Omega a.s.', deal_amount: { amount: '50000.00', currency: 'EUR' } }, 1])
  })

  it('konverze bez obchodu ukáže, co se stane s podprocesy', async () => {
    const fake = fakeApi({ permissions: WRITER })
    renderApp(fake, lead(2))
    await userEvent.click(await screen.findByRole('button', { name: 'Konvertovat' }))
    const dialog = await screen.findByRole('dialog', { name: 'Konverze leadu' })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Další' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Další' }))
    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'Založit obchod' }))
    expect(await within(dialog).findByText(/předprodej: zůstane na leadu/)).toBeTruthy()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Konvertovat' }))
    expect(await screen.findByRole('heading', { name: 'Firma 00', level: 1 })).toBeTruthy()
    expect(posts(fake, '/convert')[0]!.body).toEqual({ create_deal: false })
  })
})
