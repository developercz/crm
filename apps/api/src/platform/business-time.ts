// Pracovní čas podle kalendáře (ADR-178). Čisté výpočty bez databáze: svátky z pravidel kalendáře, pracovní den
// a lhůta v pracovních dnech nebo pracovních hodinách v časovém pásmu. Které svátky kalendář má, jsou data spravovaná
// adminem v nastavení (core.work_calendars), kód zná jen druhy pravidel: pevné datum, posun od Velikonoc, n-tý den
// v týdnu v měsíci a jednorázové datum, s volitelným náhradním dnem svátku připadajícího na nepracovní den.

// Základ lhůty. elapsed jsou hodiny skutečného času (chování před ADR-178), working_days počítá čas jen v pracovní dny
// kalendáře celých 24 hodin, working_hours jen v pracovní době kalendáře.
export const TIME_BASES = ['elapsed', 'working_days', 'working_hours'] as const
export type TimeBasis = (typeof TIME_BASES)[number]

export type HolidayKind = 'fixed' | 'easter' | 'nth_weekday' | 'date'
// Náhradní den svátku připadajícího na nepracovní den. nearest_weekday posune sobotu na pátek a neděli na pondělí
// (federální svátky USA), next_working_day na nejbližší další pracovní den, který ještě není svátkem (Spojené království).
export type HolidayObserved = 'none' | 'nearest_weekday' | 'next_working_day'

export type HolidayRule = {
  name: string
  name_translations?: Record<string, string>
  kind: HolidayKind
  month?: number | null
  day?: number | null
  offset?: number | null
  weekday?: number | null
  n?: number | null
  date?: string | null
  observed?: HolidayObserved | null
  from_year?: number | null
  to_year?: number | null
}

// Kalendář pro výpočet, včetně svátků zděděných z nadřazeného kalendáře. Ukládá se jako snapshot do podprocesu (ADR-74).
export type CalendarSpec = {
  id: string
  version: number
  weekdays: number[]
  work_start: string
  work_end: string
  holidays: HolidayRule[]
}

export type HolidayDay = { date: string; name: string; name_translations: Record<string, string>; observed: boolean }

const pad = (n: number) => String(n).padStart(2, '0')
export const ymd = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`

function parts(date: string): [number, number, number] {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number]
  return [y, m, d]
}

// Posun data o dny bez časového pásma.
export function addDays(date: string, days: number): string {
  const [y, m, d] = parts(date)
  const t = new Date(Date.UTC(y, m - 1, d + days))
  return ymd(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate())
}

// Den v týdnu podle ISO 8601, pondělí 1 až neděle 7.
export function isoWeekday(date: string): number {
  const [y, m, d] = parts(date)
  const w = new Date(Date.UTC(y, m - 1, d)).getUTCDay()
  return w === 0 ? 7 : w
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

export function validDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false
  const [y, m, d] = parts(date)
  return m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth(y, m)
}

// Velikonoční neděle podle gregoriánského kalendáře (anonymní gregoriánský algoritmus).
export function easterSunday(year: number): string {
  const a = year % 19
  const b = Math.floor(year / 100)
  const c = year % 100
  const d = Math.floor(b / 4)
  const e = b % 4
  const f = Math.floor((b + 8) / 25)
  const g = Math.floor((b - f + 1) / 3)
  const h = (19 * a + b - d - g + 15) % 30
  const i = Math.floor(c / 4)
  const k = c % 4
  const l = (32 + 2 * e + 2 * i - h - k) % 7
  const m = Math.floor((a + 11 * h + 22 * l) / 451)
  const month = Math.floor((h + l - 7 * m + 114) / 31)
  const day = ((h + l - 7 * m + 114) % 31) + 1
  return ymd(year, month, day)
}

// Datum svátku v daném roce, nebo null, když pravidlo v roce neplatí.
function ruleDate(rule: HolidayRule, year: number): string | null {
  if (rule.from_year != null && year < rule.from_year) return null
  if (rule.to_year != null && year > rule.to_year) return null
  switch (rule.kind) {
    case 'fixed':
      if (!rule.month || !rule.day || rule.day > daysInMonth(year, rule.month)) return null
      return ymd(year, rule.month, rule.day)
    case 'easter':
      return addDays(easterSunday(year), rule.offset ?? 0)
    case 'nth_weekday': {
      if (!rule.month || !rule.weekday || !rule.n) return null
      if (rule.n > 0) {
        const first = ymd(year, rule.month, 1)
        const shift = (rule.weekday - isoWeekday(first) + 7) % 7
        const date = addDays(first, shift + (rule.n - 1) * 7)
        return parts(date)[1] === rule.month ? date : null
      }
      const last = ymd(year, rule.month, daysInMonth(year, rule.month))
      const shift = (isoWeekday(last) - rule.weekday + 7) % 7
      const date = addDays(last, -shift + (rule.n + 1) * 7)
      return parts(date)[1] === rule.month ? date : null
    }
    case 'date':
      return rule.date && parts(rule.date)[0] === year ? rule.date : null
  }
}

const yearCache = new WeakMap<CalendarSpec, Map<number, Map<string, HolidayDay>>>()

// Svátky kalendáře v roce včetně náhradních dnů. Náhradní den svátku z konce roku může připadnout do sousedního roku
// (1. ledna v sobotu má ve Spojených státech náhradní den 31. prosince), proto se pravidla počítají i pro sousední roky.
export function holidaysIn(spec: CalendarSpec, year: number): Map<string, HolidayDay> {
  let byYear = yearCache.get(spec)
  if (!byYear) yearCache.set(spec, (byYear = new Map()))
  const cached = byYear.get(year)
  if (cached) return cached
  const working = new Set(spec.weekdays)
  const actual: { date: string; rule: HolidayRule }[] = []
  for (const y of [year - 1, year, year + 1]) {
    for (const rule of spec.holidays) {
      const date = ruleDate(rule, y)
      if (date) actual.push({ date, rule })
    }
  }
  actual.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
  const days = new Map<string, HolidayDay>()
  const day = (date: string, rule: HolidayRule, observed: boolean): HolidayDay => ({ date, name: rule.name, name_translations: rule.name_translations ?? {}, observed })
  for (const { date, rule } of actual) if (!days.has(date)) days.set(date, day(date, rule, false))
  for (const { date, rule } of actual) {
    const observed = rule.observed ?? 'none'
    if (observed === 'none' || working.has(isoWeekday(date))) continue
    let sub: string | null = null
    if (observed === 'nearest_weekday') {
      const w = isoWeekday(date)
      sub = w === 6 ? addDays(date, -1) : w === 7 ? addDays(date, 1) : null
    } else {
      let next = addDays(date, 1)
      for (let i = 0; i < 14 && sub === null; i++, next = addDays(next, 1)) if (working.has(isoWeekday(next)) && !days.has(next)) sub = next
    }
    if (sub && !days.has(sub)) days.set(sub, day(sub, rule, true))
  }
  const out = new Map([...days].filter(([date]) => parts(date)[0] === year).sort(([a], [b]) => (a < b ? -1 : 1)))
  byYear.set(year, out)
  return out
}

export function isWorkingDay(spec: CalendarSpec, date: string): boolean {
  return spec.weekdays.includes(isoWeekday(date)) && !holidaysIn(spec, parts(date)[0]).has(date)
}

// Počet pracovních dnů d s from < d <= to, nejvýš cap.
export function workingDaysBetween(spec: CalendarSpec, from: string, to: string, cap = 366): number {
  let n = 0
  for (let d = addDays(from, 1); d <= to && n < cap; d = addDays(d, 1)) if (isWorkingDay(spec, d)) n++
  return n
}

// ---------- časová pásma ----------

const formats = new Map<string, Intl.DateTimeFormat>()
function format(zone: string): Intl.DateTimeFormat {
  let f = formats.get(zone)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    formats.set(zone, f)
  }
  return f
}

// Platné pásmo z databáze IANA, kterou zná běhové prostředí.
export function validTimeZone(zone: string): boolean {
  try {
    format(zone)
    return true
  } catch {
    return false
  }
}

function wall(instant: number, zone: string) {
  const p = Object.fromEntries(format(zone).formatToParts(new Date(instant)).map((x) => [x.type, x.value]))
  return { y: Number(p.year), m: Number(p.month), d: Number(p.day), h: Number(p.hour), mi: Number(p.minute), s: Number(p.second) }
}

// Posun pásma proti UTC v okamžiku instant v milisekundách.
function offsetMs(instant: number, zone: string): number {
  const w = wall(instant, zone)
  return Date.UTC(w.y, w.m - 1, w.d, w.h, w.mi, w.s) - (instant - (((instant % 1000) + 1000) % 1000))
}

// Okamžik místního času date a minutes po půlnoci v pásmu zone. Čas v mezeře letního času se posune o délku mezery.
export function zonedToUtc(date: string, minutes: number, zone: string): number {
  const [y, m, d] = parts(date)
  const guess = Date.UTC(y, m - 1, d, 0, minutes)
  const first = guess - offsetMs(guess, zone)
  return guess - offsetMs(first, zone)
}

// Místní datum okamžiku v pásmu.
export function localDate(instant: number | Date, zone: string): string {
  const w = wall(typeof instant === 'number' ? instant : instant.getTime(), zone)
  return ymd(w.y, w.m, w.d)
}

// Místní čas okamžiku v minutách po půlnoci.
export function localMinutes(instant: number | Date, zone: string): number {
  const w = wall(typeof instant === 'number' ? instant : instant.getTime(), zone)
  return w.h * 60 + w.mi
}

export const minutesOf = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number) as [number, number]
  return h * 60 + m
}

// ---------- lhůty ----------

// Nejvzdálenější hledání pracovního dne. Kalendář bez pracovního dne validace nepřijme, mez jen chrání před zacyklením.
const MAX_DAYS = 3700

// Konec lhůty hours od start podle základu. Pracovní den i pracovní doba se vyhodnocují v pásmu zone, takže změna
// letního času zkrátí nebo prodlouží jen den, ne pracovní dobu. working_days počítá skutečný čas v pracovní dny.
export function addWorkingTime(start: Date, hours: number, spec: CalendarSpec, zone: string, basis: Exclude<TimeBasis, 'elapsed'>): Date {
  let remaining = hours * 3_600_000
  let cursor = start.getTime()
  let day = localDate(cursor, zone)
  const from = basis === 'working_hours' ? minutesOf(spec.work_start) : 0
  const to = basis === 'working_hours' ? minutesOf(spec.work_end) : null
  for (let i = 0; i < MAX_DAYS; i++, day = addDays(day, 1)) {
    if (!isWorkingDay(spec, day)) continue
    const windowStart = zonedToUtc(day, from, zone)
    const windowEnd = to === null ? zonedToUtc(addDays(day, 1), 0, zone) : zonedToUtc(day, to, zone)
    const begin = Math.max(cursor, windowStart)
    if (begin >= windowEnd) continue
    const available = windowEnd - begin
    if (remaining <= available) return new Date(begin + remaining)
    remaining -= available
    cursor = windowEnd
  }
  throw new Error('Kalendář nemá pracovní den v dosahu deseti let')
}

// Kalendář lhůty: snapshot kalendáře a pásmo, ve kterém se pracovní den a pracovní doba vyhodnocují.
export type DeadlineCalendar = { spec: CalendarSpec; time_zone: string }

// Konec lhůty podle základu. Bez kalendáře nebo se základem elapsed hodiny skutečného času, jak lhůty počítalo CRM
// před ADR-178.
export function deadlineAt(start: Date, hours: number, basis: TimeBasis, calendar: DeadlineCalendar | null, zone?: string | null): Date {
  if (basis === 'elapsed' || !calendar) return new Date(start.getTime() + hours * 3_600_000)
  return addWorkingTime(start, hours, calendar.spec, zone || calendar.time_zone, basis)
}
