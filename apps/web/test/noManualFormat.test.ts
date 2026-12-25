import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

// Čísla, částky, data, časy, procenta a seznamy se ve webu formátují jen přes useI18n (src/i18n/format.ts) podle jazyka
// a pásma, nikdy ručně (okruh G, úkol G6). Test hledá ve zdrojích vzory ručního formátování. Výjimka platí jen pro
// uvedený soubor a vzor s důvodem a musí se v souboru skutečně vyskytovat, aby nezůstala po úpravě kódu viset.
const SRC = join(import.meta.dirname, '../src')

const RULES: { id: string; pattern: RegExp; why: string }[] = [
  { id: 'intl', pattern: /new Intl\.(NumberFormat|DateTimeFormat|ListFormat|RelativeTimeFormat|PluralRules|DurationFormat|DisplayNames)\b/, why: 'formátovač Intl patří do src/i18n/format.ts' },
  { id: 'to-locale', pattern: /\.toLocale(String|DateString|TimeString)\(/, why: 'jazyk prohlížeče a pásmo prohlížeče místo jazyka a pásma uživatele' },
  { id: 'to-fixed', pattern: /\.toFixed\(/, why: 'pevná tečka a žádný oddělovač tisíců' },
  { id: 'local-getters', pattern: /\.get(FullYear|Month|Date|Day|Hours|Minutes|Seconds)\(\)/, why: 'místní čas prohlížeče místo pásma uživatele' },
  { id: 'pad-date', pattern: /padStart\(2, '0'\)/, why: 'ruční skládání data nebo času' },
  { id: 'iso-day', pattern: /toISOString\(\)\.slice\(0, 10\)/, why: 'den v UTC místo dne v pásmu uživatele' },
  { id: 'list-join', pattern: /\.join\((['"`])(, |; | \/ )\1\)/, why: 'pevný oddělovač seznamu místo i18n.list' },
  { id: 'percent', pattern: /\}\s?%`|(['"])\s?%\1/, why: 'ruční procento, mezera před % se liší podle jazyka' },
  { id: 'decimal-replace', pattern: /replace\((['"]),\1, (['"])\.\2\)|parseFloat\(/, why: 'ruční čtení čísla místo i18n.parseDecimal' },
  { id: 'fixed-locale', pattern: /(['"])(en-CA|en-US|sv-SE)\1/, why: 'pevný jazyk jako trik na formát data' },
]

const EXCEPTIONS: { file: string; rule: string; why: string }[] = [
  { file: 'i18n/format.ts', rule: 'intl', why: 'jediné místo s formátovači' },
  { file: 'i18n/format.ts', rule: 'fixed-locale', why: 'strojový mezikrok pro části data v pásmu, výstup je RRRR-MM-DD' },
  { file: 'i18n/format.ts', rule: 'pad-date', why: 'kalendářní den ve tvaru API (RRRR-MM-DD), ne zobrazení' },
  { file: 'features/deals/money.ts', rule: 'pad-date', why: 'součet ve tvaru Money.amount pro API, ne zobrazení' },
  { file: 'attachments/upload.ts', rule: 'pad-date', why: 'šestnáctkový zápis otisku SHA-256, ne datum' },
  { file: 'features/settings/importRules.ts', rule: 'iso-day', why: 'posun kalendářního dne počítaný v UTC z Date.UTC, ne dnešek' },
  // Obrazovka kurzů patří souběžné větvi feat/kurzy-beh-a-svatky. Po jejím sloučení se převede na useI18n a výjimky zmizí.
  { file: 'features/settings/ExchangeRatesPage.tsx', rule: 'intl', why: 'obrazovka kurzů, převod po sloučení větve kurzů' },
  { file: 'features/settings/ExchangeRatesPage.tsx', rule: 'list-join', why: 'obrazovka kurzů, převod po sloučení větve kurzů' },
  { file: 'features/settings/fxRules.ts', rule: 'intl', why: 'čtení částky obrazovky kurzů, převod na i18n.parseAmount po sloučení větve kurzů' },
  { file: 'features/settings/fxRules.ts', rule: 'iso-day', why: 'posun kalendářního dne v UTC, převod na addDays po sloučení větve kurzů' },
]

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f)
    if (statSync(p).isDirectory()) return sources(p)
    return /\.tsx?$/.test(p) && !p.endsWith('.d.ts') ? [p] : []
  })
}

// Komentáře se neprověřují, aby šlo vzor popsat. Řetězce zůstávají, protože i v nich se dá formátovat.
const code = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1')

describe('formátování jen přes i18n', () => {
  const files = sources(SRC).map((p) => ({ file: relative(SRC, p).replaceAll('\\', '/'), lines: code(readFileSync(p, 'utf8')).split('\n') }))
  const hits = files.flatMap(({ file, lines }) => RULES.flatMap((r) => lines.flatMap((l, i) => (r.pattern.test(l) ? [{ file, rule: r.id, line: i + 1, text: l.trim() }] : []))))
  const exempt = (h: { file: string; rule: string }) => EXCEPTIONS.some((e) => h.file.endsWith(e.file) && e.rule === h.rule)

  it('zdroje webu neformátují čísla, data ani seznamy ručně', () => {
    const found = hits.filter((h) => !exempt(h)).map((h) => `${h.file}:${h.line} [${h.rule}: ${RULES.find((r) => r.id === h.rule)!.why}] ${h.text}`)
    expect(found).toEqual([])
  })

  it('každá výjimka se ještě používá', () => {
    const unused = EXCEPTIONS.filter((e) => !hits.some((h) => h.file.endsWith(e.file) && h.rule === e.rule)).map((e) => `${e.file} ${e.rule}`)
    expect(unused).toEqual([])
  })

  it('pravidla vzory skutečně zachytí', () => {
    const samples: Record<string, string> = {
      intl: "new Intl.NumberFormat('cs-CZ')",
      'to-locale': 'd.toLocaleDateString()',
      'to-fixed': 'n.toFixed(2)',
      'local-getters': 'd.getHours()',
      'pad-date': "String(m).padStart(2, '0')",
      'iso-day': 'new Date().toISOString().slice(0, 10)',
      'list-join': "names.join(', ')",
      percent: '`${p} %`',
      'decimal-replace': "v.replace(',', '.')",
      'fixed-locale': "format('en-CA')",
    }
    for (const r of RULES) expect(r.pattern.test(samples[r.id]!), r.id).toBe(true)
    expect(code("const a = 1 // d.getHours()\nconst url = 'https://x'")).toBe("const a = 1 \nconst url = 'https://x'")
  })
})
