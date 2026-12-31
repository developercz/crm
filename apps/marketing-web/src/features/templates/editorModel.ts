import { DEFAULT_THEME, issueMessageKey, validateContent, type AttributeInfo, type Block, type ContentBlock, type Issue, type Localized, type TemplateContent } from '@crm/email-templates'
import type { ConditionField, Limits } from '@crm/conditions'

// Pravidla editoru šablon (ADR-258, ADR-264). Úpravy stromu jsou čisté funkce nad TemplateContent, kontrola je stejná
// funkce z @crm/email-templates jako v API, takže chyby mají stejné cesty jako odpověď 422.

export type BlockType = ContentBlock['type'] | 'columns'
export const ADDABLE: BlockType[] = ['heading', 'text', 'image', 'button', 'divider', 'spacer', 'columns']

let seq = 0
export const newId = (taken: Set<string>): string => {
  for (;;) {
    const id = `b${Date.now().toString(36).slice(-4)}${(seq++).toString(36)}`
    if (!taken.has(id)) return id
  }
}

export function allIds(content: TemplateContent): Set<string> {
  const ids = new Set<string>()
  for (const b of content.blocks) {
    ids.add(b.id)
    if (b.type === 'columns') for (const c of b.columns) {
      ids.add(c.id)
      for (const inner of c.blocks) ids.add(inner.id)
    }
  }
  return ids
}

const each = <T>(locales: string[], value: (l: string) => T): Localized<T> => Object.fromEntries(locales.map((l) => [l, value(l)]))

// Nový blok s texty ve všech jazycích šablony. Text výchozího jazyka je ukázka z katalogu textů, ostatní jazyky zůstávají
// prázdné, aby kontrola chybějící překlad ohlásila a e-mail nemíchal jazyky.
export function createBlock(type: BlockType, content: TemplateContent, sample: (key: string) => string): Block {
  const taken = allIds(content)
  const id = newId(taken)
  taken.add(id)
  const L = content.locales
  const text = (key: string) => (l: string) => (l === content.default_locale ? sample(key) : '')
  const isDefault = (l: string) => l === content.default_locale
  switch (type) {
    case 'heading':
      return { id, type, level: 2, align: 'left', text: each(L, (l) => (isDefault(l) ? [{ type: 'text', text: sample('web.templates.sample_heading') }] : [])) }
    case 'text':
      return { id, type, align: 'left', content: each(L, (l) => (isDefault(l) ? [{ type: 'paragraph', children: [{ type: 'text', text: sample('web.templates.sample_text') }] }] : [])) }
    case 'image':
      return { id, type, src: '', alt: each(L, () => ''), width: 552, align: 'center' }
    case 'button':
      return { id, type, label: each(L, text('web.templates.sample_button')), href: each(L, () => 'https://'), align: 'center', color: '#0b5d4b', text_color: '#ffffff' }
    case 'divider':
      return { id, type, color: '#c9cfdb' }
    case 'spacer':
      return { id, type, size: 'medium' }
    case 'columns': {
      const a = newId(taken)
      taken.add(a)
      const b = newId(taken)
      return { id, type, columns: [{ id: a, blocks: [] }, { id: b, blocks: [] }] }
    }
  }
}

export function newContent(locale: string, sample: (key: string) => string): TemplateContent {
  const base: TemplateContent = { locales: [locale], default_locale: locale, subject: { [locale]: [{ type: 'text', text: sample('web.templates.sample_subject') }] }, preheader: { [locale]: '' }, theme: { ...DEFAULT_THEME }, blocks: [{ id: 'footer', type: 'footer' }] }
  const withHeading = insertBlock(base, createBlock('heading', base, sample))
  return insertBlock(withHeading, createBlock('text', withHeading, sample))
}

// Nový blok jde vždy před patičku, která zůstává poslední.
export function insertBlock(content: TemplateContent, block: Block): TemplateContent {
  const blocks = [...content.blocks]
  const footer = blocks.findIndex((b) => b.type === 'footer')
  blocks.splice(footer < 0 ? blocks.length : footer, 0, block)
  return { ...content, blocks }
}

export function findBlock(content: TemplateContent, id: string): Block | null {
  for (const b of content.blocks) {
    if (b.id === id) return b
    if (b.type === 'columns') for (const c of b.columns) for (const inner of c.blocks) if (inner.id === id) return inner
  }
  return null
}

export function updateBlock(content: TemplateContent, id: string, fn: (b: Block) => Block): TemplateContent {
  return {
    ...content,
    blocks: content.blocks.map((b) => {
      if (b.id === id) return fn(b)
      if (b.type !== 'columns') return b
      return { ...b, columns: b.columns.map((c) => ({ ...c, blocks: c.blocks.map((inner) => (inner.id === id ? (fn(inner) as ContentBlock) : inner)) })) }
    }),
  }
}

export function removeBlock(content: TemplateContent, id: string): TemplateContent {
  return {
    ...content,
    blocks: content.blocks.filter((b) => b.id !== id || b.type === 'footer').map((b) => (b.type === 'columns' ? { ...b, columns: b.columns.map((c) => ({ ...c, blocks: c.blocks.filter((x) => x.id !== id) })) } : b)),
  }
}

// Posun v rámci seznamu, ve kterém blok je (kořen nebo sloupec). Patička se neposouvá a nic se za ni nedostane.
export function moveBlock(content: TemplateContent, id: string, delta: -1 | 1): TemplateContent {
  const move = <T extends { id: string; type?: string }>(list: T[]): T[] | null => {
    const i = list.findIndex((b) => b.id === id)
    if (i < 0) return null
    const j = i + delta
    if (j < 0 || j >= list.length || list[j]!.type === 'footer' || list[i]!.type === 'footer') return list
    const out = [...list]
    ;[out[i], out[j]] = [out[j]!, out[i]!]
    return out
  }
  const root = move(content.blocks)
  if (root) return { ...content, blocks: root }
  return { ...content, blocks: content.blocks.map((b) => (b.type === 'columns' ? { ...b, columns: b.columns.map((c) => ({ ...c, blocks: move(c.blocks) ?? c.blocks })) } : b)) }
}

// Nové pořadí kořenových bloků po přetažení. Patička zůstane poslední, ať ji uživatel přetáhne kamkoli.
export function reorderRoot(content: TemplateContent, ids: string[]): TemplateContent {
  const byId = new Map(content.blocks.map((b) => [b.id, b]))
  const ordered = ids.map((i) => byId.get(i)!).filter(Boolean)
  return { ...content, blocks: [...ordered.filter((b) => b.type !== 'footer'), ...ordered.filter((b) => b.type === 'footer')] }
}

export function addToColumn(content: TemplateContent, columnsId: string, columnIndex: number, block: ContentBlock): TemplateContent {
  return updateBlock(content, columnsId, (b) => (b.type === 'columns' ? { ...b, columns: b.columns.map((c, i) => (i === columnIndex ? { ...c, blocks: [...c.blocks, block] } : c)) } : b))
}

// Přidání a odebrání jazyka mění všechny texty šablony. Nový jazyk dostane prázdné texty.
function mapLocalized(content: TemplateContent, fn: (m: Localized<unknown>) => Localized<unknown>): TemplateContent {
  const block = <B extends Block>(b: B): B => {
    const out: Record<string, unknown> = { ...b }
    for (const k of ['text', 'content', 'alt', 'label', 'href', 'note'] as const) {
      const v = out[k]
      if (v && typeof v === 'object' && !Array.isArray(v) && !(b.type === 'image' && k === 'href')) out[k] = fn(v as Localized<unknown>)
    }
    if (b.type === 'columns') out.columns = b.columns.map((c) => ({ ...c, blocks: c.blocks.map(block) }))
    return out as B
  }
  return { ...content, subject: fn(content.subject) as TemplateContent['subject'], preheader: fn(content.preheader) as TemplateContent['preheader'], blocks: content.blocks.map(block) }
}

const EMPTY: Record<string, unknown> = { text: [], content: [], alt: '', label: '', href: 'https://', note: [] }

export function addLocale(content: TemplateContent, locale: string): TemplateContent {
  if (content.locales.includes(locale)) return content
  const withLocale = { ...content, locales: [...content.locales, locale] }
  const block = <B extends Block>(b: B): B => {
    const out: Record<string, unknown> = { ...b }
    for (const k of Object.keys(EMPTY)) {
      const v = out[k]
      if (v && typeof v === 'object' && !Array.isArray(v) && !(b.type === 'image' && k === 'href')) out[k] = { ...(v as object), [locale]: EMPTY[k] }
    }
    if (b.type === 'columns') out.columns = b.columns.map((c) => ({ ...c, blocks: c.blocks.map(block) }))
    return out as B
  }
  return { ...withLocale, subject: { ...content.subject, [locale]: [] }, preheader: { ...content.preheader, [locale]: '' }, blocks: content.blocks.map(block) }
}

export function removeLocale(content: TemplateContent, locale: string): TemplateContent {
  if (content.locales.length <= 1 || locale === content.default_locale) return content
  const stripped = mapLocalized(content, (m) => Object.fromEntries(Object.entries(m).filter(([l]) => l !== locale)))
  return { ...stripped, locales: content.locales.filter((l) => l !== locale) }
}

// Chyby podle bloku: cesta content.blocks.<i>[.columns.<j>.blocks.<k>] určí blok, ostatní chyby jsou chyby šablony.
export function errorsByBlock(content: TemplateContent, errors: { field: string; message: string }[]): { blocks: Map<string, string[]>; general: { field: string; message: string }[] } {
  const blocks = new Map<string, string[]>()
  const general: { field: string; message: string }[] = []
  for (const e of errors) {
    const m = /^content\.blocks\.(\d+)(?:\.columns\.(\d+)\.blocks\.(\d+))?/.exec(e.field)
    const root = m ? content.blocks[Number(m[1])] : undefined
    let id = root?.id
    if (m?.[2] !== undefined && root?.type === 'columns') id = root.columns[Number(m[2])]?.blocks[Number(m[3])]?.id ?? root.id
    if (id) blocks.set(id, [...(blocks.get(id) ?? []), e.message])
    else general.push(e)
  }
  return { blocks, general }
}

// Atributy s účelem personalizace a pole podmínek zobrazení bloků z GET /v1/template-attributes (ADR-283). null kontrolu
// vypne, dokud se seznam nenačte, API ji při uložení udělá vždy.
export type CheckOptions = { allowedLocales: string[] | null; imageHosts: string[] | null; maxBlocks: number | null; attributes: AttributeInfo[] | null; conditionFields: (ConditionField & { personal: boolean })[] | null; conditionLimits?: Limits }

export function check(content: TemplateContent, opts: CheckOptions, t: (key: string, params?: Record<string, string | number>) => string): { field: string; message: string }[] {
  return validateContent(content, { ...opts, blockedLinkHosts: [] }).map((i: Issue) => ({ field: i.path, message: t(issueMessageKey(i.code), i.params) }))
}
