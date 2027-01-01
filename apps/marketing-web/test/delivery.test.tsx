import { describe, expect, it } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import { createApi, type Api } from '../src/api/client'
import { bulkAction, bulkView, isStale, rateLevel, thresholdsOf, transactionalView, usageFraction } from '../src/features/delivery/deliveryModel'
import { axeViolations } from './axe'
import { fakeApi, sampleData, sampleDelivery, type DeliveryScenario } from './fakeApi'

type Opts = { role?: 'admin' | 'analyst'; delivery?: DeliveryScenario; permissions?: (p: string[]) => string[] }

// Testovací API s záznamem If-Match u akcí, které fakeApi do calls nezapisuje.
const open = async (opts: Opts = {}) => {
  const fake = fakeApi({ role: opts.role ?? 'admin', delivery: opts.delivery ?? 'active' })
  if (opts.permissions) fake.data.user.permissions = opts.permissions(fake.data.user.permissions)
  const ifMatch: (number | undefined)[] = []
  const api: Api = {
    ...fake.api,
    post: (path, body, o) => {
      ifMatch.push(o?.ifMatch)
      return fake.api.post(path, body, o)
    },
  }
  const view = render(<App api={api} logout={() => undefined} initialPath="/delivery" />)
  await screen.findByRole('heading', { level: 1, name: 'Stav doručení' })
  await screen.findByRole('heading', { level: 2, name: 'Hromadné zprávy' })
  return { ...fake, view, ifMatch }
}

const section = (name: string) => screen.getByRole('region', { name })
// Formátovač čísel dává nezlomitelné mezery, v porovnání buněk se berou jako běžná mezera.
const cells = (row: HTMLElement) => within(row).getAllByRole('cell').map((c) => c.textContent!.replace(/\s/g, ' '))

// Pravidla obrazovky (ADR-278, ADR-291).
describe('model stavu doručení', () => {
  it('stav proudů, úroveň měr, spotřeba, akce a souběh', () => {
    expect(transactionalView(sampleDelivery('active'))).toBe('running')
    expect(bulkView(sampleDelivery('slowed'))).toBe('slowed')
    expect(bulkView(sampleDelivery('paused'))).toBe('paused')
    expect(transactionalView(sampleDelivery('blocked'))).toBe('blocked')
    expect(bulkView(sampleDelivery('blocked'))).toBe('blocked')
    expect(rateLevel(null, 0, 2, 5, 100)).toBe('not_evaluated')
    expect(rateLevel(3.3, 60, 2, 5, 100)).toBe('small_sample')
    expect(rateLevel(1.99, 100, 2, 5, 100)).toBe('ok')
    expect(rateLevel(2, 100, 2, 5, 100)).toBe('slow')
    expect(rateLevel(0.3, 940, 0.1, 0.3, 100)).toBe('pause')
    expect(usageFraction(250, 1000)).toBe(0.25)
    expect(usageFraction(250, null)).toBeNull()
    expect(bulkAction('paused')).toBe('resume')
    expect(bulkAction('slowed')).toBe('pause')
    expect(bulkAction('active')).toBe('pause')
    expect([409, 412, 403, 422].map(isStale)).toEqual([true, true, false, false])
    const policies = sampleData().policies
    expect(thresholdsOf(policies)).toEqual({ minSample: 100, bounceSlow: 2, bouncePause: 5, complaintSlow: 0.1, complaintPause: 0.3, slowdownPercent: 50 })
    expect(thresholdsOf(undefined)).toBeNull()
  })

  it('klient API posílá If-Match jako verzi v uvozovkách', async () => {
    const seen: Headers[] = []
    const api = createApi({ fetch: (async (_url: string, init: RequestInit) => {
      seen.push(new Headers(init.headers))
      return new Response(JSON.stringify(sampleDelivery('paused')), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }) as typeof fetch, token: async () => 'x', unauthorized: () => undefined })
    await api.post('/v1/delivery/bulk-sending/pause', undefined, { ifMatch: 7 })
    expect(seen[0]!.get('If-Match')).toBe('"7"')
  })
})

describe('obrazovka Stav doručení', () => {
  it('běžící odesílání: proudy, nahřívání, spotřeba, malý vzorek a prahy, bez adres', async () => {
    const { view } = await open()
    expect(await axeViolations(view.container)).toEqual([])
    expect(screen.getByRole('link', { name: 'Stav doručení' })).toBeTruthy()
    const tx = section('Transakční zprávy')
    expect(within(tx).getByText('Běží')).toBeTruthy()
    expect(within(tx).getByText('37')).toBeTruthy()
    const bulk = section('Hromadné zprávy')
    expect(within(bulk).getByText('Běží')).toBeTruthy()
    expect(within(bulk).getByText('4. den, nahřívání od 22. 12. 2026')).toBeTruthy()
    expect(within(bulk).getByText('5 000')).toBeTruthy()
    expect(within(bulk).getByText('1 840 z 5 000 (37 %)')).toBeTruthy()
    expect(within(bulk).getByText('3 160')).toBeTruthy()
    const rep = section('Reputace hromadných zpráv')
    expect(within(rep).getByText('60 odeslaných zpráv, stav mění od 100')).toBeTruthy()
    expect(within(rep).getByText('Vzorek je menší než minimum, míry zatím stav odesílání nemění.')).toBeTruthy()
    const bounce = within(rep).getByRole('row', { name: /Trvalé odrazy/ })
    expect(cells(bounce)).toEqual(['3,3 %', '2 %', '5 %', 'Malý vzorek'])
    const complaint = within(rep).getByRole('row', { name: /Stížnosti/ })
    expect(cells(complaint)).toEqual(['0 %', '0,1 %', '0,3 %', 'Malý vzorek'])
    expect(view.container.textContent).not.toMatch(/@/)
    expect(within(bulk).getByRole('button', { name: 'Zastavit hromadné odesílání' })).toBeTruthy()
  })

  it('zpomaleno, zastaveno a blokováno po obnově', async () => {
    let r = await open({ delivery: 'slowed' })
    expect(within(section('Hromadné zprávy')).getByText('Zpomaleno')).toBeTruthy()
    expect(screen.getByText('Důvod: vysoká míra trvalých odrazů')).toBeTruthy()
    expect(screen.getByText('Ve zpomaleném stavu je strop snížený na 50 % a den nahřívání se neposouvá.')).toBeTruthy()
    expect(within(screen.getByRole('row', { name: /Trvalé odrazy/ })).getByText('Nad prahem zpomalení')).toBeTruthy()
    expect(screen.getByText('Čeká na ověření')).toBeTruthy()
    r.view.unmount()

    r = await open({ delivery: 'paused' })
    expect(within(section('Hromadné zprávy')).getByText('Zastaveno')).toBeTruthy()
    expect(screen.getByText('Důvod: vysoká míra stížností')).toBeTruthy()
    expect(within(screen.getByRole('row', { name: /Stížnosti/ })).getByText('Nad prahem zastavení')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Obnovit hromadné odesílání' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Zastavit hromadné odesílání' })).toBeNull()
    r.view.unmount()

    r = await open({ delivery: 'blocked' })
    expect(await axeViolations(r.view.container)).toEqual([])
    expect(screen.getByText(/Odesílání je blokované po obnově ze zálohy/)).toBeTruthy()
    expect(within(section('Transakční zprávy')).getByText('Blokováno po obnově')).toBeTruthy()
    expect(within(section('Hromadné zprávy')).getByText('Blokováno po obnově')).toBeTruthy()
    expect(screen.getByText('Po odblokování: Běží')).toBeTruthy()
    expect(screen.getByText('Nahřívání ještě nezačalo')).toBeTruthy()
    expect(cells(screen.getByRole('row', { name: /Trvalé odrazy/ }))).toEqual(['Zatím nevyhodnoceno', '2 %', '5 %', 'Nevyhodnoceno'])
  })

  it('analytik stav čte bez akcí, bez oprávnění k nastavení se prahy neukážou, bez mk:delivery:read není v navigaci', async () => {
    let r = await open({ role: 'analyst', delivery: 'paused' })
    expect(screen.queryByRole('button', { name: /hromadné odesílání/ })).toBeNull()
    r.view.unmount()

    r = await open({ permissions: (p) => p.filter((x) => x !== 'mk:settings:read') })
    const rep = section('Reputace hromadných zpráv')
    expect(within(rep).queryByRole('columnheader', { name: 'Zpomalení od' })).toBeNull()
    expect(within(rep).getByText(/K jejich zobrazení je potřeba oprávnění ke čtení nastavení/)).toBeTruthy()
    expect(r.calls.some((c) => c.path === '/v1/settings/policies')).toBe(false)
    r.view.unmount()

    const fake = fakeApi()
    fake.data.user.permissions = fake.data.user.permissions.filter((x) => !x.startsWith('mk:delivery:'))
    render(<App api={fake.api} logout={() => undefined} initialPath="/campaigns" />)
    await screen.findByRole('heading', { level: 1, name: 'Kampaně' })
    expect(screen.queryByRole('link', { name: 'Stav doručení' })).toBeNull()
  })

  it('zastavení v potvrzovacím dialogu s If-Match z verze stavu, potom obnovení do stavu zpomaleno', async () => {
    const user = userEvent.setup()
    const { ifMatch, calls, view } = await open()
    await user.click(screen.getByRole('button', { name: 'Zastavit hromadné odesílání' }))
    const dialog = await screen.findByRole('dialog', { name: 'Zastavit hromadné odesílání' })
    expect(within(dialog).getByText(/Transakční zprávy odchází dál/)).toBeTruthy()
    expect(await axeViolations(dialog)).toEqual([])
    await user.click(within(dialog).getByRole('button', { name: 'Zrušit' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(calls.filter((c) => c.method === 'POST')).toEqual([])

    await user.click(screen.getByRole('button', { name: 'Zastavit hromadné odesílání' }))
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Zastavit odesílání' }))
    expect(await screen.findByText('Hromadné odesílání je zastavené. Zprávy zůstávají ve frontě.')).toBeTruthy()
    expect(calls.filter((c) => c.method === 'POST').map((c) => c.path)).toEqual(['/v1/delivery/bulk-sending/pause'])
    expect(ifMatch).toEqual([2])
    expect(within(section('Hromadné zprávy')).getByText('Zastaveno')).toBeTruthy()
    expect(screen.getByText('Důvod: ruční zastavení')).toBeTruthy()

    await user.click(screen.getByRole('button', { name: 'Obnovit hromadné odesílání' }))
    const resume = await screen.findByRole('dialog', { name: 'Obnovit hromadné odesílání' })
    expect(within(resume).getByText(/poběží zpomaleně se stropem sníženým na 50 %/)).toBeTruthy()
    await user.click(within(resume).getByRole('button', { name: 'Obnovit odesílání' }))
    expect(await screen.findByText('Hromadné odesílání je obnovené a běží zpomaleně.')).toBeTruthy()
    expect(ifMatch).toEqual([2, 3])
    expect(within(section('Hromadné zprávy')).getByText('Zpomaleno')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Zastavit hromadné odesílání' })).toBeTruthy()
    expect(await axeViolations(view.container)).toEqual([])
  })

  it('souběh: změněná verze (412) i obnovení nezastaveného odesílání (409) zavřou dialog, ukážou hlášku a načtou stav znovu', async () => {
    const user = userEvent.setup()
    const { data, calls } = await open({ delivery: 'paused' })
    // Jiný správce mezitím odesílání obnovil, obrazovka drží starý stav.
    Object.assign(data.delivery, { bulk: { ...data.delivery.bulk, state: 'slowed', reason: null }, version: data.delivery.version + 1 })
    await user.click(screen.getByRole('button', { name: 'Obnovit hromadné odesílání' }))
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Obnovit odesílání' }))
    expect((await screen.findByRole('alert')).textContent).toMatch(/Stav hromadného odesílání se mezitím změnil, akce se neprovedla/)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(within(section('Hromadné zprávy')).getByText('Zpomaleno')).toBeTruthy())
    expect(calls.filter((c) => c.path === '/v1/delivery/status').length).toBe(2)
    expect(screen.getByRole('button', { name: 'Zastavit hromadné odesílání' })).toBeTruthy()
  })

  it('409 u obnovení se stejnou verzí vede ke stejné hlášce a novému načtení', async () => {
    const user = userEvent.setup()
    const { data, calls } = await open({ delivery: 'paused' })
    // Stav se změnil bez zvýšení verze, API vrátí 409 podle kontraktu.
    data.delivery.bulk.state = 'slowed'
    await user.click(screen.getByRole('button', { name: 'Obnovit hromadné odesílání' }))
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Obnovit odesílání' }))
    expect((await screen.findByRole('alert')).textContent).toMatch(/akce se neprovedla/)
    await waitFor(() => expect(calls.filter((c) => c.path === '/v1/delivery/status').length).toBe(2))
    await waitFor(() => expect(within(section('Hromadné zprávy')).getByText('Zpomaleno')).toBeTruthy())
  })
})
