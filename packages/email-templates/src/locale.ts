import type { TemplateContent } from './model.js'

// Výběr jazykové varianty šablony podle jazyka komunikace odběratele (ADR-238, ADR-262). Nejdřív shoda celého kódu
// bez ohledu na velikost písmen, pak shoda jazyka (cs na cs-CZ, en-US na en-GB, pokud en-US šablona nemá), jinak výchozí
// jazyk šablony. Varianta en-GB má přednost před en-US pro odběratele en jen pořadím v seznamu jazyků šablony.
export function chooseLocale(content: Pick<TemplateContent, 'locales' | 'default_locale'>, preferred: string | null | undefined): string {
  if (preferred) {
    const wanted = preferred.toLowerCase()
    const exact = content.locales.find((l) => l.toLowerCase() === wanted)
    if (exact) return exact
    const lang = wanted.split('-')[0]
    const sameLanguage = content.locales.find((l) => l.toLowerCase().split('-')[0] === lang)
    if (sameLanguage) return sameLanguage
  }
  return content.default_locale
}
