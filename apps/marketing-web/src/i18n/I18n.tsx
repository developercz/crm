import { createContext, useContext, type ReactNode } from 'react'
import { I18nProvider as AriaI18nProvider } from 'react-aria-components'
import { createFormats, createTranslator, msg, type Formats } from '@crm/i18n-runtime'

// Texty UI z /v1/i18n/messages/{locale} a formátování podle jazyka a pásma tenanta (ADR-96, ADR-108, ADR-180). Stejný vzor
// jako apps/web, formátovače a překlad jsou ze sdíleného balíčku @crm/i18n-runtime (ADR-222).
// has ověří klíč dynamického textu s náhradou, například popisek neznámého standardního pole CRM.
export type I18n = Formats & { t(key: string, params?: Record<string, string | number>): string; has(key: string): boolean }

export function createI18n(locale: string, timeZone: string, messages: Record<string, string>): I18n {
  const translate = createTranslator(locale, messages)
  return {
    ...createFormats(locale, timeZone),
    has: (key) => messages[key] !== undefined,
    t(key, params) {
      if (messages[key] === undefined) {
        // Chybějící klíč je chyba vývoje, hlídá ji test katalogu. Uživateli se ukáže prázdný text místo klíče.
        console.error(`Chybí text UI ${key}`)
        return ''
      }
      return translate(msg(key, params))
    },
  }
}

const I18nContext = createContext<I18n | null>(null)

export function I18nProvider({ value, children }: { value: I18n; children: ReactNode }) {
  return (
    <I18nContext.Provider value={value}>
      <AriaI18nProvider locale={value.locale}>{children}</AriaI18nProvider>
    </I18nContext.Provider>
  )
}

export function useI18n(): I18n {
  const v = useContext(I18nContext)
  if (!v) throw new Error('useI18n mimo I18nProvider')
  return v
}
