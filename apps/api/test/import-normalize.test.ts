import { describe, expect, it } from 'vitest'
import { normalizeEmail, normalizeIco, snippet, toAmount, toE164 } from '../src/modules/import/normalize.js'
import { importConfig } from '../src/platform/config.js'

// Převod hodnot zdroje do tvaru CRM (zadání C6, N-i).
describe('převod hodnot importu', () => {
  it('telefon na E.164 s předvolbou běhu', () => {
    expect(toE164('777 123 456', '+420')).toBe('+420777123456')
    expect(toE164('+421 (2) 123-456', '+420')).toBe('+4212123456')
    expect(toE164('00420777123456', '+420')).toBe('+420777123456')
    expect(toE164('0777123456', '+420')).toBe('+420777123456')
    expect(toE164('777 123 456 kl. 12', '+420')).toBeNull()
    expect(toE164('12', '+420')).toBeNull()
    expect(toE164(null, '+420')).toBeNull()
  })

  it('e-mail, IČO a částka', () => {
    expect(normalizeEmail(' Eva@Example.CZ ')).toBe('eva@example.cz')
    expect(normalizeEmail('bez zavináče')).toBeNull()
    expect(normalizeIco('123 456 78')).toBe('12345678')
    expect(normalizeIco('1234567')).toBeNull()
    expect(toAmount('1500.555')).toBe('1500.56')
    expect(toAmount('1500.554')).toBe('1500.55')
    expect(toAmount('99.995')).toBe('100.00')
    expect(toAmount('')).toBe('0.00')
    expect(toAmount(null)).toBe('0.00')
    expect(toAmount('-5')).toBeNull()
    expect(toAmount('1e5')).toBeNull()
  })

  it('úryvek bez HTML a nejvýš daný počet znaků (ADR-27)', () => {
    expect(snippet('<p>Dobrý&nbsp;den <b>Evo</b></p><style>p{}</style>', 1000)).toBe('Dobrý den Evo')
    const long = snippet('a'.repeat(5000), 1000)!
    expect(long.length).toBe(1000)
    expect(long.endsWith('…')).toBe(true)
    expect(snippet('   ', 10)).toBeNull()
  })
})

// Konfigurace zdrojů importu z prostředí, token ze správce klíčů (ADR-30, ADR-143).
describe('konfigurace importu', () => {
  it('bez proměnných není zapnutý žádný zdroj, zapnutý zdroj bez tokenu nebo neznámý zdroj zastaví start', () => {
    expect(importConfig({})).toEqual({ enabled: [], sources: {}, rateReserve: 10, timeBudgetSeconds: 60, requestTimeoutMs: 20000 })
    expect(() => importConfig({ IMPORT_SOURCES: 'hubspot' })).toThrow(/IMPORT_HUBSPOT_TOKEN/)
    expect(() => importConfig({ IMPORT_SOURCES: 'pipedrive' })).toThrow(/neznámý zdroj/)
    expect(() => importConfig({ IMPORT_TIME_BUDGET_SECONDS: '0' })).toThrow(/IMPORT_TIME_BUDGET_SECONDS/)
    expect(importConfig({ IMPORT_SOURCES: 'hubspot', IMPORT_HUBSPOT_TOKEN: 't', IMPORT_HUBSPOT_BASE_URL: 'https://api-eu1.hubapi.com/', IMPORT_RATE_RESERVE: '20' })).toMatchObject({
      enabled: ['hubspot'],
      sources: { hubspot: { token: 't', baseUrl: 'https://api-eu1.hubapi.com' } },
      rateReserve: 20,
    })
    // Token bez zapnutí zdroj nezapne.
    expect(importConfig({ IMPORT_HUBSPOT_TOKEN: 't' }).enabled).toEqual([])
  })
})
