import { describe, expect, it } from 'vitest'
import { normalizeEmail, normalizeIco, snippet, toAmount, toE164 } from '../src/modules/import/normalize.js'
import { generateKeyPairSync } from 'node:crypto'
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

// Konfigurace zdrojů importu z prostředí, tajemství ze správce klíčů (ADR-30, ADR-143).
describe('konfigurace importu', () => {
  const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const sf = { IMPORT_SALESFORCE_CLIENT_ID: '3MVG9test', IMPORT_SALESFORCE_USERNAME: 'import@firma.example', IMPORT_SALESFORCE_PRIVATE_KEY: key, IMPORT_SALESFORCE_LOGIN_URL: 'https://firma.my.salesforce.com/' }

  it('bez proměnných není zapnutý žádný zdroj, zapnutý zdroj bez tajemství nebo stará proměnná zastaví start', () => {
    expect(importConfig({})).toEqual({ enabled: [], sources: {}, timeBudgetSeconds: 60, requestTimeoutMs: 20000 })
    expect(() => importConfig({ IMPORT_HUBSPOT_ENABLED: 'true' })).toThrow(/IMPORT_HUBSPOT_TOKEN/)
    expect(() => importConfig({ IMPORT_SALESFORCE_ENABLED: 'true' })).toThrow(/IMPORT_SALESFORCE_PRIVATE_KEY/)
    expect(() => importConfig({ IMPORT_HUBSPOT_ENABLED: 'ano' })).toThrow(/true nebo false/)
    expect(() => importConfig({ IMPORT_SOURCES: 'hubspot' })).toThrow(/IMPORT_<ZDROJ>_ENABLED/)
    expect(() => importConfig({ IMPORT_TIME_BUDGET_SECONDS: '0' })).toThrow(/IMPORT_TIME_BUDGET_SECONDS/)
    // Rezervu pro jiné integrace určuje politika outbound_partner_reserve_percent, stará proměnná zastaví start (ADR-163).
    expect(() => importConfig({ IMPORT_RATE_RESERVE: '20' })).toThrow(/outbound_partner_reserve_percent/)
    expect(importConfig({ IMPORT_HUBSPOT_ENABLED: 'true', IMPORT_HUBSPOT_TOKEN: 't', IMPORT_HUBSPOT_BASE_URL: 'https://api-eu1.hubapi.com/' })).toMatchObject({
      enabled: ['hubspot'],
      sources: { hubspot: { token: 't', baseUrl: 'https://api-eu1.hubapi.com' } },
    })
    // Token bez zapnutí zdroj nezapne.
    expect(importConfig({ IMPORT_HUBSPOT_TOKEN: 't' }).enabled).toEqual([])
  })

  it('Salesforce: My Domain přes https, audience produkce nebo sandboxu, platný klíč PEM, dva zdroje najednou', () => {
    const c = importConfig({ ...sf, IMPORT_SALESFORCE_ENABLED: 'true', IMPORT_HUBSPOT_ENABLED: 'true', IMPORT_HUBSPOT_TOKEN: 't' })
    expect(c.enabled).toEqual(['hubspot', 'salesforce'])
    expect(c.sources.salesforce).toEqual({ loginUrl: 'https://firma.my.salesforce.com', audience: 'https://login.salesforce.com', apiVersion: '68.0', clientId: '3MVG9test', username: 'import@firma.example', privateKey: key })
    expect(importConfig({ ...sf, IMPORT_SALESFORCE_AUDIENCE: 'https://test.salesforce.com', IMPORT_SALESFORCE_API_VERSION: '67.0' }).sources.salesforce).toMatchObject({ audience: 'https://test.salesforce.com', apiVersion: '67.0' })
    expect(() => importConfig({ ...sf, IMPORT_SALESFORCE_LOGIN_URL: 'http://firma.my.salesforce.com' })).toThrow(/https bez cesty/)
    expect(() => importConfig({ ...sf, IMPORT_SALESFORCE_LOGIN_URL: '' })).toThrow(/IMPORT_SALESFORCE_LOGIN_URL/)
    expect(() => importConfig({ ...sf, IMPORT_SALESFORCE_AUDIENCE: 'https://evil.example' })).toThrow(/IMPORT_SALESFORCE_AUDIENCE/)
    expect(() => importConfig({ ...sf, IMPORT_SALESFORCE_API_VERSION: 'v68' })).toThrow(/68.0/)
    expect(() => importConfig({ ...sf, IMPORT_SALESFORCE_USERNAME: '' })).toThrow(/potřebuje/)
    // Neplatný klíč zastaví start a hláška ho neobsahuje.
    let message = ''
    try {
      importConfig({ ...sf, IMPORT_SALESFORCE_PRIVATE_KEY: 'tajny-neplatny-klic' })
    } catch (e) {
      message = (e as Error).message
    }
    expect(message).toMatch(/není platný soukromý klíč/)
    expect(message).not.toContain('tajny-neplatny-klic')
  })
})
