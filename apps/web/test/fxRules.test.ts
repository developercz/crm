import { describe, expect, it } from 'vitest'
import { addDays, chartGeometry, daysBetween, fetchPollInterval, isDate, orderRates, parseAmount, perUnit } from '../src/features/settings/fxRules'
import { createI18n } from '../src/i18n/I18n'

// Pravidla obrazovky kurzů (ADR-177).
describe('pravidla obrazovky kurzů', () => {
  it('částka podle zvyklostí jazyka ve tvaru API', () => {
    expect(parseAmount('1 000,50', 'cs-CZ')).toBe('1000.50')
    expect(parseAmount('1\u00a0000,5', 'cs-CZ')).toBe('1000.5')
    expect(parseAmount('-12', 'cs-CZ')).toBe('-12')
    expect(parseAmount('12.5', 'cs-CZ')).toBeNull()
    expect(parseAmount('12,345', 'cs-CZ')).toBeNull()
    expect(parseAmount('1,234.56', 'en-US')).toBe('1234.56')
    expect(parseAmount('abc', 'en-US')).toBeNull()
  })

  it('měny prvních zemí, měna subjektu a potom ostatní podle kódu', () => {
    const r = (currency: string) => ({ currency, amount: 1, rate: '1' })
    expect(orderRates([r('AUD'), r('USD'), r('CHF'), r('EUR'), r('GBP'), r('PLN')], ['CHF']).map((x) => x.currency)).toEqual(['EUR', 'PLN', 'GBP', 'USD', 'CHF', 'AUD'])
  })

  it('kurz za množství jednotek a kalendářní dny', () => {
    expect(perUnit({ amount: 100, rate: '13.481' })).toBeCloseTo(0.13481)
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01')
    expect(daysBetween('2026-03-28', '2026-03-30')).toBe(2)
    expect(isDate('2026-12-24')).toBe(true)
    expect(isDate('26-12-01')).toBe(false)
  })

  it('graf má osu x podle kalendářních dnů a rozsah od nejnižší po nejvyšší hodnotu', () => {
    const chart = chartGeometry([{ date: '2026-12-18', value: 24 }, { date: '2026-12-21', value: 25 }, { date: '2026-12-22', value: 24.5 }], 104, 50, { top: 0, right: 2, bottom: 0, left: 2 })!
    expect(chart.points.map((p) => p.x)).toEqual([2, 77, 102])
    expect(chart.min.date).toBe('2026-12-18')
    expect(chart.max.date).toBe('2026-12-21')
    expect(chart.path.startsWith('M2 ')).toBe(true)
    expect(chartGeometry([{ date: '2026-12-18', value: 24 }], 100, 50, { top: 0, right: 0, bottom: 0, left: 0 })).toBeNull()
  })

  it('dotazování na stav stažení jen u čekajícího nebo běžícího', () => {
    expect(fetchPollInterval({ status: 'queued' }, 0)).toBe(1000)
    expect(fetchPollInterval({ status: 'running' }, 45)).toBe(3000)
    expect(fetchPollInterval({ status: 'completed' }, 0)).toBe(false)
  })
})

describe('formát data', () => {
  it('kalendářní den se v pásmu západně od Greenwiche neposune na předchozí den', () => {
    const i18n = createI18n('cs-CZ', 'America/New_York', {})
    expect(i18n.date('2026-12-24')).toBe('24. 12. 2026')
    expect(i18n.date('2026-12-24T03:00:00Z')).toBe('23. 12. 2026')
  })
})
