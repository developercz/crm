// Formátování a čtení čísel, částek, dat a časů podle jazyka uživatele (okruh G, úkol G6, ADR-180). Kopie apps/web/src/i18n/format.ts
// beze změny chování, vyčleněná do sdíleného balíčku podle ADR-222. Web CRM na balíček přejde v navazujícím kroku, do té doby
// shodu hlídá test balíčku (test/same-as-crm.test.ts). Modul je bez Reactu a bez Node, běží v prohlížeči i na serveru.

// Kalendářní den bez času ve tvaru API (RRRR-MM-DD).
const DAY = /^\d{4}-\d{2}-\d{2}$/
// Hodnota pole datetime-local (RRRR-MM-DDTHH:MM nebo s vteřinami).
const LOCAL = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/

export type ListType = 'conjunction' | 'disjunction' | 'unit'

export type Formats = {
  locale: string
  timeZone: string
  number(value: number | string, options?: { minFraction?: number; maxFraction?: number; sign?: boolean }): string
  percent(fraction: number, maxFraction?: number): string
  money(amount: string, currency: string): string
  currencyName(code: string): string
  // Název jazyka podle kódu BCP 47 v jazyce uživatele, například preferovaný jazyk komunikace kontaktu (ADR-238).
  languageName(code: string): string
  date(value: string | Date): string
  dateTime(value: string | Date): string
  time(value: string | Date): string
  weekday(isoDay: number): string
  month(month: number): string
  list(items: readonly string[], type?: ListType): string
  fileSize(bytes: number): string
  duration(seconds: number): string
  parseDecimal(input: string, options?: DecimalOptions): string | null
  parseAmount(input: string): string | null
  decimalInput(value: string | number): string
  today(now?: Date): string
  zonedInput(instant: string | Date): string
  instant(local: string): string
}

export type DecimalOptions = { maxFraction?: number; negative?: boolean }

// Oddělovače jazyka podle Intl. Mezery se při čtení berou vždy jako oddělovač tisíců, protože je lidé píšou ve všech jazycích.
function separators(locale: string): { group: string; decimal: string } {
  const parts = new Intl.NumberFormat(locale, { useGrouping: 'always' }).formatToParts(12345.6)
  return { group: parts.find((p) => p.type === 'group')?.value ?? '', decimal: parts.find((p) => p.type === 'decimal')?.value ?? '.' }
}

const SPACES = /[\s\u00a0\u202f]/

// Číslo zadané uživatelem podle zvyklostí jazyka jako desetinný řetězec s tečkou bez oddělovačů tisíců (tvar API).
// Desetinný oddělovač je jediný podle jazyka, takže 12.5 v češtině ani 12,5 v angličtině neprojde a nevznikne tichá
// záměna. Oddělovač tisíců je volitelný, skupiny za ním ale musí mít tři číslice, jinak by 1.5 v němčině znamenalo 15.
// Neplatný zápis vrací null.
export function parseDecimal(input: string, locale: string, options: DecimalOptions = {}): string | null {
  const { maxFraction = 2, negative = false } = options
  const { group, decimal } = separators(locale)
  let s = input.trim()
  let sign = ''
  if (/^[-\u2212]/.test(s)) {
    if (!negative) return null
    sign = '-'
    s = s.slice(1).trimStart()
  }
  const at = s.lastIndexOf(decimal)
  const whole = at < 0 ? s : s.slice(0, at)
  const fraction = at < 0 ? '' : s.slice(at + decimal.length)
  if (at >= 0 && (!/^\d+$/.test(fraction) || fraction.length > maxFraction)) return null
  const groupChars = [...new Set([group, ' ', '\u00a0', '\u202f'].filter(Boolean))]
  const pieces = whole.split(new RegExp(`(?:${groupChars.map((c) => (SPACES.test(c) ? SPACES.source : c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('|')})`))
  if (!pieces.every((p) => /^\d+$/.test(p))) return null
  if (pieces.length > 1 && (pieces[0]!.length > 3 || pieces.slice(1).some((p) => p.length !== 3))) return null
  const digits = pieces.join('').replace(/^0+(?=\d)/, '')
  const value = fraction ? `${digits}.${fraction}` : digits
  return sign && /^0(\.0+)?$/.test(value) ? value : sign + value
}

// Částka z formuláře ve tvaru kontraktu Money.amount (^\d+\.\d{2}$). Počítá s řetězcem, ne s číslem, aby se neztratila přesnost.
export function parseAmount(input: string, locale: string): string | null {
  const v = parseDecimal(input, locale, { maxFraction: 2 })
  if (v === null) return null
  const [whole, fraction = ''] = v.split('.')
  return `${whole}.${fraction.padEnd(2, '0')}`
}

// Hodnota z API pro pole formuláře v zápisu jazyka, bez oddělovačů tisíců a bez symbolu měny, aby ji parseDecimal přečetl zpět.
export function decimalInput(value: string | number, locale: string): string {
  const s = typeof value === 'number' ? String(value) : value
  if (!/^-?\d+(\.\d+)?$/.test(s)) return s
  const { decimal } = separators(locale)
  return s.replace('.', decimal)
}

// Části data a času v pásmu. Formát en-US s 24hodinovým cyklem je jen strojový mezikrok, výstup je vždy RRRR-MM-DD a HH:MM.
const partsFormats = new Map<string, Intl.DateTimeFormat>()
function wallClock(ms: number, timeZone: string) {
  let f = partsFormats.get(timeZone)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    partsFormats.set(timeZone, f)
  }
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]))
  return { year: p.year!, month: p.month!, day: p.day!, hour: p.hour!, minute: p.minute!, second: p.second! }
}

// Posun pásma v milisekundách v daném okamžiku.
function offset(ms: number, timeZone: string): number {
  const w = wallClock(ms, timeZone)
  return Date.UTC(Number(w.year), Number(w.month) - 1, Number(w.day), Number(w.hour), Number(w.minute), Number(w.second)) - Math.floor(ms / 1000) * 1000
}

// Pásmo IANA, které prohlížeč zná. Pásmo z API ověřila databáze IANA serveru, starší prohlížeč ho znát nemusí.
export function isSupportedTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone })
    return true
  } catch {
    return false
  }
}

// Kalendářní den posunutý o počet dní, bez ohledu na pásmo a letní čas.
export function addDays(day: string, days: number): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number]
  const t = new Date(Date.UTC(y, m - 1, d + days))
  return `${String(t.getUTCFullYear()).padStart(4, '0')}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(t.getUTCDate()).padStart(2, '0')}`
}

// Dnešní kalendářní den v pásmu (RRRR-MM-DD).
export function todayIn(timeZone: string, now = new Date()): string {
  const w = wallClock(now.getTime(), timeZone)
  return `${w.year}-${w.month}-${w.day}`
}

// Okamžik jako hodnota pole datetime-local v pásmu (RRRR-MM-DDTHH:MM).
export function zonedInput(instant: string | Date, timeZone: string): string {
  const w = wallClock(new Date(instant).getTime(), timeZone)
  return `${w.year}-${w.month}-${w.day}T${w.hour}:${w.minute}`
}

// Místní čas v pásmu (hodnota datetime-local) jako okamžik ISO 8601 pro API. Při přechodu na letní čas neexistující
// čas posune dopředu o délku přechodu (02:30 je 03:30) a při návratu na zimní čas dvojznačný čas bere jako první
// výskyt. Stejně se chová Temporal s volbou compatible i kalendáře, se kterými uživatelé pracují.
export function zonedInstant(local: string, timeZone: string): string {
  const m = LOCAL.exec(local)
  if (!m) throw new RangeError(`Neplatný místní čas ${local}`)
  const wall = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] ?? 0))
  const before = offset(wall - 86_400_000, timeZone)
  const after = offset(wall + 86_400_000, timeZone)
  const valid = [...new Set([before, after])].map((o) => wall - o).filter((t) => offset(t, timeZone) === wall - t)
  const t = valid.length ? Math.min(...valid) : wall - before
  return new Date(t).toISOString()
}

export function createFormats(locale: string, timeZone: string): Formats {
  const numbers = new Map<string, Intl.NumberFormat>()
  const nf = (key: string, options: Intl.NumberFormatOptions) => {
    let f = numbers.get(key)
    if (!f) {
      f = new Intl.NumberFormat(locale, options)
      numbers.set(key, f)
    }
    return f
  }
  const dateFmt = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone })
  // Kalendářní den bez času (RRRR-MM-DD) je týž den v každém pásmu. new Date ho čte jako půlnoc UTC, a v pásmu
  // západně od Greenwiche by se tak ukázal předchozí den. Proto se formátuje v UTC.
  const dayFmt = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' })
  const dateTimeFmt = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone })
  const timeFmt = new Intl.DateTimeFormat(locale, { timeStyle: 'short', timeZone })
  const weekdayFmt = new Intl.DateTimeFormat(locale, { weekday: 'long', timeZone: 'UTC' })
  const monthFmt = new Intl.DateTimeFormat(locale, { month: 'long', timeZone: 'UTC' })
  const lists = new Map<ListType, Intl.ListFormat>()
  const unit = (u: string) => nf(`unit-${u}`, { style: 'unit', unit: u, maximumFractionDigits: 1 })
  const twoDigits = nf('two-digits', { minimumIntegerDigits: 2, useGrouping: false })
  // Názvy měn podle jazyka uživatele. Kód, který Intl nezná, zůstane kódem.
  let currencyNames: Intl.DisplayNames | undefined
  let languageNames: Intl.DisplayNames | undefined
  const plain = nf('plain', { useGrouping: false })
  return {
    locale,
    timeZone,
    // Řetězec se formátuje přesně bez převodu na Number, Intl.NumberFormat ho čte jako desetinné číslo.
    // sign ukáže znaménko i u kladné změny (+0,125), nulu nechá bez znaménka.
    number: (value, o = {}) =>
      nf(`n-${o.minFraction ?? ''}-${o.maxFraction ?? ''}-${o.sign ? 's' : ''}`, { minimumFractionDigits: o.minFraction, maximumFractionDigits: o.maxFraction ?? Math.max(3, o.minFraction ?? 0), ...(o.sign ? { signDisplay: 'exceptZero' as const } : {}) }).format(value as Intl.StringNumericLiteral),
    percent: (fraction, maxFraction = 0) => nf(`p-${maxFraction}`, { style: 'percent', maximumFractionDigits: maxFraction }).format(fraction),
    // Částky jsou v API řetězce, aby se neztratila přesnost. Formátují se jako řetězec, ne přes Number.
    money: (amount, currency) => nf(`c-${currency}`, { style: 'currency', currency }).format(amount as Intl.StringNumericLiteral),
    currencyName: (code) => (currencyNames ??= new Intl.DisplayNames([locale], { type: 'currency' })).of(code) ?? code,
    languageName: (code) => {
      try {
        return (languageNames ??= new Intl.DisplayNames([locale], { type: 'language' })).of(code) ?? code
      } catch {
        return code
      }
    },
    date: (v) => (typeof v === 'string' && DAY.test(v) ? dayFmt : dateFmt).format(new Date(v)),
    dateTime: (v) => dateTimeFmt.format(new Date(v)),
    time: (v) => timeFmt.format(new Date(v)),
    // Den v týdnu podle ISO (1 pondělí až 7 neděle). 1. 1. 2024 bylo pondělí.
    weekday: (d) => weekdayFmt.format(new Date(Date.UTC(2024, 0, d))),
    month: (m) => monthFmt.format(new Date(Date.UTC(2024, m - 1, 1))),
    list: (items, type = 'conjunction') => {
      let f = lists.get(type)
      if (!f) {
        f = new Intl.ListFormat(locale, { type })
        lists.set(type, f)
      }
      return f.format(items)
    },
    // Velikost souboru v kB nebo MB.
    fileSize: (bytes) => (bytes >= 1_048_576 ? unit('megabyte').format(bytes / 1_048_576) : unit('kilobyte').format(Math.max(1, bytes / 1024))),
    // Délka nahrávky v číslicovém tvaru m:ss nebo h:mm:ss. Všechny podporované jazyky oddělují dvojtečkou. Intl.DurationFormat
    // by to uměl sám, ale nemá ho Firefox ESR 128, který firmy ještě používají.
    duration: (seconds) => {
      const s = Math.max(0, Math.floor(seconds))
      const h = Math.floor(s / 3600)
      const m = Math.floor((s % 3600) / 60)
      return h ? `${plain.format(h)}:${twoDigits.format(m)}:${twoDigits.format(s % 60)}` : `${plain.format(m)}:${twoDigits.format(s % 60)}`
    },
    parseDecimal: (input, options) => parseDecimal(input, locale, options),
    parseAmount: (input) => parseAmount(input, locale),
    decimalInput: (value) => decimalInput(value, locale),
    today: (now) => todayIn(timeZone, now),
    zonedInput: (instant) => zonedInput(instant, timeZone),
    instant: (local) => zonedInstant(local, timeZone),
  }
}
