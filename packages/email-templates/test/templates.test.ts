import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { checkHref, checkImageSrc, chooseLocale, InvalidTemplate, issueMessageKey, renderEmail, validateContent, type TemplateContent, type ValidateOptions } from '../src/index.js'
import { context, sampleContent } from './sample.js'

const FIXTURES = join(import.meta.dirname, 'fixtures')
const ATTRS = [{ key: 'mesto', type: 'string' }, { key: 'obrat', type: 'number' }, { key: 'vip', type: 'boolean' }, { key: 'zajmy', type: 'string_list' }] as const
const COND_FIELDS = [{ key: 'attr.mesto', type: 'string' }, { key: 'attr.vip', type: 'boolean' }, { key: 'attr.zajmy', type: 'multi_enum' }, { key: 'attr.jmeno', type: 'string', personal: true }] as const
const OPTIONS: ValidateOptions = { allowedLocales: ['cs-CZ', 'en'], imageHosts: ['img.example.com'], blockedLinkHosts: ['forms.example.cz'], maxBlocks: 100, attributes: [...ATTRS], conditionFields: [...COND_FIELDS] }

// Očekávaný výstup je v souborech. Změnu vykreslení je nutné zkontrolovat a soubory přepsat s UPDATE_FIXTURES=1.
function expectFixture(name: string, actual: string) {
  const file = join(FIXTURES, name)
  if (process.env.UPDATE_FIXTURES === '1') writeFileSync(file, actual)
  expect(actual).toBe(readFileSync(file, 'utf8'))
}

const codes = (content: unknown, opts: ValidateOptions = OPTIONS) => validateContent(content, opts).map((i) => `${i.path} ${i.code}`)
// Úprava ukázky libovolným, i neplatným způsobem jako od útočníka, proto bez typů.
const mutate = (fn: (c: any) => void): TemplateContent => {
  const c: any = sampleContent()
  fn(c)
  return c
}

describe('kontrola šablony', () => {
  it('ukázková šablona je platná', () => {
    expect(codes(sampleContent())).toEqual([])
  })

  it('patička je povinná právě jednou a jako poslední blok', () => {
    expect(codes(mutate((c) => c.blocks.pop()))).toEqual(['content.blocks chybi_paticka'])
    expect(codes(mutate((c) => c.blocks.unshift(c.blocks.pop()!)))).toEqual(['content.blocks.0 paticka_neni_posledni'])
    expect(codes(mutate((c) => c.blocks.push({ ...c.blocks.at(-1)!, id: 'f2' })))).toEqual(['content.blocks.7 paticka_dvakrat'])
    expect(codes(mutate((c) => c.blocks[5].columns[0].blocks.push({ id: 'f3', type: 'footer' })))).toEqual(['content.blocks.5.columns.0.blocks.1.type blok_nepatri_do_sloupce'])
  })

  it('každý text má všechny jazyky šablony a žádný navíc', () => {
    expect(codes(mutate((c) => delete c.blocks[0].text.en))).toEqual(['content.blocks.0.text.en chybi_preklad'])
    expect(codes(mutate((c) => (c.blocks[3].label.de = 'Probieren')))).toEqual(['content.blocks.3.label.de nadbytecny_jazyk'])
    expect(codes(mutate((c) => (c.locales = ['cs-CZ', 'en', 'de'])), OPTIONS)).toEqual(expect.arrayContaining(['content.locales.2 jazyk_neni_povoleny', 'content.subject.de chybi_preklad']))
    expect(codes(mutate((c) => (c.default_locale = 'pl')))).toEqual(['content.default_locale vychozi_jazyk_neni_v_jazycich'])
  })

  it('id bloků jsou jedinečná a počet bloků hlídá politika', () => {
    expect(codes(mutate((c) => (c.blocks[1].id = 'h1')))).toEqual(['content.blocks.1.id id_dvakrat'])
    expect(codes(sampleContent(), { ...OPTIONS, maxBlocks: 5 })).toEqual(['content.blocks prilis_mnoho_bloku'])
  })

  it('neznámá proměnná, předmět s formátováním a neznámá vlastnost', () => {
    expect(codes(mutate((c) => (c.subject['cs-CZ'][1].name = 'password')))).toEqual(['content.subject.cs-CZ.1.name neznama_promenna'])
    expect(codes(mutate((c) => (c.subject.en[0].bold = true)))).toEqual(['content.subject.en.0.bold predmet_bez_formatovani'])
    expect(codes(mutate((c) => (c.blocks[0].html = '<b>x</b>')))).toEqual(['content.blocks.0.html neznama_vlastnost'])
    expect(codes(mutate((c) => (c.blocks[1].content.en[0].children[1].style = 'color:red')))).toEqual(['content.blocks.1.content.en.0.children.1.style neznama_vlastnost'])
  })
})

// Útočné vstupy: šablona nesmí propustit skript, cizí schéma odkazu, únik z atributu ani podvržený odkaz (ADR-259).
describe('bezpečnost odkazů a obrázků', () => {
  it.each([
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    ' javascript:alert(1)',
    'jav\tascript:alert(1)',
    'java\nscript:alert(1)',
    'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
    'vbscript:msgbox(1)',
    'http://www.example.com/',
    '//evil.example.com/',
    'https:/\\evil.example.com',
    'https://user:pass@www.example.com/',
    'https://www.example.com@evil.example.com/',
    'https://evil.example.com/" onmouseover="alert(1)',
    'https://ex\u202eample.com/',
    'https://localhost/',
    'https://127.0.0.1/',
    'https:///nohost',
    'mailto:a@example.com?bcc=all@example.com',
    'mailto:a@example.com%0d%0aBcc:x@example.com',
    'tel:+420;phone-context=x',
    'file:///etc/passwd',
    `https://www.example.com/${'a'.repeat(2001)}`,
  ])('odmítne odkaz %j', (href) => {
    expect(checkHref(href)).not.toBeNull()
  })

  it.each(['https://www.example.com/', 'https://www.example.com/a?b=c&d=e#f', 'mailto:podpora@example.com', 'mailto:a@example.com?subject=Dotaz%20k%20objedn%C3%A1vce', 'tel:+420123456789', 'tel:+420123'])('přijme odkaz %j', (href) => {
    expect(checkHref(href)).toBeNull()
  })

  it('odkaz na veřejný host Marketingu nejde vložit ručně, odhlášení a měření doplňuje vykreslení', () => {
    expect(checkHref('https://forms.example.cz/v1/public/preferences', ['forms.example.cz'])).toBe('odkaz_na_vlastni_host')
    expect(codes(mutate((c) => (c.blocks[3].href.en = 'https://forms.example.cz/v1/public/unsubscribe')))).toEqual(['content.blocks.3.href.en odkaz_na_vlastni_host'])
  })

  it('obrázek jen https z povolené domény', () => {
    expect(checkImageSrc('https://img.example.com/a.png', ['img.example.com'])).toBeNull()
    expect(checkImageSrc('https://tracker.example.net/p.gif', ['img.example.com'])).toBe('obrazek_mimo_povolene_domeny')
    for (const src of ['http://img.example.com/a.png', 'data:image/svg+xml,<svg onload=alert(1)>', 'javascript:alert(1)', '//img.example.com/a.png', 'https://img.example.com/a.png" onerror="alert(1)']) expect(checkImageSrc(src, ['img.example.com'])).not.toBeNull()
    expect(codes(mutate((c) => (c.blocks[2].width = 1)))).toEqual(['content.blocks.2.width neplatna_sirka'])
  })

  it('barvy jen jako #rrggbb, žádné CSS', () => {
    expect(codes(mutate((c) => (c.blocks[3].color = 'red;background:url(https://evil.example.com/x)')))).toEqual(['content.blocks.3.color neplatna_barva'])
    expect(codes(mutate((c) => (c.theme.link_color = '#FFF')))).toEqual(['content.theme.link_color neplatna_barva'])
  })

  it('text s řídicími znaky a přepisem směru se odmítne', () => {
    expect(codes(mutate((c) => (c.blocks[0].text.en[0].text = 'Hello\u202e')))).toEqual(['content.blocks.0.text.en.0.text nepovoleny_znak'])
    expect(codes(mutate((c) => (c.preheader.en = 'a\r\nBcc: x@example.com')))).toEqual(['content.preheader.en nepovoleny_znak'])
  })
})

describe('vykreslení', () => {
  afterEach(() => vi.restoreAllMocks())

  it('česká varianta odpovídá očekávanému HTML a textu', () => {
    const r = renderEmail(sampleContent(), context('cs-CZ'))
    expect(r.subject).toBe('Novinky pro Jana')
    expectFixture('sample.cs-CZ.html', r.html)
    expectFixture('sample.cs-CZ.txt', r.text)
    expect(r.links.map((l) => l.id)).toEqual(['t1-1', 't1-2', 'i1-1', 'b1-1'])
    expect(r.emptyVariables).toEqual([])
  })

  it('anglická varianta odpovídá očekávanému HTML a textu', () => {
    const r = renderEmail(sampleContent(), context('en', { data: {} }))
    expect(r.subject).toBe('News for you')
    expectFixture('sample.en.html', r.html)
    expectFixture('sample.en.txt', r.text)
    expect(r.emptyVariables).toEqual(['content.blocks.1.content.en.2.children.1'])
  })

  it('HTML nemá skript, prvek style, obslužné atributy ani vložené rámce', () => {
    const { html } = renderEmail(sampleContent(), context('cs-CZ'))
    expect(html).not.toMatch(/<script|<style|<iframe|<object|<embed|<form|\son[a-z]+=|javascript:/i)
    for (const m of html.matchAll(/href="([^"]*)"/g)) expect(m[1]).toMatch(/^(https:\/\/|mailto:)/)
    for (const m of html.matchAll(/src="([^"]*)"/g)) expect(m[1]).toMatch(/^https:\/\/img\.example\.com\//)
  })

  it('hodnoty proměnných se escapují podle kontextu a předmět je jeden řádek', () => {
    const evil = '<img src=x onerror=alert(1)>"\'&'
    const r = renderEmail(sampleContent(), context('cs-CZ', { data: { first_name: `${evil}\r\nBcc: x@example.com` } }))
    expect(r.html).not.toContain('<img src=x')
    expect(r.html).toContain('&lt;img src=x onerror=alert(1)&gt;&quot;&#39;&amp;')
    expect(r.subject).toBe(`Novinky pro ${evil} Bcc: x@example.com`)
    expect(r.subject).not.toMatch(/[\r\n]/)
    expect(r.html).toContain('<title>Novinky pro &lt;img src=x onerror=alert(1)&gt;&quot;&#39;&amp; Bcc: x@example.com</title>')
    expect(r.text).toContain(`Dobrý den, ${evil}`)
  })

  it('text s HTML se vykreslí jako text', () => {
    const c = mutate((x) => (x.blocks[1].content['cs-CZ'][0].children[0].text = '</p><script>alert(1)</script><a href="javascript:x">'))
    const { html } = renderEmail(c, context('cs-CZ'))
    expect(html).toContain('&lt;/p&gt;&lt;script&gt;alert(1)&lt;/script&gt;&lt;a href=&quot;javascript:x&quot;&gt;')
    expect(html).not.toContain('<script>')
  })

  it('vykreslovač odmítne neplatný strom, i kdyby obešel API', () => {
    const c = mutate((x) => (x.blocks[3].href['cs-CZ'] = 'javascript:alert(1)'))
    expect(() => renderEmail(c, context('cs-CZ'))).toThrow(InvalidTemplate)
    expect(() => renderEmail(sampleContent(), context('de'))).toThrow(InvalidTemplate)
    expect(() => renderEmail(sampleContent(), context('cs-CZ', { footer: { ...context('cs-CZ').footer, unsubscribe: { label: 'x', url: 'javascript:alert(1)' } } }))).toThrow(InvalidTemplate)
  })

  it('vykreslení nic nestahuje', () => {
    const fetch = vi.spyOn(globalThis, 'fetch')
    renderEmail(sampleContent(), context('cs-CZ'))
    expect(fetch).not.toHaveBeenCalled()
  })

  it('přepis odkazů pro měření se týká jen obsahu šablony, ne patičky', () => {
    const r = renderEmail(sampleContent(), context('cs-CZ', { rewriteLink: (_h, id) => `https://forms.example.cz/v1/public/t/${id}` }))
    expect(r.html).toContain('href="https://forms.example.cz/v1/public/t/b1-1"')
    expect(r.html).toContain('href="https://forms.example.cz/v1/public/preferences?token=v1.t.u.s"')
    expect(r.html).not.toContain('www.example.com/zkusit')
  })

  it('textová verze dostane stejné přepsané adresy jako HTML a patička zůstane beze změny (M9)', () => {
    const seen: string[] = []
    const r = renderEmail(sampleContent(), context('cs-CZ', { rewriteLink: (h, id) => {
      seen.push(id)
      return h.startsWith('https://') ? `https://forms.example.cz/v1/public/t/${id}` : h
    } }))
    // Každý odkaz obsahu se přepíše jen jednou, i když je v HTML i v textu.
    expect(new Set(seen).size).toBe(seen.length)
    for (const l of r.links.filter((x) => x.href.startsWith('https://'))) {
      expect(r.text).toContain(`https://forms.example.cz/v1/public/t/${l.id}`)
      expect(r.text).not.toContain(`(${l.href})`)
    }
    expect(r.text).toContain('https://forms.example.cz/v1/public/preferences?token=v1.t.u.s')
  })

  it('bez přepisu se textová verze nemění', () => {
    const a = renderEmail(sampleContent(), context('cs-CZ'))
    const b = renderEmail(sampleContent(), context('cs-CZ', { rewriteLink: (h) => h }))
    expect(b.text).toBe(a.text)
    expect(b.html).toBe(a.html)
  })
})

// Atributy odběratele v proměnných a podmíněné bloky (ADR-283).
describe('atributy a podmíněné bloky', () => {
  const withAttr = (name: string) => mutate((c) => c.blocks[0].text['cs-CZ'].push({ type: 'var', name }))
  it('proměnná atributu jen s účelem personalizace a typem, který jde vypsat', () => {
    expect(codes(withAttr('attr.mesto'))).toEqual([])
    expect(codes(withAttr('attr.neznamy'))).toEqual(['content.blocks.0.text.cs-CZ.2.name atribut_bez_ucelu_personalizace'])
    expect(codes(withAttr('attr.vip'))).toEqual(['content.blocks.0.text.cs-CZ.2.name atribut_nejde_vypsat'])
    expect(codes(withAttr('attr.Spatny'))).toEqual(['content.blocks.0.text.cs-CZ.2.name neznama_promenna'])
    // Bez katalogu atributů (vykreslovač) se proměnná atributu neověřuje proti účelu.
    expect(codes(withAttr('attr.neznamy'), { ...OPTIONS, attributes: null })).toEqual([])
  })

  it('podmínka viditelnosti se kontroluje jazykem podmínek bez stavu před zápisem a patička ji nemá', () => {
    expect(codes(mutate((c) => (c.blocks[3].visible_if = { field: 'attr.vip', op: 'eq', value: true })))).toEqual([])
    expect(codes(mutate((c) => (c.blocks[3].visible_if = { field: 'attr.obrat', op: 'eq', value: '1' })))).toEqual(['content.blocks.3.visible_if.field condition:unknown_field'])
    expect(codes(mutate((c) => (c.blocks[3].visible_if = { field: 'attr.mesto', op: 'changed' })))).toEqual(['content.blocks.3.visible_if.op condition:operator_not_allowed'])
    expect(codes(mutate((c) => (c.blocks[5].columns[1].blocks[1].visible_if = { all: [] })))).toEqual(['content.blocks.5.columns.1.blocks.1.visible_if.all condition:empty_group'])
    expect(codes(mutate((c) => (c.blocks[6].visible_if = { field: 'attr.vip', op: 'eq', value: true })))).toEqual(['content.blocks.6.visible_if neznama_vlastnost'])
    expect(codes(mutate((c) => (c.blocks[3].visible_if = { field: 'attr.jmeno', op: 'eq', value: 'Jana' })))).toEqual(['content.blocks.3.visible_if.op condition:personal_value_filter'])
    expect(codes(mutate((c) => (c.blocks[3].visible_if = { field: 'attr.jmeno', op: 'is_not_empty' })))).toEqual([])
    expect(issueMessageKey('condition:unknown_field')).toBe('api.conditions.unknown_field')
    expect(issueMessageKey('chybi_paticka')).toBe('api.templates.chybi_paticka')
  })

  it('vykreslení vypíše atribut, vynechá blok s nesplněnou podmínkou a bez hodnot ukáže vše', () => {
    const c = mutate((x) => {
      x.blocks[0].text['cs-CZ'].push({ type: 'text', text: ' z ' }, { type: 'var', name: 'attr.mesto', fallback: 'Česka' }, { type: 'text', text: ', zájmy ' }, { type: 'var', name: 'attr.zajmy' })
      x.blocks[3].visible_if = { field: 'attr.vip', op: 'eq', value: true }
      x.blocks[5].columns[1].blocks[0].visible_if = { field: 'attr.zajmy', op: 'in', value: ['golf'] }
    })
    const fields = [...COND_FIELDS]
    const vip = renderEmail(c, context('cs-CZ', { data: { first_name: 'Jana', 'attr.mesto': 'Brno', 'attr.zajmy': ['golf', 'tenis'] }, visibility: { fields, values: { 'attr.vip': true, 'attr.zajmy': ['golf'] }, today: '2026-12-31' } }))
    expect(vip.html).toContain('z Brno, zájmy golf, tenis')
    expect(vip.html).toContain('Vyzkoušet')
    expect(vip.hiddenBlocks).toEqual([])
    expect(vip.conditionalBlocks).toEqual(['content.blocks.3', 'content.blocks.5.columns.1.blocks.0'])
    const other = renderEmail(c, context('cs-CZ', { data: { first_name: 'Petr' }, visibility: { fields, values: {}, today: '2026-12-31' } }))
    expect(other.html).toContain('z Česka')
    expect(other.html).not.toContain('Vyzkoušet')
    expect(other.html).not.toContain('icon.png')
    expect(other.text).not.toContain('Vyzkoušet')
    expect(other.links.map((l) => l.id)).not.toContain('b1-1')
    expect(other.hiddenBlocks).toEqual(['content.blocks.3', 'content.blocks.5.columns.1.blocks.0'])
    expect(other.emptyVariables).toContain('content.blocks.0.text.cs-CZ.5')
    const preview = renderEmail(c, context('cs-CZ'))
    expect(preview.html).toContain('Vyzkoušet')
    expect(preview.hiddenBlocks).toEqual([])
  })
})

describe('výběr jazykové varianty', () => {
  const c = { locales: ['cs-CZ', 'en-GB', 'en-US', 'de-DE'], default_locale: 'cs-CZ' }
  it.each([
    ['en-US', 'en-US'],
    ['en-us', 'en-US'],
    ['en', 'en-GB'],
    ['en-AU', 'en-GB'],
    ['cs', 'cs-CZ'],
    ['de-AT', 'de-DE'],
    ['pl', 'cs-CZ'],
    [null, 'cs-CZ'],
  ])('%s dostane %s', (preferred, expected) => {
    expect(chooseLocale(c, preferred)).toBe(expected)
  })
})
