import { createTranslator, negotiateLocale, type Translate } from '@crm/i18n-runtime'
import type { ShippedMessages } from '@crm/i18n-runtime/node'

// Texty API, veřejných stránek a e-mailů jako klíče ICU (ADR-96, ADR-108, ADR-110). Jazyk z Accept-Language, pokud je
// dodaný, jinak zdrojový. Překlady za běhu přes API přijdou s dalším krokem okruhu MK, do té doby jen dodané balíčky.
export type Localization = {
  available: string[]
  source: string
  negotiate(acceptLanguage: string | undefined, preferred?: string | null): string
  translator(locale: string): Translate
  bundle(locale: string): Record<string, string> | null
}

export function createLocalization(messages: ShippedMessages): Localization {
  const available = [...messages.bundles.keys()]
  const base = messages.bundles.get(messages.source)!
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
      const b = messages.bundles.get(locale)
      return b ? { ...base, ...b } : null
    },
  }
}
