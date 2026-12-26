import { describe, expect, it } from 'vitest'
import { rateSeries, daysBetween, fetchPollInterval, isDate, orderRates, perUnit } from '../src/features/settings/fxRules'
import { createI18n } from '../src/i18n/I18n'

// Pravidla obrazovky kurzů (ADR-177).
describe('pravidla obrazovky kurzů', () => {
  it('měny obchodu v pořadí politiky, měna subjektu a potom ostatní podle kódu', () => {
    const r = (currency: string) => ({ currency, amount: 1, rate: '1' })
    expect(orderRates([r('AUD'), r('USD'), r('CHF'), r('EUR'), r('GBP'), r('PLN')], ['EUR', 'PLN', 'GBP', 'USD'], ['CHF']).map((x) => x.currency)).toEqual(['EUR', 'PLN', 'GBP', 'USD', 'CHF', 'AUD'])
    expect(orderRates([r('AUD'), r('USD'), r('EUR')], ['USD'], []).map((x) => x.currency)).toEqual(['USD', 'AUD', 'EUR'])
  })

  it('kurz za množství jednotek a kalendářní dny', () => {
    expect(perUnit({ amount: 100, rate: '13.481' })).toBeCloseTo(0.13481)
    expect(daysBetween('2026-03-28', '2026-03-30')).toBe(2)
    expect(isDate('2026-12-24')).toBe(true)
    expect(isDate('26-12-01')).toBe(false)
  })

  it('graf má osu x podle kalendářních dnů a ukáže nejnižší a nejvyšší hodnotu', () => {
    const series = rateSeries([{ date: '2026-12-18', value: 24 }, { date: '2026-12-21', value: 25 }, { date: '2026-12-22', value: 24.5 }])!
    expect(series.positions).toEqual([0, 0.75, 1])
    expect(series.min.date).toBe('2026-12-18')
    expect(series.max.date).toBe('2026-12-21')
    expect(rateSeries([{ date: '2026-12-18', value: 24 }])).toBeNull()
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
