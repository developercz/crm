import { createContext, useContext, useMemo, type ReactNode } from 'react'
import { I18nProvider as AriaI18nProvider } from 'react-aria-components'
import { IntlMessageFormat } from 'intl-messageformat'

// Texty UI z /v1/i18n/messages/{locale} s doplněním z fallbacků (ADR-96, ADR-108). Klíč se nikdy nezobrazí,
// výsledný balíček obsahuje všechny klíče zdrojového jazyka.
export type I18n = {
  locale: string
  timeZone: string
  t(key: string, params?: Record<string, string | number>): string
  date(value: string | Date): string
  dateTime(value: string | Date): string
  money(amount: string, currency: string): string
}

export function createI18n(locale: string, timeZone: string, messages: Record<string, string>): I18n {
  const cache = new Map<string, IntlMessageFormat>()
  const dateFmt = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone })
  // Kalendářní den bez času (RRRR-MM-DD) je týž den v každém pásmu. new Date ho čte jako půlnoc UTC, a v pásmu
  // západně od Greenwiche by se tak ukázal předchozí den. Proto se formátuje v UTC.
  const dayFmt = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' })
  const dateTimeFmt = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone })
  return {
    locale,
    timeZone,
    t(key, params) {
      const text = messages[key]
      if (text === undefined) {
        // Chybějící klíč je chyba vývoje, hlídá ji test katalogu. Uživateli se ukáže prázdný text místo klíče.
        console.error(`Chybí text UI ${key}`)
        return ''
      }
      let f = cache.get(key)
      if (!f) {
        f = new IntlMessageFormat(text, locale)
        cache.set(key, f)
      }
      return String(f.format(params ?? {}))
    },
    date: (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? dayFmt : dateFmt).format(new Date(v)),
    dateTime: (v) => dateTimeFmt.format(new Date(v)),
    // Částky jsou v API řetězce, aby se neztratila přesnost. Na zobrazení stačí Number.
    money: (amount, currency) => new Intl.NumberFormat(locale, { style: 'currency', currency }).format(Number(amount)),
  }
}

const I18nContext = createContext<I18n | null>(null)

// Vestavěné texty a formáty komponent React Aria se řídí jazykem aplikace, ne jazykem prohlížeče (ADR-96).
export function I18nProvider({ value, children }: { value: I18n; children: ReactNode }) {
  return (
    <I18nContext.Provider value={value}>
      <AriaI18nProvider locale={value.locale}>{children}</AriaI18nProvider>
    </I18nContext.Provider>
  )
}

export function useI18n(): I18n {
  const i18n = useContext(I18nContext)
  if (!i18n) throw new Error('useI18n mimo I18nProvider')
  return i18n
}

export function useT() {
  const i18n = useI18n()
  return useMemo(() => i18n.t, [i18n])
}

// Konfigurovaný název v jazyce uživatele, jinak základní hodnota ve výchozím jazyce firmy (ADR-96).
// Řetězec fallback jazyků z /v1/settings/locales se zatím nepoužívá, chybějící překlad ukáže rovnou základní hodnotu.
export function localized(base: string, translations: Record<string, string> | null | undefined, locale: string): string {
  return translations?.[locale] ?? base
}
