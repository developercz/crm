import type { Inline, LinkNode, PlainInline, RichText, TextNode, VarNode, VariableName } from '@crm/email-templates'

// Zápis textu v editoru šablony (ADR-259). Uživatel píše do obyčejného textového pole se zkratkami a editor text převede
// na uzly modelu. API nikdy nedostane HTML ani tento zápis, jen strom uzlů, který ověří. Vložení ze schránky do textového
// pole dává jen prostý text, takže HTML z cizích stránek do šablony neprojde ani omylem.
//
// **tučně**  _kurzíva_  [text odkazu](https://adresa)  {{first_name}}  {{first_name|výchozí}}  {{attr.mesto|výchozí}}
// Prázdný řádek odděluje odstavce. Řádky začínající „- “ jsou seznam s odrážkami, „1. “ číslovaný seznam.
// Zpětné lomítko ruší význam znaku: \* \_ \[ \] \{ \} \\

const SPECIAL = /[\\*_[\]{}]/g

export const escapeMarkup = (s: string) => s.replace(SPECIAL, (c) => `\\${c}`)

type Marks = { bold: boolean; italic: boolean }

// Převod jednoho řádku nebo odstavce na uzly. Neúplný zápis zůstane textem, převod nikdy neselže, chyby (například neznámou
// proměnnou nebo nepovolený odkaz) ohlásí kontrola šablony stejně jako API.
export function parseInline(src: string, opts: { links: boolean; marks: boolean }): Inline[] {
  const out: Inline[] = []
  const push = (text: string, marks: Marks) => {
    if (!text) return
    const last = out.at(-1)
    if (last?.type === 'text' && !!last.bold === marks.bold && !!last.italic === marks.italic) last.text += text
    else out.push({ type: 'text', text, ...(marks.bold ? { bold: true } : {}), ...(marks.italic ? { italic: true } : {}) })
  }
  const marks: Marks = { bold: false, italic: false }
  let i = 0
  let buf = ''
  const flush = () => {
    push(buf, marks)
    buf = ''
  }
  while (i < src.length) {
    const c = src[i]!
    if (c === '\\' && i + 1 < src.length && /[\\*_[\]{}]/.test(src[i + 1]!)) {
      buf += src[i + 1]
      i += 2
      continue
    }
    if (opts.marks && src.startsWith('**', i) && (marks.bold || src.indexOf('**', i + 2) > i + 2)) {
      flush()
      marks.bold = !marks.bold
      i += 2
      continue
    }
    if (opts.marks && c === '_' && (marks.italic || src.indexOf('_', i + 1) > i + 1)) {
      flush()
      marks.italic = !marks.italic
      i += 1
      continue
    }
    if (c === '{' && src.startsWith('{{', i)) {
      const end = src.indexOf('}}', i + 2)
      // Pevná proměnná nebo atribut odběratele attr.<klíč> (ADR-283). Zda atribut smí do šablony, ohlásí kontrola.
      const m = end > 0 ? /^([a-z_]+(?:\.[a-z0-9_]+)?)(?:\|([^{}]*))?$/.exec(src.slice(i + 2, end).trim()) : null
      if (m) {
        flush()
        const node: VarNode = { type: 'var', name: m[1] as VariableName }
        if (m[2] !== undefined && m[2].trim()) node.fallback = m[2].trim()
        out.push(node)
        i = end + 2
        continue
      }
    }
    if (opts.links && c === '[') {
      const close = findClose(src, i + 1)
      if (close > 0 && src[close + 1] === '(') {
        const end = src.indexOf(')', close + 2)
        if (end > 0) {
          flush()
          const children = parseInline(src.slice(i + 1, close), { links: false, marks: true }) as (TextNode | VarNode)[]
          const link: LinkNode = { type: 'link', href: src.slice(close + 2, end).trim(), children: children.length ? children : [{ type: 'text', text: src.slice(close + 2, end).trim() }] }
          out.push(link)
          i = end + 1
          continue
        }
      }
    }
    buf += c
    i++
  }
  flush()
  return out
}

function findClose(src: string, from: number): number {
  for (let i = from; i < src.length; i++) {
    if (src[i] === '\\') i++
    else if (src[i] === ']') return i
  }
  return -1
}

export function parseRich(src: string): RichText {
  const blocks: RichText = []
  for (const chunk of src.replace(/\r\n?/g, '\n').split(/\n\s*\n/)) {
    const lines = chunk.split('\n').filter((l) => l.trim())
    if (!lines.length) continue
    if (lines.every((l) => /^\s*- /.test(l))) blocks.push({ type: 'list', ordered: false, items: lines.map((l) => parseInline(l.replace(/^\s*- /, ''), { links: true, marks: true })) })
    else if (lines.every((l) => /^\s*\d+\. /.test(l))) blocks.push({ type: 'list', ordered: true, items: lines.map((l) => parseInline(l.replace(/^\s*\d+\. /, ''), { links: true, marks: true })) })
    else blocks.push({ type: 'paragraph', children: parseInline(lines.join('\n'), { links: true, marks: true }) })
  }
  return blocks
}

// Nadpis a předmět: jeden řádek bez odkazů, předmět bez formátování.
export const parsePlain = (src: string, marks: boolean): PlainInline[] => parseInline(src.replace(/\s*\n\s*/g, ' '), { links: false, marks }) as PlainInline[]

export function serializeInline(nodes: readonly Inline[]): string {
  return nodes
    .map((n) => {
      if (n.type === 'var') return `{{${n.name}${n.fallback ? `|${n.fallback}` : ''}}}`
      if (n.type === 'link') return `[${serializeInline(n.children)}](${n.href})`
      let s = escapeMarkup(n.text)
      if (n.italic) s = `_${s}_`
      if (n.bold) s = `**${s}**`
      return s
    })
    .join('')
}

export function serializeRich(rich: RichText | undefined): string {
  return (rich ?? [])
    .map((b) => (b.type === 'paragraph' ? serializeInline(b.children) : b.items.map((item, i) => `${b.ordered ? `${i + 1}.` : '-'} ${serializeInline(item)}`).join('\n')))
    .join('\n\n')
}
