import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { checkBundles, checkMessage, createFormats, createTranslator, msg, negotiateLocale } from '../src/index.js'
import { loadShippedMessages } from '../src/node.js'

describe('texty ICU', () => {
  it('přeloží parametry včetně seznamu podle jazyka a chybějící klíč vrátí jako klíč', () => {
    const t = createTranslator('cs-CZ', { 'a.b': 'Pole {fields}', 'a.c': '{n, plural, one {# den} few {# dny} other {# dní}}' })
    // Intl.ListFormat dává v češtině nezlomitelnou mezeru před spojkou.
    expect(t(msg('a.b', { fields: ['x', 'y', 'z'] })).replace(/\s/g, ' ')).toBe('Pole x, y a z')
    expect(t(msg('a.c', { n: 3 }))).toBe('3 dny')
    expect(t(msg('a.chybi'))).toBe('a.chybi')
  })

  it('doplní text ze zdrojového jazyka', () => {
    const t = createTranslator('en', {}, { 'a.b': 'Ahoj {name}' })
    expect(t(msg('a.b', { name: 'Eva' }))).toBe('Ahoj Eva')
  })

  it('kontrola překladu hlídá syntaxi a proměnné', () => {
    expect(checkMessage('Ahoj {name}', 'Hello {name}')).toEqual([])
    expect(checkMessage('Ahoj {name}', 'Hello {jmeno}').map((m) => m.key)).toEqual(['api.i18n.missing_variables', 'api.i18n.unknown_variables'])
    expect(checkMessage('Ahoj', 'Hello {').map((m) => m.key)).toEqual(['api.i18n.icu_syntax'])
    expect(checkBundles(new Map<string, Record<string, string>>([['cs-CZ', { 'a.b': 'x' }], ['en', { 'a.c': 'y', Bad: 'z' }]]), 'cs-CZ')).toHaveLength(2)
  })

  it('načte balíčky ze souborů a neplatný balíček odmítne', () => {
    const dir = mkdtempSync(join(tmpdir(), 'msgs-'))
    writeFileSync(join(dir, 'cs-CZ.json'), JSON.stringify({ 'm.a': 'Text {x}' }))
    writeFileSync(join(dir, 'en.json'), JSON.stringify({ 'm.a': 'Text {x}' }))
    expect([...loadShippedMessages(dir, 'cs-CZ').bundles.keys()]).toEqual(['cs-CZ', 'en'])
    writeFileSync(join(dir, 'en.json'), JSON.stringify({ 'm.a': 'Text' }))
    expect(() => loadShippedMessages(dir, 'cs-CZ')).toThrow(/missing_variables/)
    expect(() => loadShippedMessages(dir, 'de')).toThrow(/zdrojového jazyka/)
  })

  it('vybere jazyk z Accept-Language', () => {
    expect(negotiateLocale('en-GB,en;q=0.9,cs;q=0.8', ['cs-CZ', 'en'], 'cs-CZ')).toBe('en')
    expect(negotiateLocale('de;q=1, cs;q=0.5', ['cs-CZ', 'en'], 'cs-CZ')).toBe('cs-CZ')
    expect(negotiateLocale('pl', ['cs-CZ', 'en'], 'cs-CZ')).toBe('cs-CZ')
    expect(negotiateLocale(undefined, ['cs-CZ'], 'cs-CZ')).toBe('cs-CZ')
  })

  it('formátuje podle jazyka a pásma', () => {
    const f = createFormats('cs-CZ', 'Europe/Prague')
    expect(f.date('2026-12-29').replace(/\s/g, ' ')).toBe('29. 12. 2026')
    expect(f.parseDecimal('1 234,5')).toBe('1234.5')
    expect(f.list(['a', 'b']).replace(/\s/g, ' ')).toBe('a a b')
  })
})

// Kopie formátování z webu CRM se nesmí rozejít do doby, než web CRM přejde na balíček (ADR-222). Porovnává se text
// souboru bez úvodního komentáře, ne import, takže balíček na apps/ nezávisí.
describe('shoda s webem CRM', () => {
  it('format.ts je beze změny chování stejný jako apps/web/src/i18n/format.ts', () => {
    const body = (p: string) => readFileSync(p, 'utf8').split('\n').slice(3).join('\n')
    const root = resolve(import.meta.dirname, '../../..')
    expect(body(resolve(root, 'packages/i18n-runtime/src/format.ts'))).toBe(body(resolve(root, 'apps/web/src/i18n/format.ts')))
  })
})
