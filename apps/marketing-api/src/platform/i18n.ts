import { createTranslator, negotiateLocale, type Translate } from '@crm/i18n-runtime'
import type { ShippedMessages } from '@crm/i18n-runtime/node'

// Texty API, veřejných stránek a e-mailů jako klíče ICU (ADR-96, ADR-108, ADR-110). Jazyk z Accept-Language, pokud je
// dodaný, jinak zdrojový. Překlady za běhu přes API přijdou s dalším krokem okruhu MK, do té doby jen dodané balíčky.
export type Localization = {
  // Jazyky s úplným balíčkem. Jen ty se nabízí pro rozhraní, stránky a chyby. Neúplný balíček (například jen povinné
  // texty patičky e-mailu) by jinak hlásil jazyk, ve kterém většina textu není (ADR-262).
  available: string[]
  source: string
  negotiate(acceptLanguage: string | undefined, preferred?: string | null): string
  translator(locale: string): Translate
  bundle(locale: string): Record<string, string> | null
  // Vlastní texty balíčku jazyka bez doplnění ze zdrojového jazyka: přesná shoda kódu, jinak shoda jazyka (en-GB na en).
  // Pro povinné texty patičky, které se ze zdrojového jazyka doplnit nesmí.
  own(locale: string): { code: string; messages: Record<string, string> } | null
}

export function createLocalization(messages: ShippedMessages): Localization {
  const base = messages.bundles.get(messages.source)!
  const available = [...messages.bundles].filter(([code, b]) => code === messages.source || Object.keys(base).every((k) => k in b)).map(([code]) => code)
  const cache = new Map<string, Translate>()
  return {
    available,
    source: messages.source,
    negotiate(acceptLanguage, preferred) {
      if (preferred) {
        const hit = negotiateLocale(preferred, available, '')
        if (hit) return hit
      }
      return negotiateLocale(acceptLanguage, available, messages.source)
    },
    translator(locale) {
      let t = cache.get(locale)
      if (!t) {
        t = createTranslator(locale, messages.bundles.get(locale) ?? base, base)
        cache.set(locale, t)
      }
      return t
    },
    bundle(locale) {
      if (!available.includes(locale)) return null
      return { ...base, ...messages.bundles.get(locale)! }
    },
    own(locale) {
      const codes = [...messages.bundles.keys()]
      const code = codes.find((c) => c.toLowerCase() === locale.toLowerCase()) ?? codes.find((c) => c.split('-')[0]!.toLowerCase() === locale.split('-')[0]!.toLowerCase())
      return code ? { code, messages: messages.bundles.get(code)! } : null
    },
  }
}
