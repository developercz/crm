import { describe, expect, it } from 'vitest'
import { addDays, createFormats, isSupportedTimeZone, parseAmount, parseDecimal, todayIn, zonedInput, zonedInstant } from '../src/i18n/format'
import { createI18n } from '../src/i18n/I18n'

// Formáty prvních zemí (Česko, Německo, Polsko, Španělsko, Itálie, Spojené království, USA). Mezery v očekávaných
// hodnotách jsou pevné mezery z Intl, proto se před porovnáním sjednocují.
const plain = (s: string | null) => s?.replace(/[\u00a0\u202f]/g, ' ') ?? null
const f = (locale: string, timeZone = 'Europe/Prague') => createFormats(locale, timeZone)

describe('čísla, částky a procenta podle jazyka', () => {
  const cases: [string, string, string, string, string][] = [
    // jazyk, číslo, procento, CZK, EUR
    ['cs-CZ', '1 234 567,891', '12,5 %', '1 234 567,50 Kč', '1 234 567,50 €'],
    ['de-DE', '1.234.567,891', '12,5 %', '1.234.567,50 CZK', '1.234.567,50 €'],
    ['pl-PL', '1 234 567,891', '12,5%', '1 234 567,50 CZK', '1 234 567,50 €'],
    ['es-ES', '1.234.567,891', '12,5 %', '1.234.567,50 CZK', '1.234.567,50 €'],
    ['it-IT', '1.234.567,891', '12,5%', '1.234.567,50 CZK', '1.234.567,50 €'],
    ['en-GB', '1,234,567.891', '12.5%', 'CZK 1,234,567.50', '€1,234,567.50'],
    ['en-US', '1,234,567.891', '12.5%', 'CZK 1,234,567.50', '€1,234,567.50'],
  ]
  it.each(cases)('%s', (locale, number, percent, czk, eur) => {
    const x = f(locale)
    expect(plain(x.number(1234567.891))).toBe(number)
    expect(plain(x.percent(0.125, 2))).toBe(percent)
    expect(plain(x.money('1234567.50', 'CZK'))).toBe(czk)
    expect(plain(x.money('1234567.50', 'EUR'))).toBe(eur)
  })

  it('PLN, GBP a USD podle zvyklostí jazyka', () => {
    expect(plain(f('pl-PL').money('1234.5', 'PLN'))).toBe('1234,50 zł')
    expect(plain(f('cs-CZ').money('1234.5', 'PLN'))).toBe('1 234,50 PLN')
    expect(plain(f('en-GB').money('1234.5', 'GBP'))).toBe('£1,234.50')
    expect(plain(f('de-DE').money('1234.5', 'GBP'))).toBe('1.234,50 £')
    expect(plain(f('en-US').money('1234.5', 'USD'))).toBe('$1,234.50')
    expect(plain(f('en-GB').money('1234.5', 'USD'))).toBe('US$1,234.50')
    expect(plain(f('it-IT').money('1234.5', 'USD'))).toBe('1234,50 USD')
    expect(plain(f('it-IT').money('12345.5', 'USD'))).toBe('12.345,50 USD')
    expect(plain(f('es-ES').money('-12.30', 'EUR'))).toBe('-12,30 €')
  })

  it('název měny podle jazyka a kurz se znaménkem změny (obrazovka kurzů)', () => {
    expect(f('cs-CZ').currencyName('PLN')).toBe('polský zlotý')
    expect(f('en-GB').currencyName('GBP')).toBe('British Pound')
    expect(f('cs-CZ').currencyName('XYZ')).toBe('XYZ')
    expect(plain(f('cs-CZ').number('24.31', { minFraction: 3, maxFraction: 4 }))).toBe('24,310')
    expect(plain(f('en-US').number(0.125, { minFraction: 3, maxFraction: 4, sign: true }))).toBe('+0.125')
    expect(plain(f('cs-CZ').number(-0.05, { minFraction: 3, maxFraction: 4, sign: true }))).toBe('-0,050')
    expect(plain(f('cs-CZ').number(0, { minFraction: 3, maxFraction: 4, sign: true }))).toBe('0,000')
  })

  it('částka se formátuje přesně jako řetězec, bez ztráty přesnosti přes Number', () => {
    expect(plain(f('cs-CZ').money('12345678901234567.89', 'CZK'))).toBe('12 345 678 901 234 567,89 Kč')
    expect(plain(f('en-US').number('9007199254740993.25', { minFraction: 2, maxFraction: 2 }))).toBe('9,007,199,254,740,993.25')
  })

  it('celá procenta se zaokrouhlí, španělština neodděluje tisíce u čtyřmístných čísel', () => {
    expect(plain(f('cs-CZ').percent(0.25))).toBe('25 %')
    expect(plain(f('en-US').percent(0.25))).toBe('25%')
    expect(plain(f('es-ES').number(1234))).toBe('1234')
    expect(plain(f('es-ES').number(12345))).toBe('12.345')
  })

  it('procenta v textech ICU drží dvě desetinná místa', () => {
    const t = createI18n('cs-CZ', 'Europe/Prague', { p: '{value, number, ::percent .##}' }).t
    expect(plain(t('p', { value: 0.125 }))).toBe('12,5 %')
    expect(plain(createI18n('en-US', 'Europe/Prague', { p: '{value, number, ::percent .##}' }).t('p', { value: 0.1234 }))).toBe('12.34%')
  })
})

describe('data a časy podle jazyka a pásma', () => {
  const instant = '2026-03-29T01:30:00Z'
  const cases: [string, string, string, string][] = [
    // jazyk, kalendářní den, datum s časem v Praze, čas
    ['cs-CZ', '29. 3. 2026', '29. 3. 2026 3:30', '3:30'],
    ['de-DE', '29.03.2026', '29.03.2026, 03:30', '03:30'],
    ['pl-PL', '29 mar 2026', '29 mar 2026, 03:30', '03:30'],
    ['es-ES', '29 mar 2026', '29 mar 2026, 3:30', '3:30'],
    ['it-IT', '29 mar 2026', '29 mar 2026, 03:30', '03:30'],
    ['en-GB', '29 Mar 2026', '29 Mar 2026, 03:30', '03:30'],
    ['en-US', 'Mar 29, 2026', 'Mar 29, 2026, 3:30 AM', '3:30 AM'],
  ]
  it.each(cases)('%s', (locale, day, dateTime, time) => {
    const x = f(locale)
    expect(plain(x.date('2026-03-29'))).toBe(day)
    expect(plain(x.dateTime(instant))).toBe(dateTime)
    expect(plain(x.time(instant))).toBe(time)
  })

  it('kalendářní den bez času se v žádném pásmu neposune', () => {
    for (const tz of ['Europe/Prague', 'Europe/London', 'America/New_York', 'America/Los_Angeles', 'Pacific/Kiritimati']) {
      expect(plain(f('cs-CZ', tz).date('2026-12-24'))).toBe('24. 12. 2026')
    }
  })

  it('okamžik se ukáže v pásmu zobrazení', () => {
    // 1:30 UTC v den přechodu na letní čas v Evropě (29. 3. 2026) a týden po přechodu v USA (8. 3. 2026).
    expect(plain(f('en-GB', 'Europe/Prague').dateTime(instant))).toBe('29 Mar 2026, 03:30')
    expect(plain(f('en-GB', 'Europe/London').dateTime(instant))).toBe('29 Mar 2026, 02:30')
    expect(plain(f('en-US', 'America/New_York').dateTime(instant))).toBe('Mar 28, 2026, 9:30 PM')
    expect(plain(f('en-US', 'America/Los_Angeles').dateTime(instant))).toBe('Mar 28, 2026, 6:30 PM')
    expect(plain(f('cs-CZ', 'America/New_York').date(instant))).toBe('28. 3. 2026')
  })

  it('názvy dnů a měsíců a seznamy', () => {
    expect(f('cs-CZ').weekday(1)).toBe('pondělí')
    expect(f('de-DE').weekday(7)).toBe('Sonntag')
    expect(f('it-IT').month(10)).toBe('ottobre')
    expect(plain(f('cs-CZ').list(['a', 'b', 'c']))).toBe('a, b a c')
    expect(f('de-DE').list(['a', 'b', 'c'], 'disjunction')).toBe('a, b oder c')
    expect(f('pl-PL').list(['a', 'b', 'c'])).toBe('a, b i c')
    expect(f('es-ES').list(['a', 'b', 'c'])).toBe('a, b y c')
    expect(f('en-US').list(['a', 'b', 'c'])).toBe('a, b, and c')
    expect(f('en-GB').list(['a', 'b', 'c'])).toBe('a, b and c')
    expect(f('en-GB').list(['a', 'b', 'c'], 'unit')).toBe('a, b, c')
    expect(f('cs-CZ').list([])).toBe('')
  })

  it('velikost souboru a délka nahrávky', () => {
    expect(plain(f('cs-CZ').fileSize(1536))).toBe('1,5 kB')
    expect(plain(f('en-US').fileSize(1536))).toBe('1.5 kB')
    expect(plain(f('de-DE').fileSize(5 * 1_048_576))).toBe('5 MB')
    expect(f('cs-CZ').duration(65.9)).toBe('1:05')
    expect(f('en-US').duration(3725)).toBe('1:02:05')
    expect(f('cs-CZ').duration(-3)).toBe('0:00')
  })
})

describe('přechod letního času a pásma uživatele', () => {
  it('místní čas pole formuláře na okamžik v pásmech prvních zemí', () => {
    expect(zonedInstant('2026-07-01T09:00', 'Europe/Prague')).toBe('2026-07-01T07:00:00.000Z')
    expect(zonedInstant('2026-01-15T09:00', 'Europe/Prague')).toBe('2026-01-15T08:00:00.000Z')
    expect(zonedInstant('2026-07-01T09:00', 'Europe/London')).toBe('2026-07-01T08:00:00.000Z')
    expect(zonedInstant('2026-01-15T09:00', 'Europe/London')).toBe('2026-01-15T09:00:00.000Z')
    expect(zonedInstant('2026-07-01T09:00', 'America/New_York')).toBe('2026-07-01T13:00:00.000Z')
    expect(zonedInstant('2026-01-15T09:00', 'America/Los_Angeles')).toBe('2026-01-15T17:00:00.000Z')
    expect(zonedInstant('2026-01-15T23:59:59', 'Europe/Prague')).toBe('2026-01-15T22:59:59.000Z')
  })

  it('neexistující čas při přechodu na letní čas se posune dopředu', () => {
    expect(zonedInstant('2026-03-29T02:30', 'Europe/Prague')).toBe('2026-03-29T01:30:00.000Z')
    expect(zonedInstant('2026-03-29T01:30', 'Europe/London')).toBe('2026-03-29T01:30:00.000Z')
    expect(zonedInstant('2026-03-08T02:30', 'America/New_York')).toBe('2026-03-08T07:30:00.000Z')
    expect(zonedInstant('2026-03-08T02:30', 'America/Los_Angeles')).toBe('2026-03-08T10:30:00.000Z')
  })

  it('dvojznačný čas při návratu na zimní čas je první výskyt', () => {
    expect(zonedInstant('2026-10-25T02:30', 'Europe/Prague')).toBe('2026-10-25T00:30:00.000Z')
    expect(zonedInstant('2026-10-25T01:30', 'Europe/London')).toBe('2026-10-25T00:30:00.000Z')
    expect(zonedInstant('2026-11-01T01:30', 'America/New_York')).toBe('2026-11-01T05:30:00.000Z')
    expect(zonedInstant('2026-11-01T01:30', 'America/Los_Angeles')).toBe('2026-11-01T08:30:00.000Z')
  })

  it('okamžik do pole formuláře a zpět beze změny', () => {
    for (const tz of ['Europe/Prague', 'Europe/London', 'America/New_York', 'America/Los_Angeles']) {
      for (const t of ['2026-03-29T00:59:00.000Z', '2026-03-29T01:00:00.000Z', '2026-10-25T00:30:00.000Z', '2026-12-31T23:30:00.000Z']) {
        expect(zonedInstant(zonedInput(t, tz), tz)).toBe(t)
      }
    }
    // Druhý výskyt dvojznačné hodiny pole datetime-local bez posunu pásma nerozliší, vrátí se první výskyt.
    expect(zonedInstant(zonedInput('2026-10-25T01:30:00Z', 'Europe/Prague'), 'Europe/Prague')).toBe('2026-10-25T00:30:00.000Z')
    expect(zonedInput('2026-03-29T01:30:00Z', 'Europe/Prague')).toBe('2026-03-29T03:30')
    expect(zonedInput('2026-03-29T01:30:00Z', 'America/Los_Angeles')).toBe('2026-03-28T18:30')
    expect(() => zonedInstant('29. 3. 2026', 'Europe/Prague')).toThrow(RangeError)
  })

  it('pásmo, které prohlížeč nezná, se pozná dřív, než by formátování selhalo', () => {
    expect(isSupportedTimeZone('America/New_York')).toBe(true)
    expect(isSupportedTimeZone('Mars/Olympus')).toBe(false)
  })

  it('dnešek v pásmu a posun kalendářního dne', () => {
    const now = new Date('2026-12-31T23:30:00Z')
    expect(todayIn('Europe/Prague', now)).toBe('2027-01-01')
    expect(todayIn('Europe/London', now)).toBe('2026-12-31')
    expect(todayIn('America/Los_Angeles', now)).toBe('2026-12-31')
    expect(addDays('2026-03-28', 1)).toBe('2026-03-29')
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01')
    expect(addDays('2028-03-01', -1)).toBe('2028-02-29')
  })
})

describe('vstup čísel a částek podle jazyka', () => {
  // jazyk, platné zápisy s očekávanou hodnotou, neplatné zápisy
  const cases: [string, [string, string][], string[]][] = [
    ['cs-CZ', [['1234,5', '1234.5'], ['1 234,56', '1234.56'], ['1\u00a0234 567', '1234567'], ['0,5', '0.5'], ['007', '7']], ['1.234,5', '1,234.5', '12.5', '1,234', '12 34', ',5', '1,2,3']],
    ['de-DE', [['1234,5', '1234.5'], ['1.234,56', '1234.56'], ['1 234,5', '1234.5'], ['1.234.567', '1234567']], ['1,234.5', '12.5', '1.23', '1,234']],
    ['pl-PL', [['1234,5', '1234.5'], ['1 234,56', '1234.56'], ['1\u00a0234', '1234']], ['1.234,5', '12.5', '1,234']],
    ['es-ES', [['1234,5', '1234.5'], ['1.234,56', '1234.56'], ['12.345', '12345']], ['1,234.5', '12.5']],
    ['it-IT', [['1234,5', '1234.5'], ['1.234,56', '1234.56']], ['1,234.5', '12.5']],
    ['en-GB', [['1234.5', '1234.5'], ['1,234.56', '1234.56'], ['1 234.5', '1234.5']], ['1.234,5', '12,5', '1,23']],
    ['en-US', [['1234.5', '1234.5'], ['1,234,567.89', '1234567.89']], ['1.234,5', '12,5', '1234.567']],
  ]
  it.each(cases)('%s', (locale, valid, invalid) => {
    for (const [input, value] of valid) expect(parseDecimal(input, locale), input).toBe(value)
    for (const input of invalid) expect(parseDecimal(input, locale), input).toBeNull()
  })

  it('záporná čísla jen s povolením, desetinná místa podle volby', () => {
    expect(parseDecimal('-12,5', 'cs-CZ')).toBeNull()
    expect(parseDecimal('-12,5', 'cs-CZ', { negative: true })).toBe('-12.5')
    expect(parseDecimal('\u221212.5', 'en-US', { negative: true })).toBe('-12.5')
    expect(parseDecimal('-0', 'en-US', { negative: true })).toBe('0')
    expect(parseDecimal('1 000', 'cs-CZ', { maxFraction: 0 })).toBe('1000')
    expect(parseDecimal('1000,5', 'cs-CZ', { maxFraction: 0 })).toBeNull()
    expect(parseDecimal('', 'cs-CZ')).toBeNull()
    expect(parseDecimal('abc', 'en-US')).toBeNull()
  })

  it('částka ve tvaru Money.amount a zpět do pole formuláře', () => {
    expect(parseAmount('12 500,5', 'cs-CZ')).toBe('12500.50')
    expect(parseAmount('12.500,5', 'de-DE')).toBe('12500.50')
    expect(parseAmount('12,500.5', 'en-US')).toBe('12500.50')
    expect(parseAmount('12500', 'it-IT')).toBe('12500.00')
    expect(parseAmount('1,234', 'cs-CZ')).toBeNull()
    expect(parseAmount('12,345', 'en-GB')).toBe('12345.00')
    expect(parseAmount('-5', 'cs-CZ')).toBeNull()
    for (const locale of ['cs-CZ', 'de-DE', 'pl-PL', 'es-ES', 'it-IT', 'en-GB', 'en-US']) {
      const x = f(locale)
      expect(x.parseAmount(x.decimalInput('1234567.05'))).toBe('1234567.05')
      expect(x.parseDecimal(x.decimalInput(12.5))).toBe('12.5')
    }
    expect(f('cs-CZ').decimalInput('1234.50')).toBe('1234,50')
    expect(f('en-US').decimalInput('1234.50')).toBe('1234.50')
  })
})
