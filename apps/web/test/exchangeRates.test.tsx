import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/app/App'
import { fakeApi } from './fakeApi'
import { apiProblem, moduleDisabled, rateLimited } from './problem'
import { axeViolations } from './axe'
import type { ExchangeRateList } from '../src/api/types'

const ADMIN = ['crm:settings:admin', 'crm:users:read', 'crm:accounts:read']
const PATH = '/settings/exchange-rates'
const renderApp = (fake: ReturnType<typeof fakeApi>, path = PATH) => render(<App api={fake.api} logout={() => {}} initialPath={path} />)
const region = (name: string) => screen.getByRole('region', { name })
const setDate = (scope: HTMLElement, label: string, value: string) => fireEvent.change(within(scope).getByLabelText(label), { target: { value } })
const czk = (n: number) => new Intl.NumberFormat('cs-CZ', { style: 'currency', currency: 'CZK' }).format(n)

// Kurzy ČNB a přepočet měn (ADR-177). Den je pevně 24. 12. 2026 v 10:00, Štědrý den: ČNB nevyhlašuje, poslední
// lístek je z 23. 12. a kurz pro dnešek je předběžný. Ukázková historie začíná sto dní před dneškem.
// Pevné je jen Date, časovače běží, aby fungovalo dotazování na stav stažení.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-24T09:00:00Z') })
})
afterEach(() => {
  vi.useRealTimers()
})

describe('kurzy měn (ADR-177)', () => {
  it('přihlášený bez správy vidí stav a kurzy k datu se zvýrazněnými měnami bez akcí správce', async () => {
    const fake = fakeApi()
    const { container } = renderApp(fake)
    expect(await screen.findByRole('heading', { name: 'Kurzy měn', level: 2 })).toBeTruthy()
    const status = region('Stav kurzů')
    expect(await within(status).findByText('23. 12. 2026')).toBeTruthy()
    expect(within(status).getByText('Předběžný, platí poslední vyhlášený lístek a nový ještě může přijít')).toBeTruthy()
    expect(within(status).getByText('Zapnuté')).toBeTruthy()
    expect(within(status).queryByText('Poslední ruční stažení')).toBeNull()
    expect(screen.queryByRole('heading', { name: 'Ruční stažení kurzů' })).toBeNull()

    const rates = region('Kurzy k datu')
    const rows = await within(rates).findAllByRole('row')
    // Hlavička, potom měny obchodu z výchozí politiky allowed_currencies se štítkem (EUR, CZK lístek nemá), ostatní podle kódu.
    expect(rows.slice(1, 3).map((r) => within(r).getAllByRole('rowheader')[0]!.textContent)).toEqual(['EUR', 'AUD'])
    expect(within(rows[1]!).getByText('Měna obchodu')).toBeTruthy()
    expect(within(rows[1]!).getByText('euro')).toBeTruthy()
    expect(within(rows[2]!).queryByText('Měna obchodu')).toBeNull()
    expect(within(within(rates).getByRole('rowheader', { name: 'PLN' }).closest('tr')!).queryByText('Měna obchodu')).toBeNull()
    // Kurz japonského jenu platí za 100 jednotek.
    const jpy = within(rates).getByRole('rowheader', { name: 'JPY' }).closest('tr')!
    expect(within(jpy).getByText('100')).toBeTruthy()
    expect(within(rates).getByText(/Pro tento den platí lístek ze dne 23. 12. 2026/)).toBeTruthy()
    expect(within(rates).getByText('Předběžný kurz')).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])

  })

  it('rozšířená politika měn řadí na začátek všechny měny obchodu v jejím pořadí (ADR-181)', async () => {
    renderApp(fakeApi({ allowedCurrencies: ['CZK', 'EUR', 'PLN', 'GBP', 'USD'] }))
    const rates = await screen.findByRole('region', { name: 'Kurzy k datu' })
    await within(rates).findByRole('rowheader', { name: 'EUR' })
    const rows = within(rates).getAllByRole('row')
    expect(rows.slice(1, 6).map((r) => within(r).getAllByRole('rowheader')[0]!.textContent)).toEqual(['EUR', 'PLN', 'GBP', 'USD', 'AUD'])
    for (const row of rows.slice(1, 5)) expect(within(row).getByText('Měna obchodu')).toBeTruthy()
    expect(within(rows[5]!).queryByText('Měna obchodu')).toBeNull()
  })

  it('kurzy k datu: víkend, svátek a díra v historii bez akce správce', async () => {
    renderApp(fakeApi())
    const rates = await screen.findByRole('region', { name: 'Kurzy k datu' })
    await within(rates).findByRole('rowheader', { name: 'EUR' })
    // Sobota má lístek pátku a je potvrzená.
    setDate(rates, 'Datum', '2026-12-19')
    expect(await within(rates).findByText(/Pro tento den platí lístek ze dne 18. 12. 2026/)).toBeTruthy()
    expect(within(rates).queryByText('Předběžný kurz')).toBeNull()
    // Svátek 17. listopadu má lístek předchozího pracovního dne.
    setDate(rates, 'Datum', '2026-11-17')
    expect(await within(rates).findByText(/Pro tento den platí lístek ze dne 16. 11. 2026/)).toBeTruthy()
    // Den před staženou historií je díra, starší lístek se nedosadí.
    setDate(rates, 'Datum', '2026-09-01')
    const alert = await within(rates).findByRole('alert')
    expect(within(alert).getByText('Kurzy k 1. 9. 2026 chybí.')).toBeTruthy()
    expect(within(alert).getByText(/Doplní je správce v nastavení kurzů/)).toBeTruthy()
    expect(within(alert).queryByRole('button')).toBeNull()
  })

  it('přepočet částky podle jazyka uživatele s použitým kurzem, předběžný kurz a kurz za 100 jednotek', async () => {
    const fake = fakeApi()
    renderApp(fake)
    const form = await screen.findByRole('region', { name: 'Přepočet měn' })
    await within(form).findByRole('button', { name: /EUR – euro/ })
    await userEvent.type(within(form).getByRole('textbox', { name: 'Částka' }), '1 000,50')
    setDate(form, 'Datum', '2026-12-22')
    await userEvent.click(within(form).getByRole('button', { name: 'Přepočítat' }))
    await waitFor(() => expect(fake.calls.some((c) => c.path === '/v1/currency-conversion')).toBe(true))
    expect(fake.calls.find((c) => c.path === '/v1/currency-conversion')!.query).toEqual({ amount: '1000.50', from: 'EUR', to: 'CZK', date: '2026-12-22' })
    const eur = (fake.fx.get('/v1/exchange-rates', { date: '2026-12-22' }) as ExchangeRateList).items.find((r) => r.currency === 'EUR')!
    const output = form.querySelector('output')!
    await waitFor(() => expect(output.textContent).toContain(`= ${czk(Math.round(1000.5 * Number(eur.rate) * 100) / 100)}`))
    expect(output.textContent).toContain('Podle lístku ze dne 22. 12. 2026.')
    expect(output.textContent).not.toContain('Předběžný kurz')

    // Japonský jen má kurz za 100 jednotek, přepočet ho dělí množstvím. Dnešek je předběžný.
    await userEvent.click(within(form).getByRole('button', { name: /EUR – euro/ }))
    await userEvent.click(await screen.findByRole('option', { name: /JPY – japonský jen/ }))
    const amount = within(form).getByRole('textbox', { name: 'Částka' })
    await userEvent.clear(amount)
    await userEvent.type(amount, '10000')
    setDate(form, 'Datum', '2026-12-24')
    await userEvent.click(within(form).getByRole('button', { name: 'Přepočítat' }))
    const jpy = (fake.fx.get('/v1/exchange-rates', { date: '2026-12-23' }) as ExchangeRateList).items.find((r) => r.currency === 'JPY')!
    await waitFor(() => expect(output.textContent).toContain(`= ${czk(Math.round(10000 * Number(jpy.rate)) / 100)}`))
    expect(output.textContent).toContain('Předběžný kurz')

  })

  it('přepočet: neplatná částka, chybějící den a vypnutý konektor', async () => {
    const fake = fakeApi()
    renderApp(fake)
    const form = await screen.findByRole('region', { name: 'Přepočet měn' })
    await within(form).findByRole('button', { name: /EUR – euro/ })
    const amount = within(form).getByRole('textbox', { name: 'Částka' })
    // Neplatná částka se neodešle, chybějící den ukáže srozumitelné hlášení.
    await userEvent.clear(amount)
    await userEvent.type(amount, '12,345')
    await userEvent.click(within(form).getByRole('button', { name: 'Přepočítat' }))
    expect(await within(form).findByText('Zadejte částku s nejvýš dvěma desetinnými místy.')).toBeTruthy()
    await userEvent.clear(amount)
    await userEvent.type(amount, '5')
    setDate(form, 'Datum', '2026-09-01')
    await userEvent.click(within(form).getByRole('button', { name: 'Přepočítat' }))
    expect(await within(form).findByText('Kurzy k 1. 9. 2026 chybí.')).toBeTruthy()
    // Vypnutý konektor během práce vrací 503 module-disabled.
    fake.failNext.set('GET /v1/currency-conversion', moduleDisabled('fx'))
    setDate(form, 'Datum', '2026-12-22')
    await userEvent.click(within(form).getByRole('button', { name: 'Přepočítat' }))
    expect(await within(form).findByText('Tato část aplikace je dočasně vypnutá.')).toBeTruthy()
  })

  it('vývoj kurzu: tabulka ve dnech vyhlášení, přístupný graf a období nejvýš rok', async () => {
    const fake = fakeApi()
    const { container } = renderApp(fake)
    const series = await screen.findByRole('region', { name: 'Vývoj kurzu' })
    await within(series).findByRole('button', { name: /EUR – euro/ })
    setDate(series, 'Od', '2026-12-01')
    setDate(series, 'Do', '2026-12-23')
    const table = await within(series).findByRole('grid', { name: 'Kurzy EUR za období' })
    // Prosinec do 23. má 17 pracovních dnů.
    await waitFor(() => expect(within(table).getAllByRole('row')).toHaveLength(18))
    const chart = within(series).getByRole('img', { name: /Vývoj kurzu 1 EUR v CZK/ })
    expect(chart.querySelector('desc')!.textContent).toMatch(/^Od 1. 12. 2026 do 23. 12. 2026 se kurz změnil z /)
    expect(chart.getAttribute('style')).toBeNull()
    expect(await axeViolations(container)).toEqual([])
    const before = fake.calls.filter((c) => c.path === '/v1/exchange-rates/EUR').length
    setDate(series, 'Od', '2025-06-01')
    expect(await within(series).findByText('Období může mít nejvýš jeden rok.')).toBeTruthy()
    expect(fake.calls.filter((c) => c.path === '/v1/exchange-rates/EUR').length).toBe(before)
  })

  it('správce vidí historii ručních stažení s výsledkem a chybou', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    const { container } = renderApp(fake)
    const fetch = await screen.findByRole('region', { name: 'Ruční stažení kurzů' })
    const history = await within(fetch).findByRole('grid', { name: 'Historie ručních stažení' })
    expect(within(history).getByText('ČNB neodpověděla včas.')).toBeTruthy()
    expect(within(history).getByText(/55 lístků, 1\s650 nových kurzů/)).toBeTruthy()
    expect(within(region('Stav kurzů')).getByText('Poslední ruční stažení')).toBeTruthy()
    expect(await axeViolations(container)).toEqual([])

  })

  it('chybějící den z tabulky předvyplní doplnění a stažení se sleduje až do dokončení', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    renderApp(fake)
    await screen.findByRole('region', { name: 'Ruční stažení kurzů' })
    const rates = region('Kurzy k datu')
    setDate(rates, 'Datum', '2026-09-01')
    await userEvent.click(await within(rates).findByRole('button', { name: 'Doplnit kurzy k tomuto dni' }))
    const refreshed = await screen.findByRole('region', { name: 'Ruční stažení kurzů' })
    await waitFor(() => expect((within(refreshed).getByLabelText('Od') as HTMLInputElement).value).toBe('2026-09-01'))
    expect(document.activeElement).toBe(within(refreshed).getByLabelText('Od'))
    setDate(refreshed, 'Do', '2026-09-30')
    await userEvent.click(within(refreshed).getByRole('button', { name: 'Doplnit kurzy' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Doplnit kurzy za období' })
    expect(within(dialog).getByText(/Kurzy za období 1. 9. 2026 až 30. 9. 2026 se stáhnou z ČNB na pozadí/)).toBeTruthy()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Doplnit kurzy' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    const post = fake.calls.find((c) => c.method === 'POST' && c.path === '/v1/settings/exchange-rates/fetches')!
    expect(post.body).toEqual({ from: '2026-09-01', to: '2026-09-30' })
    expect((post.opts as { idempotencyKey: string }).idempotencyKey).toMatch(/^[0-9a-f-]{36}$/)
    expect(await within(refreshed).findByText('Stažení čeká ve frontě.')).toBeTruthy()
    fake.fx.advance()
    fake.fx.advance()
    expect(await within(refreshed).findByText('Stažení je dokončené.', {}, { timeout: 3000 })).toBeTruthy()
    // Září 2026 má 21 pracovních dnů (28. 9. je svátek). Lístky od 15. 9. už v historii jsou, nově se uloží jen 10 lístků
    // a potvrdí 1. až 14. září.
    expect(within(within(refreshed).getByRole('status')).getByText(/21 lístků, 300 nových kurzů, 0 opravených, 14 potvrzených dnů/)).toBeTruthy()
    // Po dokončení se kurzy načtou znovu a díra zmizí.
    const after = region('Kurzy k datu')
    expect(await within(after).findByRole('rowheader', { name: 'EUR' })).toBeTruthy()
  })

  // Ruční stažení dnešního lístku: kvóta, vypnutý modul, chyba pole a selhání úlohy jsou srozumitelné.
  const openToday = async (fake: ReturnType<typeof fakeApi>) => {
    renderApp(fake)
    const fetch = await screen.findByRole('region', { name: 'Ruční stažení kurzů' })
    await userEvent.click(within(fetch).getByRole('button', { name: 'Stáhnout dnešní lístek' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Stáhnout dnešní lístek' })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Stáhnout dnešní lístek' }))
    return { fetch, dialog }
  }

  it('stažení dnešního lístku po odpovědi 429 ukáže odpočet a akci zakáže', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    fake.failNext.set('POST /v1/settings/exchange-rates/fetches', rateLimited(3))
    const { dialog } = await openToday(fake)
    expect(await within(dialog).findByText(/Příliš mnoho požadavků/)).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: 'Stáhnout dnešní lístek' }).hasAttribute('disabled')).toBe(true)
  })

  it('stažení s vypnutým konektorem ukáže, že část aplikace je vypnutá', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    fake.failNext.set('POST /v1/settings/exchange-rates/fetches', moduleDisabled('fx'))
    const { dialog } = await openToday(fake)
    expect(await within(dialog).findByText('Tato část aplikace je dočasně vypnutá.')).toBeTruthy()
  })

  it('odmítnutí 422 ukáže text API u pole a dialog zavře', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    fake.failNext.set('POST /v1/settings/exchange-rates/fetches', apiProblem(422, 'validation', undefined, [{ field: 'to', key: 'api.fx.konec_v_budoucnu' }]))
    renderApp(fake)
    const fetch = await screen.findByRole('region', { name: 'Ruční stažení kurzů' })
    await userEvent.click(within(fetch).getByRole('button', { name: 'Doplnit kurzy' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Doplnit kurzy za období' })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Doplnit kurzy' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(await within(fetch).findByText('konec období nesmí být v budoucnosti')).toBeTruthy()
  })

  it('selhání úlohy stažení ukáže příčinu a radu', async () => {
    const fake = fakeApi({ permissions: ADMIN })
    fake.fx.failNextFetch('unavailable')
    const { fetch } = await openToday(fake)
    expect(await within(fetch).findByText('Stažení čeká ve frontě.')).toBeTruthy()
    expect(fake.calls.filter((c) => c.method === 'POST').at(-1)!.body).toEqual({ from: '2026-12-24', to: '2026-12-24' })
    fake.fx.advance()
    fake.fx.advance()
    expect(await within(fetch).findByText('Stažení selhalo.', {}, { timeout: 3000 })).toBeTruthy()
    expect(within(within(fetch).getByRole('status')).getByText(/ČNB nebyla dostupná\. Zkuste stažení zopakovat později/)).toBeTruthy()
  })

  it('vypnutý konektor ukáže správci stav s odkazem na moduly a nevolá operace kurzů', async () => {
    const fake = fakeApi({ permissions: ADMIN, disabledModules: ['fx'] })
    const { container } = renderApp(fake)
    expect(await screen.findByText('Stahování kurzů je vypnuté.')).toBeTruthy()
    expect(screen.getByText('Vypnuté')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Přejít na Moduly a funkce' }).getAttribute('href')).toBe('/settings/features')
    expect(screen.queryByRole('region', { name: 'Kurzy k datu' })).toBeNull()
    expect(fake.calls.filter((c) => c.path.includes('exchange-rate') || c.path === '/v1/currency-conversion')).toEqual([])
    expect(await axeViolations(container)).toEqual([])
    // Moduly a funkce pojmenují konektor česky a nabídnou jeho zapnutí.
    await userEvent.click(screen.getByRole('link', { name: 'Přejít na Moduly a funkce' }))
    expect(await screen.findByRole('button', { name: 'Zapnout: Kurzy měn' })).toBeTruthy()
  })
})

// Potvrzení dneška bez vyhlášení podle kalendáře CZ a poslední automatický běh (ADR-179).
describe('kurzy měn ve svátek a běhy denní úlohy (ADR-179)', () => {
  // Text položky Poslední automatický běh v přehledu stavu, až se načte.
  const lastRun = (status: HTMLElement) =>
    waitFor(() => {
      const text = within(status).getByText('Poslední automatický běh').nextElementSibling!.textContent!
      expect(text).not.toBe('Načítám')
      return text
    })
  const failed = { id: '9b000000-0000-4000-8000-0000000000ff', started_at: '2026-12-24T08:30:00Z', finished_at: '2026-12-24T08:30:15Z', result: 'failed' as const, rate_date: null, currencies: null, lists_stored: 0, days_confirmed: 0, error_code: 'timeout' as const }

  it('Štědrý den po 15:30 je potvrzený, předběžný kurz zmizí a stav ukáže poslední automatický běh', async () => {
    vi.setSystemTime(new Date('2026-12-24T15:00:00Z'))
    const { container } = renderApp(fakeApi())
    const status = await screen.findByRole('region', { name: 'Stav kurzů' })
    expect(await within(status).findByText('Potvrzený')).toBeTruthy()
    const run = await lastRun(status)
    expect(run).toMatch(/^Dokončeno, 24\. 12\. 2026 16:00/)
    expect(run).toContain('Lístek ze dne 23. 12. 2026, 30 měn')
    const rates = region('Kurzy k datu')
    await within(rates).findByRole('rowheader', { name: 'EUR' })
    expect(within(rates).getByText(/Pro tento den platí lístek ze dne 23. 12. 2026/)).toBeTruthy()
    expect(within(rates).queryByText('Předběžný kurz')).toBeNull()
    expect(await axeViolations(container)).toEqual([])
  })

  it('pracovní den bez dnešního lístku zůstane po 15:30 předběžný', async () => {
    vi.setSystemTime(new Date('2026-12-22T15:00:00Z'))
    renderApp(fakeApi())
    const status = await screen.findByRole('region', { name: 'Stav kurzů' })
    expect(await within(status).findByText('Předběžný, platí poslední vyhlášený lístek a nový ještě může přijít')).toBeTruthy()
    expect(await lastRun(status)).toMatch(/^Bez změny, nebylo co stahovat, 22\. 12\. 2026 15:50/)
    const rates = region('Kurzy k datu')
    expect(await within(rates).findByText('Předběžný kurz')).toBeTruthy()
  })

  it('chybu posledního běhu vidí správce s kódem a radou, ostatní jen výsledek', async () => {
    const admin = fakeApi({ permissions: ADMIN })
    admin.fx.runs.unshift({ ...failed })
    const view = renderApp(admin)
    const status = await screen.findByRole('region', { name: 'Stav kurzů' })
    expect(await lastRun(status)).toBe('Selhalo, 24. 12. 2026 9:30ČNB neodpověděla včas. Stahování se zopakuje samo za 30 minut. Pokud chyba trvá, předejte ji provozu.')
    view.unmount()

    const sales = fakeApi()
    sales.fx.runs.unshift({ ...failed })
    renderApp(sales)
    const plain = await screen.findByRole('region', { name: 'Stav kurzů' })
    expect(await lastRun(plain)).toBe('Selhalo, 24. 12. 2026 9:30Stahování se zopakuje samo za 30 minut.')
    const call = sales.calls.find((c) => c.path === '/v1/exchange-rate-runs')
    expect(call).toBeTruthy()
  })
})

