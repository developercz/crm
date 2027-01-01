import { evaluate, type Condition, type ConditionField, type RecordValues } from '@crm/conditions'
import { VARIABLES, type Block, type ContentBlock, type Inline, type Padding, type PlainInline, type RichText, type TemplateContent, type Theme, type VarNode } from './model.js'
import { checkHref, validateContent } from './validate.js'

// Vykreslení šablony do HTML e-mailu a textové verze (ADR-259, ADR-261). HTML skládá jen vykreslovač z vlastních značek
// a vložených stylů z ověřených hodnot (barvy, zarovnání, šířky). Každý text i proměnná se escapuje pro HTML, proměnné
// smí jen do textu, nikdy do adresy odkazu nebo obrázku. Bez prvku style a bez skriptů, sloupce se na mobilu skládají
// pod sebe bez media queries (fluidní hybridní rozložení), takže náhled projde i přísnou CSP webu. Vykreslení nic
// nestahuje: obrázek má šířku z bloku a výška se dopočítá v klientu pošty.

// Hodnoty proměnných příjemce. Pevné proměnné pod svým názvem, atributy pod attr.<klíč> (ADR-283). Číslo a datum atributu
// formátuje volající podle jazyka varianty a pásma, vykreslovač vypíše text, seznam spojí a Date formátuje přes formatDate.
export type RecipientData = Partial<Record<string, string | Date | string[] | null>>

export type FooterContext = {
  // Označení obchodního sdělení a identifikace odesílatele už přeložené do jazyka varianty (ADR-227 bod 6).
  notice: string
  identity: string[]
  unsubscribe: { label: string; url: string }
  preferences: { label: string; url: string }
}

export type RenderContext = {
  locale: string
  data: RecipientData
  // Formát data podle jazyka varianty a pásma příjemce (ADR-180). Dodává volající, balíček nevolá Intl sám.
  formatDate(value: Date): string
  footer: FooterContext
  // Přepis odkazu z obsahu šablony při odesílání, například měřené přesměrování se souhlasem (ADR-227 bod 5, M9).
  // Šablona měřicí odkazy ani pixel nikdy nenese. Odkazy patičky se nepřepisují.
  rewriteLink?(href: string, linkId: string): string
  // Hodnoty pro podmínky viditelnosti bloků (ADR-283). Bez nich se vykreslí všechny bloky a výsledek je vyjmenuje
  // v conditionalBlocks, například náhled s ukázkovými daty. S nimi se blok s nesplněnou podmínkou vynechá.
  visibility?: { fields: readonly ConditionField[]; values: RecordValues; today: string }
}

export type RenderedEmail = {
  subject: string
  preheader: string
  html: string
  text: string
  // Odkazy z obsahu šablony s id pro měření (blok, pořadí). Bez odkazů patičky.
  links: { id: string; href: string }[]
  // Cesty proměnných bez hodnoty a bez výchozí hodnoty, které se vykreslily prázdné.
  emptyVariables: string[]
  // Cesty bloků s podmínkou viditelnosti a z nich cesty vynechaných bloků.
  conditionalBlocks: string[]
  hiddenBlocks: string[]
}

export class InvalidTemplate extends Error {
  constructor(readonly issues: { path: string; code: string }[]) {
    super(`Neplatná šablona: ${issues.map((i) => `${i.path} ${i.code}`).join(', ')}`)
  }
}

export const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')

const FONT: Record<Theme['font'], string> = { sans: 'Arial,Helvetica,sans-serif', serif: 'Georgia,Times New Roman,serif' }
const PAD: Record<Padding, string> = { none: '0', small: '8px 24px', medium: '16px 24px', large: '32px 24px' }
// Ve sloupci je vodorovné odsazení poloviční, aby obsah úzkého sloupce neztratil místo.
const PAD_COLUMN: Record<Padding, string> = { none: '0', small: '8px 12px', medium: '16px 12px', large: '32px 12px' }
const SPACER = { small: 8, medium: 16, large: 32 } as const
const HEADING = { 1: { size: 28, margin: 0 }, 2: { size: 22, margin: 0 }, 3: { size: 18, margin: 0 } } as const
const WIDTH = 600
const INNER = WIDTH - 48

const style = (rules: Record<string, string | number>) =>
  Object.entries(rules)
    .map(([k, v]) => `${k}:${v}`)
    .join(';')

// Odstraní řídicí znaky z řádku hlavičky (předmět), aby hodnota proměnné nevložila další hlavičku.
const oneLine = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim()

export function renderEmail(content: TemplateContent, ctx: RenderContext): RenderedEmail {
  const issues = validateContent(content, { allowedLocales: null, imageHosts: null, blockedLinkHosts: [], maxBlocks: null, attributes: null, conditionFields: null })
  if (issues.length) throw new InvalidTemplate(issues)
  if (!content.locales.includes(ctx.locale)) throw new InvalidTemplate([{ path: 'locale', code: 'jazyk_neni_v_sablone' }])
  for (const [path, url] of [['footer.unsubscribe', ctx.footer.unsubscribe.url], ['footer.preferences', ctx.footer.preferences.url]] as const) {
    if (!url.startsWith('https://') || checkHref(url)) throw new InvalidTemplate([{ path, code: 'neplatny_odkaz' }])
  }
  const L = ctx.locale
  const theme = content.theme
  const font = FONT[theme.font]
  const links: RenderedEmail['links'] = []
  const emptyVariables: string[] = []

  const conditionalBlocks: string[] = []
  const hiddenBlocks: string[] = []
  // Viditelnost bloku podle podmínky. Bez hodnot příjemce se vykreslí, aby náhled ukázal celý obsah.
  const visible = (b: { visible_if?: Condition }, path: string): boolean => {
    if (!b.visible_if) return true
    conditionalBlocks.push(path)
    if (!ctx.visibility) return true
    const shown = evaluate(b.visible_if, ctx.visibility.fields, ctx.visibility.values, null, { today: ctx.visibility.today })
    if (!shown) hiddenBlocks.push(path)
    return shown
  }

  const value = (node: Pick<VarNode, 'name' | 'fallback'>, path: string): string => {
    const raw = ctx.data[node.name]
    const fixed = Object.hasOwn(VARIABLES, node.name) ? VARIABLES[node.name as keyof typeof VARIABLES] : null
    let v = ''
    if (raw instanceof Date) v = ctx.formatDate(raw)
    else if (Array.isArray(raw)) v = raw.map((x) => String(x).trim()).filter(Boolean).join(', ')
    else if (typeof raw === 'string' && raw.trim()) {
      if (fixed?.type !== 'date') v = raw.trim()
      else if (!Number.isNaN(Date.parse(raw))) v = ctx.formatDate(new Date(raw))
    }
    if (!v) {
      if (node.fallback !== undefined) return node.fallback
      if (!emptyVariables.includes(path)) emptyVariables.push(path)
    }
    return v
  }

  // Přepsané adresy podle id odkazu. Textová verze vezme tutéž adresu jako HTML, odkaz se přepíše jen jednou.
  const rewritten = new Map<string, string>()
  const linkHref = (href: string, id: string) => {
    links.push({ id, href })
    const out = ctx.rewriteLink ? ctx.rewriteLink(href, id) : href
    rewritten.set(id, out)
    return out
  }
  const shownHref = (href: string, id: string) => rewritten.get(id) ?? href

  // Vnitřek textu pro HTML. Konec řádku v textu je <br>.
  const inlineHtml = (nodes: Inline[], path: string, blockId: string, counter: { n: number }, linkColor: string): string =>
    nodes
      .map((n, i) => {
        const p = `${path}.${i}`
        if (n.type === 'var') return escapeHtml(value(n, p))
        if (n.type === 'link') {
          const id = `${blockId}-${++counter.n}`
          return `<a href="${escapeHtml(linkHref(n.href, id))}" style="${style({ color: linkColor, 'text-decoration': 'underline' })}">${inlineHtml(n.children, `${p}.children`, blockId, counter, linkColor)}</a>`
        }
        let s = escapeHtml(n.text).replace(/\n/g, '<br>')
        if (n.italic) s = `<em>${s}</em>`
        if (n.bold) s = `<strong>${s}</strong>`
        return s
      })
      .join('')

  // Id odkazů v textu se počítají stejně jako v HTML (blok a pořadí), aby text dostal stejnou přepsanou adresu.
  const inlineText = (nodes: Inline[], path: string, blockId: string, counter: { n: number }): string =>
    nodes
      .map((n, i) => {
        const p = `${path}.${i}`
        if (n.type === 'var') return value(n, p)
        if (n.type === 'link') {
          const href = shownHref(n.href, `${blockId}-${++counter.n}`)
          const label = inlineText(n.children, `${p}.children`, blockId, counter)
          if (href === n.href && (label === n.href || `mailto:${label}` === n.href || `tel:${label}` === n.href)) return label
          return `${label} (${href})`
        }
        return n.text
      })
      .join('')

  const richHtml = (rich: RichText, path: string, blockId: string, opts: { size: number; color: string; align: string; linkColor: string }) => {
    const counter = { n: 0 }
    const base = { 'font-family': font, 'font-size': `${opts.size}px`, 'line-height': '1.5', color: opts.color, 'text-align': opts.align }
    return rich
      .map((b, i) => {
        const margin = i === rich.length - 1 ? '0' : `0 0 ${opts.size}px`
        if (b.type === 'paragraph') return `<p style="${style({ margin, ...base })}">${inlineHtml(b.children, `${path}.${i}.children`, blockId, counter, opts.linkColor)}</p>`
        const tag = b.ordered ? 'ol' : 'ul'
        const items = b.items.map((item, j) => `<li style="${style({ margin: '0 0 4px' })}">${inlineHtml(item, `${path}.${i}.items.${j}`, blockId, counter, opts.linkColor)}</li>`).join('')
        return `<${tag} style="${style({ margin, padding: '0 0 0 24px', ...base })}">${items}</${tag}>`
      })
      .join('')
  }

  const richText = (rich: RichText, path: string, blockId: string) => {
    const counter = { n: 0 }
    return rich
      .map((b, i) => {
        if (b.type === 'paragraph') return inlineText(b.children, `${path}.${i}.children`, blockId, counter)
        return b.items.map((item, j) => `${b.ordered ? `${j + 1}.` : '-'} ${inlineText(item, `${path}.${i}.items.${j}`, blockId, counter)}`).join('\n')
      })
      .join('\n\n')
  }

  // Obsah jednoho bloku jako buňka tabulky a jako text.
  const contentHtml = (b: ContentBlock, path: string, width: number): string => {
    switch (b.type) {
      case 'heading': {
        const h = HEADING[b.level]
        return `<h${b.level} style="${style({ margin: h.margin, 'font-family': font, 'font-size': `${h.size}px`, 'line-height': '1.25', 'font-weight': 'bold', color: theme.text_color, 'text-align': b.align })}">${inlineHtml(b.text[L]!, `${path}.text.${L}`, b.id, { n: 0 }, theme.link_color)}</h${b.level}>`
      }
      case 'text':
        return richHtml(b.content[L]!, `${path}.content.${L}`, b.id, { size: 16, color: theme.text_color, align: b.align, linkColor: theme.link_color })
      case 'image': {
        const w = Math.min(b.width, width)
        const img = `<img src="${escapeHtml(b.src)}" alt="${escapeHtml(b.alt[L]!)}" width="${w}" style="${style({ display: 'block', width: '100%', 'max-width': `${w}px`, height: 'auto', border: '0', margin: b.align === 'center' ? '0 auto' : b.align === 'right' ? '0 0 0 auto' : '0' })}">`
        return b.href ? `<a href="${escapeHtml(linkHref(b.href, `${b.id}-1`))}">${img}</a>` : img
      }
      case 'button': {
        const radius = '6px'
        const a = `<a href="${escapeHtml(linkHref(b.href[L]!, `${b.id}-1`))}" style="${style({ display: 'inline-block', padding: '12px 24px', 'font-family': font, 'font-size': '16px', 'font-weight': 'bold', 'line-height': '1.25', color: b.text_color, 'text-decoration': 'none', 'border-radius': radius })}">${escapeHtml(b.label[L]!)}</a>`
        return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" align="${b.align}" style="${style({ margin: b.align === 'center' ? '0 auto' : '0' })}"><tr><td style="${style({ 'border-radius': radius, 'background-color': b.color })}">${a}</td></tr></table>`
      }
      case 'divider':
        return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="${style({ 'border-top': `1px solid ${b.color}`, 'font-size': '0', 'line-height': '0' })}">&nbsp;</td></tr></table>`
      case 'spacer':
        return `<div style="${style({ height: `${SPACER[b.size]}px`, 'font-size': '0', 'line-height': '0' })}">&nbsp;</div>`
    }
  }

  const contentText = (b: ContentBlock, path: string): string => {
    switch (b.type) {
      case 'heading':
        return inlineText(b.text[L]!, `${path}.text.${L}`, b.id, { n: 0 })
      case 'text':
        return richText(b.content[L]!, `${path}.content.${L}`, b.id)
      case 'image': {
        const alt = b.alt[L]!.trim()
        const href = b.href ? shownHref(b.href, `${b.id}-1`) : null
        if (!alt) return href ?? ''
        return href ? `[${alt}] (${href})` : `[${alt}]`
      }
      case 'button':
        return `${b.label[L]}: ${shownHref(b.href[L]!, `${b.id}-1`)}`
      case 'divider':
        return '----------'
      case 'spacer':
        return ''
    }
  }

  const cell = (b: { background?: string; padding?: Padding; type: string }, inner: string, align = 'left', pads = PAD, fallback: Padding = 'medium') => {
    const padding = b.type === 'spacer' ? '0' : pads[b.padding ?? fallback]
    return `<tr><td align="${align}" style="${style({ padding, ...(b.background ? { 'background-color': b.background } : {}) })}">${inner}</td></tr>`
  }

  const alignOf = (b: ContentBlock) => ('align' in b ? b.align : 'left')

  const columnsHtml = (b: Extract<Block, { type: 'columns' }>, path: string) => {
    const colWidth = Math.floor(INNER / b.columns.length)
    const cols = b.columns
      .map((col, j) => {
        const rows = col.blocks
          .map((inner, k) => (visible(inner, `${path}.columns.${j}.blocks.${k}`) ? cell(inner, contentHtml(inner, `${path}.columns.${j}.blocks.${k}`, colWidth - 24), alignOf(inner), PAD_COLUMN, 'small') : ''))
          .join('')
        return `<div style="${style({ display: 'inline-block', width: '100%', 'max-width': `${colWidth}px`, 'vertical-align': 'top', 'font-size': '16px', 'text-align': 'left' })}"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${rows}</table></div>`
      })
      .join('')
    return `<div style="${style({ 'font-size': '0', 'text-align': 'center' })}">${cols}</div>`
  }

  const htmlRows: string[] = []
  const textParts: string[] = []
  content.blocks.forEach((b, i) => {
    const path = `content.blocks.${i}`
    if (b.type !== 'footer' && !visible(b, path)) return
    if (b.type === 'columns') {
      // Viditelnost vnitřních bloků vyhodnotí columnsHtml, textová verze vezme jen viditelné.
      const before = hiddenBlocks.length
      htmlRows.push(cell(b, columnsHtml(b, path), 'center'))
      const hidden = new Set(hiddenBlocks.slice(before))
      b.columns.forEach((col, j) => col.blocks.forEach((inner, k) => {
        const p = `${path}.columns.${j}.blocks.${k}`
        if (!hidden.has(p)) textParts.push(contentText(inner, p))
      }))
    } else if (b.type === 'footer') {
      const small = { 'font-family': font, 'font-size': '13px', 'line-height': '1.5', color: theme.text_color }
      const f = ctx.footer
      const note = b.note ? richHtml(b.note[L]!, `${path}.note.${L}`, b.id, { size: 13, color: theme.text_color, align: 'left', linkColor: theme.link_color }) : ''
      const lines = [f.notice, ...f.identity].map(escapeHtml).join('<br>')
      const footerLink = (l: { label: string; url: string }) => `<a href="${escapeHtml(l.url)}" style="${style({ color: theme.link_color, 'text-decoration': 'underline' })}">${escapeHtml(l.label)}</a>`
      const inner = `${note ? `${note}<div style="${style({ height: '12px', 'font-size': '0', 'line-height': '0' })}">&nbsp;</div>` : ''}<p style="${style({ margin: '0 0 12px', ...small })}">${lines}</p><p style="${style({ margin: '0', ...small })}">${footerLink(f.preferences)} &middot; ${footerLink(f.unsubscribe)}</p>`
      htmlRows.push(cell({ ...b, padding: b.padding ?? 'large' }, inner))
      textParts.push(['----------', ...(b.note ? [richText(b.note[L]!, `${path}.note.${L}`, b.id)] : []), [f.notice, ...f.identity].join('\n'), `${f.preferences.label}: ${f.preferences.url}`, `${f.unsubscribe.label}: ${f.unsubscribe.url}`].join('\n\n'))
    } else {
      htmlRows.push(cell(b, contentHtml(b, path, INNER), alignOf(b)))
      textParts.push(contentText(b, path))
    }
  })

  const subject = oneLine(inlineText(content.subject[L] as PlainInline[], `content.subject.${L}`, 'subject', { n: 0 }))
  const preheader = oneLine(content.preheader[L]!)
  const html = [
    '<!doctype html>',
    `<html lang="${escapeHtml(L)}" dir="ltr">`,
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="x-apple-disable-message-reformatting">',
    '<meta name="color-scheme" content="light">',
    `<title>${escapeHtml(subject)}</title>`,
    '</head>',
    `<body style="${style({ margin: '0', padding: '0', 'background-color': theme.background })}">`,
    preheader ? `<div style="${style({ display: 'none', 'max-height': '0', overflow: 'hidden', 'mso-hide': 'all' })}">${escapeHtml(preheader)}</div>` : '',
    `<div role="article" aria-roledescription="email" aria-label="${escapeHtml(subject)}" lang="${escapeHtml(L)}">`,
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="${style({ 'background-color': theme.background })}"><tr><td align="center" style="${style({ padding: '24px 12px' })}">`,
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="${style({ 'max-width': `${WIDTH}px`, 'background-color': theme.content_background })}">`,
    ...htmlRows,
    '</table>',
    '</td></tr></table>',
    '</div>',
    '</body>',
    '</html>',
    '',
  ]
    .filter((l) => l !== '')
    .join('\n')
  const text = `${textParts.filter((t) => t.trim()).join('\n\n')}\n`
  return { subject, preheader, html: `${html}\n`, text, links, emptyVariables, conditionalBlocks, hiddenBlocks }
}
