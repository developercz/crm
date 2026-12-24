import { describe, expect, it } from 'vitest'
import { addWorkingTime, deadlineAt, easterSunday, holidaysIn, isWorkingDay, workingDaysBetween, zonedToUtc, type CalendarSpec, type HolidayRule } from '../src/platform/business-time.js'

// Výpočet svátků a lhůt podle kalendáře bez databáze (ADR-178).
const fixed = (name: string, month: number, day: number, extra: Partial<HolidayRule> = {}): HolidayRule => ({ name, kind: 'fixed', month, day, ...extra })
const CZ: CalendarSpec = {
  id: 'cz',
  version: 1,
  weekdays: [1, 2, 3, 4, 5],
  work_start: '08:00',
  work_end: '17:00',
  holidays: [
    fixed('Nový rok', 1, 1),
    { name: 'Velký pátek', kind: 'easter', offset: -2 },
    { name: 'Velikonoční pondělí', kind: 'easter', offset: 1 },
    fixed('Svátek práce', 5, 1),
    fixed('Den vítězství', 5, 8),
    fixed('Štědrý den', 12, 24),
    fixed('1. svátek vánoční', 12, 25),
    fixed('2. svátek vánoční', 12, 26),
  ],
}
const GB: CalendarSpec = {
  ...CZ,
  id: 'gb',
  holidays: [
    fixed('New Year', 1, 1, { observed: 'next_working_day' }),
    { name: 'Early May', kind: 'nth_weekday', month: 5, weekday: 1, n: 1 },
    { name: 'Spring', kind: 'nth_weekday', month: 5, weekday: 1, n: -1 },
    fixed('Christmas', 12, 25, { observed: 'next_working_day' }),
    fixed('Boxing Day', 12, 26, { observed: 'next_working_day' }),
  ],
}
const US: CalendarSpec = { ...CZ, id: 'us', holidays: [fixed('New Year', 1, 1, { observed: 'nearest_weekday' }), fixed('Independence Day', 7, 4, { observed: 'nearest_weekday' }), { name: 'Thanksgiving', kind: 'nth_weekday', month: 11, weekday: 4, n: 4 }] }
const iso = (d: Date) => d.toISOString()

describe('svátky', () => {
  it('Velikonoce podle gregoriánského kalendáře', () => {
    expect(easterSunday(2024)).toBe('2024-03-31')
    expect(easterSunday(2025)).toBe('2025-04-20')
    expect(easterSunday(2026)).toBe('2026-04-05')
    expect(easterSunday(2027)).toBe('2027-03-28')
    expect(easterSunday(2038)).toBe('2038-04-25')
  })

  it('pohyblivé svátky, n-tý a poslední den v týdnu', () => {
    expect([...holidaysIn(CZ, 2026).keys()]).toContain('2026-04-03')
    expect([...holidaysIn(CZ, 2026).keys()]).toContain('2026-04-06')
    expect([...holidaysIn(GB, 2026).keys()]).toEqual(expect.arrayContaining(['2026-05-04', '2026-05-25']))
    expect([...holidaysIn(US, 2026).keys()]).toContain('2026-11-26')
  })

  it('náhradní dny ve Spojeném království nepadnou na jiný svátek', () => {
    // 25. 12. 2027 je sobota a 26. 12. neděle: náhradní dny jsou pondělí 27. a úterý 28.
    const days = holidaysIn(GB, 2027)
    expect(days.get('2027-12-27')).toMatchObject({ name: 'Christmas', observed: true })
    expect(days.get('2027-12-28')).toMatchObject({ name: 'Boxing Day', observed: true })
    // 25. 12. 2022 je neděle, 26. 12. pondělí: Boxing Day 26. a náhradní Christmas v úterý 27.
    expect(holidaysIn(GB, 2022).get('2022-12-27')).toMatchObject({ name: 'Christmas', observed: true })
  })

  it('náhradní den v USA přes přelom roku', () => {
    // 1. 1. 2028 je sobota, federální náhradní den je pátek 31. 12. 2027.
    expect(holidaysIn(US, 2027).get('2027-12-31')).toMatchObject({ name: 'New Year', observed: true })
    expect(holidaysIn(US, 2028).has('2027-12-31')).toBe(false)
    expect(isWorkingDay(US, '2027-12-31')).toBe(false)
  })

  it('pravidlo platí jen v rozsahu let', () => {
    const spec: CalendarSpec = { ...CZ, holidays: [fixed('Štědrý den', 12, 24, { from_year: 2025 })] }
    expect(isWorkingDay(spec, '2024-12-24')).toBe(true)
    expect(isWorkingDay(spec, '2025-12-24')).toBe(false)
  })

  it('pracovní dny mezi daty', () => {
    // Pátek 24. 12. 2027 je svátek, víkend, pondělí 27. pracovní: od čtvrtka 23. do pondělí jen jeden pracovní den.
    expect(workingDaysBetween(CZ, '2027-12-23', '2027-12-27')).toBe(1)
  })
})

describe('lhůty', () => {
  it('elapsed počítá skutečné hodiny jako dřív', () => {
    const start = new Date('2026-12-24T10:00:00Z')
    expect(iso(deadlineAt(start, 24, 'elapsed', { spec: CZ, time_zone: 'Europe/Prague' }))).toBe('2026-12-25T10:00:00.000Z')
    expect(iso(deadlineAt(start, 24, 'working_hours', null))).toBe('2026-12-25T10:00:00.000Z')
  })

  it('pracovní hodiny přes víkend', () => {
    // Pátek 16:00 v Praze plus 4 pracovní hodiny je pondělí 11:00.
    const start = new Date(zonedToUtc('2026-11-13', 16 * 60, 'Europe/Prague'))
    expect(iso(addWorkingTime(start, 4, CZ, 'Europe/Prague', 'working_hours'))).toBe('2026-11-16T10:00:00.000Z')
  })

  it('pracovní dny přes svátek a přelom roku', () => {
    // Středa 23. 12. 2026 12:00 plus 48 hodin pracovních dnů: zbytek středy 12 h, 24. až 27. 12. volno, pondělí 28. 24 h,
    // úterý 29. 12 h.
    const start = new Date(zonedToUtc('2026-12-23', 12 * 60, 'Europe/Prague'))
    expect(iso(addWorkingTime(start, 48, CZ, 'Europe/Prague', 'working_days'))).toBe('2026-12-29T11:00:00.000Z')
    // Čtvrtek 31. 12. 2026 12:00 plus 24 hodin: zbytek čtvrtka 12 h, 1. 1. svátek, víkend, pondělí 4. 1. 12 h.
    const silvestr = new Date(zonedToUtc('2026-12-31', 12 * 60, 'Europe/Prague'))
    expect(iso(addWorkingTime(silvestr, 24, CZ, 'Europe/Prague', 'working_days'))).toBe('2027-01-04T11:00:00.000Z')
  })

  it('začátek mimo pracovní dobu čeká na její začátek', () => {
    const start = new Date(zonedToUtc('2026-11-16', 6 * 60, 'Europe/Prague'))
    expect(iso(addWorkingTime(start, 1, CZ, 'Europe/Prague', 'working_hours'))).toBe(new Date(zonedToUtc('2026-11-16', 9 * 60, 'Europe/Prague')).toISOString())
  })

  it('změna letního času nemění pracovní dobu', () => {
    // Pátek 27. 3. 2026 16:00 SEČ plus 2 pracovní hodiny: pondělí 30. 3. 9:00 SELČ, tedy 7:00 UTC místo 8:00.
    const start = new Date(zonedToUtc('2026-03-27', 16 * 60, 'Europe/Prague'))
    expect(iso(start)).toBe('2026-03-27T15:00:00.000Z')
    expect(iso(addWorkingTime(start, 2, CZ, 'Europe/Prague', 'working_hours'))).toBe('2026-03-30T07:00:00.000Z')
  })

  it('pracovní dny při změně času počítají skutečný čas dne', () => {
    // Sobota a neděle 28. a 29. 3. 2026 jsou volno, pondělí má 24 hodin: pátek 0:00 plus 48 h je úterý 0:00 SELČ.
    const start = new Date(zonedToUtc('2026-03-27', 0, 'Europe/Prague'))
    expect(iso(addWorkingTime(start, 48, CZ, 'Europe/Prague', 'working_days'))).toBe('2026-03-30T22:00:00.000Z')
  })

  it('pásmo řešitele určuje pracovní dobu', () => {
    // Stejný okamžik a stejný kalendář: v Praze 16:00 zbývá hodina pracovní doby, v New Yorku je 10:00 dopoledne.
    const start = new Date('2026-11-16T15:00:00Z')
    expect(iso(deadlineAt(start, 2, 'working_hours', { spec: CZ, time_zone: 'Europe/Prague' }))).toBe('2026-11-17T08:00:00.000Z')
    expect(iso(deadlineAt(start, 2, 'working_hours', { spec: CZ, time_zone: 'Europe/Prague' }, 'America/New_York'))).toBe('2026-11-16T17:00:00.000Z')
  })

  it('lhůta končící přesně koncem pracovní doby', () => {
    const start = new Date(zonedToUtc('2026-11-16', 8 * 60, 'Europe/Prague'))
    expect(iso(addWorkingTime(start, 9, CZ, 'Europe/Prague', 'working_hours'))).toBe(new Date(zonedToUtc('2026-11-16', 17 * 60, 'Europe/Prague')).toISOString())
  })
})
