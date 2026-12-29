// Texty ICU se stabilními klíči a formátování podle jazyka (ADR-96, ADR-108, ADR-110). Bez závislosti na Node, běží
// v prohlížeči i na serveru. Načtení balíčků ze souborů je v podcestě ./node.
import { IntlMessageFormat } from 'intl-messageformat'
import { parse, TYPE, type MessageFormatElement } from '@formatjs/icu-messageformat-parser'

export * from './format.js'

// Text jako klíč katalogu a parametry ICU. Číslo zůstává číslem a seznam polem, aby je překlad naformátoval podle jazyka.
export type MsgParam = string | number | string[]
export type Msg = { key: string; params?: Record<string, MsgParam> }
export const msg = (key: string, params?: Record<string, unknown>): Msg => ({
  key,
  ...(params ? { params: Object.fromEntries(Object.entries(params).map(([k, v]) => [k, typeof v === 'number' ? v : Array.isArray(v) ? v.map(String) : String(v)])) } : {}),
})

// Stabilní tvar klíče a kód jazyka balíčku.
export const MESSAGE_KEY = /^[a-z][a-z0-9_]*([.][a-z0-9_]+)+$/
export const LOCALE_CODE = /^[a-z]{2,3}(-[A-Z]{2})?$/

// Parametry pro IntlMessageFormat: seznam jako výčet v jazyce překladu (cs „a, b a c“, en „a, b, and c“).
export function icuParams(params: Msg['params'], locale: string): Record<string, string | number> {
  if (!params) return {}
  let list: Intl.ListFormat | undefined
  return Object.fromEntries(Object.entries(params).map(([k, v]) => [k, Array.isArray(v) ? (list ??= new Intl.ListFormat(locale, { type: 'conjunction' })).format(v) : v]))
}

export type Translate = (m: Msg) => string

// Překladač jazyka nad balíčkem doplněným ze zdrojového jazyka. Chybějící klíč vrátí klíč, protože úplnost katalogu
// hlídá test a start aplikace. Formáty se ukládají do cache.
export function createTranslator(locale: string, bundle: Record<string, string>, fallback: Record<string, string> = {}): Translate {
  const cache = new Map<string, IntlMessageFormat>()
  return (m) => {
    const text = bundle[m.key] ?? fallback[m.key]
    if (text === undefined) return m.key
    let f = cache.get(m.key)
    if (!f) {
      f = new IntlMessageFormat(text, locale)
      cache.set(m.key, f)
    }
    return String(f.format(icuParams(m.params, locale)))
  }
}

// Jazyk z hlavičky Accept-Language, pokud míří na dostupný jazyk, jinak výchozí. Shoda podle celého kódu, pak podle jazyka.
export function negotiateLocale(acceptLanguage: string | undefined, available: readonly string[], fallback: string): string {
  if (!acceptLanguage) return fallback
  const wanted = acceptLanguage
    .split(',')
    .map((part) => {
      const [tag = '', ...rest] = part.trim().split(';')
      const q = rest.map((r) => r.trim()).find((r) => r.startsWith('q='))
      return { tag: tag.trim(), q: q ? Number(q.slice(2)) : 1 }
    })
    .filter((w) => w.tag && Number.isFinite(w.q) && w.q > 0)
    .sort((a, b) => b.q - a.q)
  for (const w of wanted) {
    const exact = available.find((a) => a.toLowerCase() === w.tag.toLowerCase())
    if (exact) return exact
    const lang = available.find((a) => a.split('-')[0]!.toLowerCase() === w.tag.split('-')[0]!.toLowerCase())
    if (lang) return lang
  }
  return fallback
}

// Proměnné zprávy ICU včetně značek, rekurzivně ve větvích plural a select.
function variables(elements: MessageFormatElement[], out = new Set<string>()): Set<string> {
  for (const el of elements) {
    switch (el.type) {
      case TYPE.argument:
      case TYPE.number:
      case TYPE.date:
      case TYPE.time:
        out.add(el.value)
        break
      case TYPE.select:
      case TYPE.plural:
        out.add(el.value)
        for (const o of Object.values(el.options)) variables(o.value, out)
        break
      case TYPE.tag:
        out.add(`<${el.value}>`)
        variables(el.children, out)
        break
    }
  }
  return out
}

// Překlad musí mít platnou syntaxi ICU a stejné proměnné jako zdrojový text (ADR-96). Chyby jsou klíče katalogu.
export function checkMessage(sourceText: string, text: string, keyPrefix = 'api.i18n'): Msg[] {
  let translated: MessageFormatElement[]
  try {
    translated = parse(text)
  } catch (e) {
    return [msg(`${keyPrefix}.icu_syntax`, { error: (e as Error).message })]
  }
  const expected = variables(parse(sourceText))
  const actual = variables(translated)
  const missing = [...expected].filter((v) => !actual.has(v))
  const extra = [...actual].filter((v) => !expected.has(v))
  return [...(missing.length ? [msg(`${keyPrefix}.missing_variables`, { variables: missing })] : []), ...(extra.length ? [msg(`${keyPrefix}.unknown_variables`, { variables: extra })] : [])]
}

// Ověří sadu balíčků proti zdrojovému jazyku: tvar klíčů, klíče jen ze zdroje, syntaxe a proměnné. Vrací popisy chyb pro start.
export function checkBundles(bundles: Map<string, Record<string, string>>, source: string): string[] {
  const base = bundles.get(source)
  if (!base) return [`chybí balíček zdrojového jazyka ${source}`]
  const errors: string[] = []
  for (const [code, bundle] of bundles) {
    if (!LOCALE_CODE.test(code)) errors.push(`${code}: neplatný kód jazyka`)
    for (const [key, text] of Object.entries(bundle)) {
      if (!MESSAGE_KEY.test(key)) errors.push(`${code}: klíč ${key} nemá platný tvar`)
      else if (!(key in base)) errors.push(`${code}: klíč ${key} není ve zdrojovém jazyce`)
      else errors.push(...checkMessage(base[key]!, text).map((e) => `${code}: ${key} ${e.key} ${JSON.stringify(e.params ?? {})}`))
    }
  }
  return errors
}
