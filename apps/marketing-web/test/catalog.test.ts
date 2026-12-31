import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import messages from '../../../i18n/marketing/cs-CZ.json'

const SRC = resolve(import.meta.dirname, '../src')
const files = (dir: string): string[] => readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? files(join(dir, n)) : /\.tsx?$/.test(n) && !n.endsWith('.d.ts') ? [join(dir, n)] : []))
const catalog = messages as Record<string, string>

// Texty UI jen jako klíče katalogu, nikdy natvrdo (ADR-96, ADR-108). Formátování jen přes useI18n (ADR-180).
describe('katalog textů webu', () => {
  it('každý klíč z kódu je v katalogu a dynamické klíče mají všechny hodnoty výčtu', () => {
    const missing: string[] = []
    for (const f of files(SRC)) {
      const code = readFileSync(f, 'utf8')
      for (const m of code.matchAll(/['`](web\.[a-z_]+\.[a-z_]+)['`]/g)) if (!(m[1]! in catalog)) missing.push(m[1]!)
    }
    expect(missing).toEqual([])
    const families: Record<string, string[]> = {
      'web.state': ['none', 'pending', 'granted', 'withdrawn', 'objected'],
      'web.action': ['request', 'grant', 'withdraw', 'unsubscribe', 'object'],
      'web.channel': ['form', 'double_opt_in', 'preference_center', 'one_click', 'admin', 'complaint', 'erasure', 'journal_replay'],
      'web.suppression_reason': ['manual', 'hard_bounce', 'soft_bounce', 'complaint', 'erasure'],
      'web.source': ['form', 'crm', 'api'],
      'web.templates.block_': ['heading', 'text', 'image', 'button', 'divider', 'spacer', 'columns', 'footer'],
      'web.templates.align_': ['left', 'center', 'right'],
      'web.templates.padding_': ['none', 'small', 'medium', 'large'],
    }
    for (const [prefix, values] of Object.entries(families))
      for (const v of values) {
        const key = prefix.endsWith('_') ? `${prefix}${v}` : `${prefix}.${v}`
        expect(catalog[key], key).toBeTruthy()
      }
  })

  it('kód webu neformátuje ručně a nemá text natvrdo v JSX', () => {
    const bad: string[] = []
    for (const f of files(SRC)) {
      const code = readFileSync(f, 'utf8')
      if (/new Intl\.|toLocale(Date|Time)?String\(/.test(code)) bad.push(`${f}: ruční formátování`)
      // Text mezi značkami JSX. Generika TypeScriptu (api.get<Page>(...)) obsahují závorky a dvojtečky, proto se vynechají.
      if (f.endsWith('.tsx')) for (const m of code.matchAll(/<[A-Za-z][\w.]*(?:\s[^<>]*)?>([^<>{}()=;:|&]*[A-Za-zÁ-ž]{2}[^<>{}()=;:|&]*)</g)) bad.push(`${f}: text ${m[1]!.trim()}`)
    }
    expect(bad).toEqual([])
  })
})
