import type { HolidayRule, WorkCalendar } from '../src/api/types'
import { apiProblem } from './problem'

// Pracovní kalendáře ukázky (ADR-178). Kalendáře a jejich svátky odpovídají migraci jádra pro Česko a Německo, spolkový
// kalendář Bavorska rozšiřuje celostátní německý. Svátky roku počítá ukázka jen z pravidel bez náhradních dnů, které
// v Česku ani v Německu nejsou. Validaci pravidel dělá API, ukázka hlídá jen kód, rozšíření a If-Match.
export const CZ_CALENDAR = 'c0000000-0000-4000-8000-000000000001'
const DE_CALENDAR = 'c0000000-0000-4000-8000-000000000002'
const BY_CALENDAR = 'c0000000-0000-4000-8000-000000000101'

const fixed = (name: string, month: number, day: number): HolidayRule => ({ name, kind: 'fixed', month, day })
const easter = (name: string, offset: number): HolidayRule => ({ name, kind: 'easter', offset })

export function fakeCalendarSeed(changedBy: string): WorkCalendar[] {
  const base = { country: null, region: null, extends_id: null, weekdays: [1, 2, 3, 4, 5], work_start: '08:00', work_end: '17:00', status: 'active' as const, version: 1, changed_by: null, changed_at: '2026-12-24T00:00:00Z', name_translations: {} }
  return [
    {
      ...base,
      id: CZ_CALENDAR,
      code: 'CZ',
      name: 'Česko',
      country: 'CZ',
      holidays: [
        fixed('Den obnovy samostatného českého státu a Nový rok', 1, 1),
        easter('Velký pátek', -2),
        easter('Velikonoční pondělí', 1),
        fixed('Svátek práce', 5, 1),
        fixed('Den vítězství', 5, 8),
        fixed('Den slovanských věrozvěstů Cyrila a Metoděje', 7, 5),
        fixed('Den upálení mistra Jana Husa', 7, 6),
        fixed('Den české státnosti', 9, 28),
        fixed('Den vzniku samostatného československého státu', 10, 28),
        fixed('Den boje za svobodu a demokracii', 11, 17),
        fixed('Štědrý den', 12, 24),
        fixed('1. svátek vánoční', 12, 25),
        fixed('2. svátek vánoční', 12, 26),
      ],
    },
    {
      ...base,
      id: DE_CALENDAR,
      code: 'DE',
      name: 'Německo, celostátní svátky',
      country: 'DE',
      holidays: [fixed('Nový rok', 1, 1), easter('Velký pátek', -2), easter('Velikonoční pondělí', 1), fixed('Svátek práce', 5, 1), easter('Nanebevstoupení Páně', 39), easter('Svatodušní pondělí', 50), fixed('Den německé jednoty', 10, 3), fixed('1. svátek vánoční', 12, 25), fixed('2. svátek vánoční', 12, 26)],
    },
    {
      ...base,
      id: BY_CALENDAR,
      code: 'DE-BY',
      name: 'Německo, Bavorsko',
      country: 'DE',
      region: 'DE-BY',
      extends_id: DE_CALENDAR,
      changed_by: changedBy,
      holidays: [fixed('Tři králové', 1, 6), easter('Boží tělo', 60), fixed('Všech svatých', 11, 1)],
    },
  ]
}

const pad = (n: number) => String(n).padStart(2, '0')
function easterSunday(y: number): Date {
  const a = y % 19
  const b = Math.floor(y / 100)
  const c = y % 100
  const h = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7
  const m = Math.floor((a + 11 * h + 22 * l) / 451)
  return new Date(Date.UTC(y, Math.floor((h + l - 7 * m + 114) / 31) - 1, ((h + l - 7 * m + 114) % 31) + 1))
}
const iso = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`

export function ruleDate(r: HolidayRule, year: number): string | null {
  if ((r.from_year && year < r.from_year) || (r.to_year && year > r.to_year)) return null
  if (r.kind === 'fixed') return `${year}-${pad(r.month ?? 1)}-${pad(r.day ?? 1)}`
  if (r.kind === 'easter') {
    const d = easterSunday(year)
    d.setUTCDate(d.getUTCDate() + (r.offset ?? 0))
    return iso(d)
  }
  if (r.kind === 'nth_weekday') {
    const month = (r.month ?? 1) - 1
    if ((r.n ?? 1) > 0) {
      const d = new Date(Date.UTC(year, month, 1))
      d.setUTCDate(1 + (((r.weekday ?? 1) % 7) - d.getUTCDay() + 7) % 7 + ((r.n ?? 1) - 1) * 7)
      return d.getUTCMonth() === month ? iso(d) : null
    }
    const d = new Date(Date.UTC(year, month + 1, 0))
    d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() - ((r.weekday ?? 1) % 7) + 7) % 7))
    return iso(d)
  }
  return r.date?.startsWith(String(year)) ? r.date : null
}

export function fakeCalendars(changedBy: string, me: string) {
  const calendars = fakeCalendarSeed(changedBy)
  return {
    // Aktuální stav kalendáře bez kopie, aby ukázka kurzů četla stejný kalendář CZ jako obrazovka kalendářů (ADR-179).
    current(id: string): WorkCalendar | undefined {
      return calendars.find((c) => c.id === id)
    },
    get(path: string, query?: Record<string, unknown>): unknown {
      if (path === '/v1/settings/calendars') return { items: calendars.filter((c) => c.status === 'active' || query?.include_archived).map((c) => structuredClone(c)) }
      const m = path.match(/^\/v1\/settings\/calendars\/([^/]+)(\/days)?$/)
      if (!m) return undefined
      const c = calendars.find((x) => x.id === m[1])
      if (!c) throw apiProblem(404, 'not-found')
      if (!m[2]) return structuredClone(c)
      const year = Number(query?.year)
      const parent = calendars.find((x) => x.id === c.extends_id)
      const items = [...(parent?.holidays ?? []), ...c.holidays]
        .map((r) => ({ date: ruleDate(r, year), name: r.name, name_translations: r.name_translations ?? {}, observed: false }))
        .filter((d): d is { date: string; name: string; name_translations: Record<string, string>; observed: boolean } => !!d.date)
        .sort((a, b) => (a.date < b.date ? -1 : 1))
      return { calendar_id: c.id, year, items }
    },
    post(path: string, body: Record<string, unknown>): unknown {
      if (path !== '/v1/settings/calendars') return undefined
      if (calendars.some((c) => c.code === body.code)) throw apiProblem(409, 'conflict', { key: 'api.core.kalendar_kod_existuje' })
      const created = { ...(body as unknown as WorkCalendar), id: crypto.randomUUID(), name_translations: (body.name_translations as Record<string, string>) ?? {}, status: 'active' as const, version: 1, changed_by: me, changed_at: new Date().toISOString() }
      calendars.push(created)
      return structuredClone(created)
    },
    put(path: string, body: Record<string, unknown>, ifMatch?: number): unknown {
      const m = path.match(/^\/v1\/settings\/calendars\/([^/]+)$/)
      if (!m) return undefined
      const c = calendars.find((x) => x.id === m[1])
      if (!c) throw apiProblem(404, 'not-found')
      if (ifMatch !== c.version) throw apiProblem(412, 'precondition-failed')
      if (body.status === 'archived' && (c.id === CZ_CALENDAR || calendars.some((x) => x.extends_id === c.id && x.status === 'active'))) throw apiProblem(409, 'conflict', { key: 'api.core.kalendar_se_pouziva' })
      Object.assign(c, body, { version: c.version + 1, changed_by: me, changed_at: new Date().toISOString() })
      return structuredClone(c)
    },
  }
}
