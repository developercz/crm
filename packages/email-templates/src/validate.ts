import { checkCondition, DEFAULT_LIMITS, personalValueFilters, type ConditionField, type Limits } from '@crm/conditions'
import { ALIGNS, ATTRIBUTE_VARIABLE_PATTERN, COLOR_PATTERN, CONTENT_BLOCK_TYPES, FONTS, ID_PATTERN, LIMITS, LOCALE_PATTERN, PADDINGS, SPACER_SIZES, TEXT_ATTRIBUTE_TYPES, VARIABLES, type AttributeInfo, type TemplateContent } from './model.js'

// Kontrola šablony (ADR-258, ADR-259). Stejnou funkci volá API po validaci schématem kontraktu, web před uložením
// a vykreslovač před každým vykreslením, takže neplatný strom nikdy nedojde do HTML. Cesty chyb jsou stejné jako cesty
// polí API (content.blocks.0.text.cs-CZ.1.href), kód chyby je přípona klíče textu api.templates.<kód>.

export type Issue = { path: string; code: string; params?: Record<string, string | number> }

export type ValidateOptions = {
  // Jazyky, které šablona smí mít (politika template_locales a balíček povinných textů patičky). null kontrolu vypne,
  // vykreslovač ji nedělá, protože změna politiky nepůsobí zpětně.
  allowedLocales: readonly string[] | null
  // Hostitelé obrázků (politika template_image_hosts). null kontrolu vypne ze stejného důvodu.
  imageHosts: readonly string[] | null
  // Hostitelé, na které odkaz v šabloně nesmí vést: veřejný host Marketingu (odhlášení, preference a měřené
  // přesměrování doplňuje jen vykreslení a odesílání, nikdy ruční odkaz).
  blockedLinkHosts: readonly string[]
  // Nejvyšší počet bloků včetně bloků ve sloupcích (politika template_max_blocks). null bez omezení.
  maxBlocks: number | null
  // Atributy odběratele s účelem personalizace, které smí být proměnnou attr.<klíč> (ADR-283). null kontrolu vypne
  // (vykreslovač, změna účelu uloženou verzi nemění, hodnotu atributu bez účelu ale volající do vykreslení nedá).
  attributes: readonly AttributeInfo[] | null
  // Pole podmínek viditelnosti bloků (ADR-283). null kontrolu podmínky vypne ze stejného důvodu.
  // personal true u pole s osobním údajem: podmínka ho smí jen testovat na prázdnou hodnotu (ADR-282).
  conditionFields: readonly (ConditionField & { personal?: boolean })[] | null
  // Meze podmínky viditelnosti, počet uzlů podle politiky. Bez hodnoty výchozí meze jazyka podmínek.
  conditionLimits?: Limits
}

// Chyba podmínky viditelnosti nese kód jazyka podmínek s předponou condition:, text je pod api.conditions.<kód>
// společně se segmenty, aby šablona i segment ukázaly u stejné chyby stejný text.
export const CONDITION_CODE_PREFIX = 'condition:'
export const issueMessageKey = (code: string) => (code.startsWith(CONDITION_CODE_PREFIX) ? `api.conditions.${code.slice(CONDITION_CODE_PREFIX.length)}` : `api.templates.${code}`)

// Znaky, které do textu e-mailu nepatří: řídicí znaky kromě konce řádku a znaky přepisu směru textu, kterými jde
// vizuálně podvrhnout odkaz nebo odesílatele.
const FORBIDDEN_CHARS = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/
const FORBIDDEN_IN_LINE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

// Ověří odkaz. Povolené jsou jen https s hostitelem, mailto s adresou a tel s číslem (ADR-259). Vrací kód chyby nebo null.
export function checkHref(href: unknown, blockedHosts: readonly string[] = []): string | null {
  if (typeof href !== 'string' || href.length === 0 || href.length > LIMITS.url) return 'neplatny_odkaz'
  if (href !== href.trim() || /\s/.test(href) || FORBIDDEN_IN_LINE.test(href)) return 'neplatny_odkaz'
  if (href.startsWith('mailto:')) return /^mailto:[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+(?:\?(?:subject|body)=[A-Za-z0-9%._~+-]*(?:&(?:subject|body)=[A-Za-z0-9%._~+-]*)?)?$/.test(href) ? null : 'neplatny_odkaz'
  if (href.startsWith('tel:')) return /^tel:\+?[0-9][0-9().-]{2,30}$/.test(href) ? null : 'neplatny_odkaz'
  if (!href.startsWith('https://')) return 'nepovolene_schema_odkazu'
  const url = parseHttps(href)
  if (!url) return 'neplatny_odkaz'
  if (blockedHosts.includes(url.hostname)) return 'odkaz_na_vlastni_host'
  return null
}

// Adresa https bez přihlašovacích údajů a s platným hostitelem. Normalizace URL se porovná s původním začátkem, aby
// zápis typu https://a@b nebo https:/\host neprošel jinak, než jak vypadá.
function parseHttps(value: string): URL | null {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.username || url.password || !url.hostname) return null
  if (!/^[a-z0-9.-]+$/.test(url.hostname) || url.hostname.startsWith('.') || url.hostname.endsWith('.') || !url.hostname.includes('.')) return null
  // Hostitel musí být doménové jméno s písmenem v nejvyšší doméně, adresa IP v odkazu e-mailu nemá místo.
  if (!/[a-z]/.test(url.hostname.split('.').at(-1)!)) return null
  if (!value.toLowerCase().startsWith(`https://${url.host}`)) return null
  return url
}

export function checkImageSrc(src: unknown, hosts: readonly string[] | null): string | null {
  if (typeof src !== 'string' || src.length > LIMITS.url || /\s/.test(src) || FORBIDDEN_IN_LINE.test(src)) return 'neplatna_adresa_obrazku'
  if (!src.startsWith('https://')) return 'neplatna_adresa_obrazku'
  const url = parseHttps(src)
  if (!url) return 'neplatna_adresa_obrazku'
  if (hosts && !hosts.includes(url.hostname)) return 'obrazek_mimo_povolene_domeny'
  return null
}

export function validateContent(content: unknown, options: ValidateOptions, prefix = 'content'): Issue[] {
  const issues: Issue[] = []
  const add = (path: string, code: string, params?: Issue['params']) => issues.push({ path, code, ...(params ? { params } : {}) })
  if (!isObject(content)) {
    add(prefix, 'neplatna_struktura')
    return issues
  }
  const c = content as Partial<TemplateContent> & Record<string, unknown>
  for (const k of Object.keys(c)) if (!['locales', 'default_locale', 'subject', 'preheader', 'theme', 'blocks'].includes(k)) add(`${prefix}.${k}`, 'neznama_vlastnost')

  // Jazyky šablony.
  const locales: string[] = []
  if (!Array.isArray(c.locales) || c.locales.length === 0 || c.locales.length > LIMITS.locales) add(`${prefix}.locales`, 'neplatne_jazyky')
  else {
    c.locales.forEach((l, i) => {
      if (typeof l !== 'string' || !LOCALE_PATTERN.test(l)) add(`${prefix}.locales.${i}`, 'neplatny_jazyk')
      else if (locales.includes(l)) add(`${prefix}.locales.${i}`, 'jazyk_dvakrat')
      else {
        locales.push(l)
        if (options.allowedLocales && !options.allowedLocales.includes(l)) add(`${prefix}.locales.${i}`, 'jazyk_neni_povoleny', { locale: l })
      }
    })
  }
  if (typeof c.default_locale !== 'string' || !locales.includes(c.default_locale)) add(`${prefix}.default_locale`, 'vychozi_jazyk_neni_v_jazycich')

  // Hodnota po jazycích musí mít právě jazyky šablony, jinak by varianta míchala jazyky.
  const localized = (value: unknown, path: string, each: (v: unknown, p: string) => void) => {
    if (!isObject(value)) {
      add(path, 'neplatna_struktura')
      return
    }
    for (const l of locales) if (!(l in value)) add(`${path}.${l}`, 'chybi_preklad', { locale: l })
    for (const [l, v] of Object.entries(value)) {
      if (!locales.includes(l)) add(`${path}.${l}`, 'nadbytecny_jazyk', { locale: l })
      else each(v, `${path}.${l}`)
    }
  }

  const text = (v: unknown, path: string, max: number, opts: { multiline?: boolean; allowEmpty?: boolean } = {}) => {
    if (typeof v !== 'string') return add(path, 'neplatna_struktura')
    if (!opts.allowEmpty && v.trim().length === 0) return add(path, 'prazdny_text')
    if (v.length > max) return add(path, 'text_je_dlouhy', { max })
    if ((opts.multiline ? FORBIDDEN_CHARS : FORBIDDEN_IN_LINE).test(v)) add(path, 'nepovoleny_znak')
  }

  const keysOnly = (o: Record<string, unknown>, allowed: string[], path: string) => {
    for (const k of Object.keys(o)) if (!allowed.includes(k)) add(`${path}.${k}`, 'neznama_vlastnost')
  }

  const inline = (nodes: unknown, path: string, mode: 'rich' | 'plain' | 'subject') => {
    if (!Array.isArray(nodes) || nodes.length === 0) return add(path, 'prazdny_text')
    if (nodes.length > LIMITS.inlineNodes) return add(path, 'prilis_mnoho_prvku', { max: LIMITS.inlineNodes })
    nodes.forEach((n, i) => {
      const p = `${path}.${i}`
      if (!isObject(n)) return add(p, 'neplatna_struktura')
      if (n.type === 'text') {
        keysOnly(n, ['type', 'text', 'bold', 'italic'], p)
        text(n.text, `${p}.text`, mode === 'subject' ? LIMITS.subjectText : LIMITS.text, { multiline: mode === 'rich' })
        for (const mark of ['bold', 'italic'] as const) {
          if (n[mark] === undefined) continue
          if (typeof n[mark] !== 'boolean') add(`${p}.${mark}`, 'neplatna_struktura')
          else if (mode === 'subject') add(`${p}.${mark}`, 'predmet_bez_formatovani')
        }
      } else if (n.type === 'var') {
        keysOnly(n, ['type', 'name', 'fallback'], p)
        if (typeof n.name === 'string' && ATTRIBUTE_VARIABLE_PATTERN.test(n.name)) {
          // Atribut odběratele jen s účelem personalizace a typem, který jde vypsat do textu (ADR-283).
          const attr = options.attributes?.find((a) => `attr.${a.key}` === n.name)
          if (options.attributes && !attr) add(`${p}.name`, 'atribut_bez_ucelu_personalizace', { name: n.name })
          else if (attr && !TEXT_ATTRIBUTE_TYPES.includes(attr.type)) add(`${p}.name`, 'atribut_nejde_vypsat', { name: n.name })
        } else if (typeof n.name !== 'string' || !Object.hasOwn(VARIABLES, n.name)) add(`${p}.name`, 'neznama_promenna')
        if (n.fallback !== undefined) text(n.fallback, `${p}.fallback`, LIMITS.fallback)
      } else if (n.type === 'link' && mode === 'rich') {
        keysOnly(n, ['type', 'href', 'children'], p)
        const code = checkHref(n.href, options.blockedLinkHosts)
        if (code) add(`${p}.href`, code)
        inline(n.children, `${p}.children`, 'plain')
        if (Array.isArray(n.children)) n.children.forEach((ch, j) => isObject(ch) && ch.type === 'link' && add(`${p}.children.${j}`, 'neplatna_struktura'))
      } else add(`${p}.type`, 'neplatna_struktura')
    })
  }

  const rich = (blocks: unknown, path: string) => {
    if (!Array.isArray(blocks) || blocks.length === 0) return add(path, 'prazdny_text')
    if (blocks.length > LIMITS.richBlocks) return add(path, 'prilis_mnoho_prvku', { max: LIMITS.richBlocks })
    blocks.forEach((b, i) => {
      const p = `${path}.${i}`
      if (!isObject(b)) return add(p, 'neplatna_struktura')
      if (b.type === 'paragraph') {
        keysOnly(b, ['type', 'children'], p)
        inline(b.children, `${p}.children`, 'rich')
      } else if (b.type === 'list') {
        keysOnly(b, ['type', 'ordered', 'items'], p)
        if (typeof b.ordered !== 'boolean') add(`${p}.ordered`, 'neplatna_struktura')
        if (!Array.isArray(b.items) || b.items.length === 0 || b.items.length > LIMITS.listItems) add(`${p}.items`, 'neplatna_struktura')
        else b.items.forEach((item, j) => inline(item, `${p}.items.${j}`, 'rich'))
      } else add(`${p}.type`, 'neplatna_struktura')
    })
  }

  const color = (v: unknown, path: string) => {
    if (typeof v !== 'string' || !COLOR_PATTERN.test(v)) add(path, 'neplatna_barva')
  }
  const oneOf = (v: unknown, values: readonly unknown[], path: string) => {
    if (!values.includes(v)) add(path, 'neplatna_hodnota')
  }

  // Předmět a úvodní text.
  localized(c.subject, `${prefix}.subject`, (v, p) => inline(v, p, 'subject'))
  localized(c.preheader, `${prefix}.preheader`, (v, p) => text(v, p, LIMITS.preheader, { allowEmpty: true }))

  const theme: unknown = c.theme
  if (!isObject(theme)) add(`${prefix}.theme`, 'neplatna_struktura')
  else {
    keysOnly(theme, ['font', 'text_color', 'background', 'content_background', 'link_color'], `${prefix}.theme`)
    oneOf(theme.font, FONTS, `${prefix}.theme.font`)
    for (const k of ['text_color', 'background', 'content_background', 'link_color']) color(theme[k], `${prefix}.theme.${k}`)
  }

  // Bloky. Id jsou jedinečná v celé šabloně, aby na ně šly navázat cesty chyb, editor i měření odkazů.
  const ids = new Set<string>()
  let count = 0
  const box = (b: Record<string, unknown>, path: string, conditional = true) => {
    if (typeof b.id !== 'string' || !ID_PATTERN.test(b.id)) add(`${path}.id`, 'neplatne_id')
    else if (ids.has(b.id)) add(`${path}.id`, 'id_dvakrat')
    else ids.add(b.id)
    if (b.background !== undefined) color(b.background, `${path}.background`)
    if (b.padding !== undefined) oneOf(b.padding, PADDINGS, `${path}.padding`)
    if (conditional) visibleIf(b, path)
  }
  // Podmínka viditelnosti bez stavu před zápisem (ADR-282, ADR-283).
  const visibleIf = (b: Record<string, unknown>, path: string) => {
    if (b.visible_if === undefined || options.conditionFields === null) return
    const errors = checkCondition(b.visible_if, options.conditionFields, options.conditionLimits ?? DEFAULT_LIMITS, `${path}.visible_if`, { previous: false })
    for (const e of errors.length ? errors : personalValueFilters(b.visible_if, options.conditionFields, `${path}.visible_if`)) {
      add(e.path, `${CONDITION_CODE_PREFIX}${e.code}`, e.params ? Object.fromEntries(Object.entries(e.params).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : v])) : undefined)
    }
  }
  const BOX = ['id', 'type', 'background', 'padding', 'visible_if']

  const contentBlock = (b: Record<string, unknown>, path: string) => {
    count++
    box(b, path)
    switch (b.type) {
      case 'heading':
        keysOnly(b, [...BOX, 'level', 'align', 'text'], path)
        oneOf(b.level, [1, 2, 3], `${path}.level`)
        oneOf(b.align, ALIGNS, `${path}.align`)
        localized(b.text, `${path}.text`, (v, p) => inline(v, p, 'plain'))
        break
      case 'text':
        keysOnly(b, [...BOX, 'align', 'content'], path)
        oneOf(b.align, ALIGNS, `${path}.align`)
        localized(b.content, `${path}.content`, rich)
        break
      case 'image': {
        keysOnly(b, [...BOX, 'src', 'alt', 'width', 'align', 'href'], path)
        const code = checkImageSrc(b.src, options.imageHosts)
        if (code) add(`${path}.src`, code)
        localized(b.alt, `${path}.alt`, (v, p) => text(v, p, LIMITS.alt, { allowEmpty: true }))
        if (typeof b.width !== 'number' || !Number.isInteger(b.width) || b.width < LIMITS.imageWidthMin || b.width > LIMITS.imageWidthMax) add(`${path}.width`, 'neplatna_sirka', { min: LIMITS.imageWidthMin, max: LIMITS.imageWidthMax })
        oneOf(b.align, ALIGNS, `${path}.align`)
        if (b.href !== undefined) {
          const hc = checkHref(b.href, options.blockedLinkHosts)
          if (hc) add(`${path}.href`, hc)
        }
        break
      }
      case 'button':
        keysOnly(b, [...BOX, 'label', 'href', 'align', 'color', 'text_color'], path)
        localized(b.label, `${path}.label`, (v, p) => text(v, p, LIMITS.buttonLabel))
        localized(b.href, `${path}.href`, (v, p) => {
          const hc = checkHref(v, options.blockedLinkHosts)
          if (hc) add(p, hc)
        })
        oneOf(b.align, ALIGNS, `${path}.align`)
        color(b.color, `${path}.color`)
        color(b.text_color, `${path}.text_color`)
        break
      case 'divider':
        keysOnly(b, [...BOX, 'color'], path)
        color(b.color, `${path}.color`)
        break
      case 'spacer':
        keysOnly(b, ['id', 'type', 'size', 'visible_if'], path)
        if (b.background !== undefined || b.padding !== undefined) add(path, 'neplatna_struktura')
        oneOf(b.size, SPACER_SIZES, `${path}.size`)
        break
      default:
        add(`${path}.type`, 'neznamy_blok')
    }
  }

  if (!Array.isArray(c.blocks)) add(`${prefix}.blocks`, 'neplatna_struktura')
  else {
    if (c.blocks.length > LIMITS.rootBlocks) add(`${prefix}.blocks`, 'prilis_mnoho_prvku', { max: LIMITS.rootBlocks })
    const footers: number[] = []
    c.blocks.forEach((b, i) => {
      const path = `${prefix}.blocks.${i}`
      if (!isObject(b)) return add(path, 'neplatna_struktura')
      if (b.type === 'footer') {
        count++
        footers.push(i)
        box(b, path, false)
        keysOnly(b, ['id', 'type', 'background', 'padding', 'note'], path)
        if (b.note !== undefined) localized(b.note, `${path}.note`, rich)
      } else if (b.type === 'columns') {
        count++
        box(b, path)
        keysOnly(b, [...BOX, 'columns'], path)
        if (!Array.isArray(b.columns) || b.columns.length < 2 || b.columns.length > 3) add(`${path}.columns`, 'neplatny_pocet_sloupcu')
        else
          b.columns.forEach((col, j) => {
            const cp = `${path}.columns.${j}`
            if (!isObject(col)) return add(cp, 'neplatna_struktura')
            keysOnly(col, ['id', 'blocks'], cp)
            if (typeof col.id !== 'string' || !ID_PATTERN.test(col.id)) add(`${cp}.id`, 'neplatne_id')
            else if (ids.has(col.id)) add(`${cp}.id`, 'id_dvakrat')
            else ids.add(col.id)
            if (!Array.isArray(col.blocks) || col.blocks.length > LIMITS.columnBlocks) return add(`${cp}.blocks`, 'prilis_mnoho_prvku', { max: LIMITS.columnBlocks })
            col.blocks.forEach((inner, k) => {
              const ip = `${cp}.blocks.${k}`
              if (!isObject(inner)) return add(ip, 'neplatna_struktura')
              if (!(CONTENT_BLOCK_TYPES as readonly unknown[]).includes(inner.type)) return add(`${ip}.type`, 'blok_nepatri_do_sloupce')
              contentBlock(inner, ip)
            })
          })
      } else contentBlock(b, path)
    })
    // Povinné prvky obchodního sdělení: patička právě jednou a jako poslední blok (ADR-227 bod 6, ADR-260).
    if (footers.length === 0) add(`${prefix}.blocks`, 'chybi_paticka')
    else if (footers.length > 1) add(`${prefix}.blocks.${footers[1]}`, 'paticka_dvakrat')
    else if (footers[0] !== c.blocks.length - 1) add(`${prefix}.blocks.${footers[0]}`, 'paticka_neni_posledni')
  }
  if (options.maxBlocks !== null && count > options.maxBlocks) add(`${prefix}.blocks`, 'prilis_mnoho_bloku', { max: options.maxBlocks })
  return issues
}
