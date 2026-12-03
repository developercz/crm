import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse, TYPE, type MessageFormatElement } from '@formatjs/icu-messageformat-parser'
import { msg, type Msg } from './problem.js'

// Texty UI dodané nasazením (ADR-96, ADR-108). Zdrojový jazyk určuje sadu klíčů a proměnné.
export type ShippedMessages = { source: string; bundles: Map<string, Record<string, string>> }

const KEY = /^[a-z][a-z0-9_]*([.][a-z0-9_]+)+$/
const CODE = /^[a-z]{2,3}(-[A-Z]{2})?$/

export function loadShippedMessages(dir: string, source: string): ShippedMessages {
  const bundles = new Map<string, Record<string, string>>()
  if (existsSync(dir)) {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
      const code = f.slice(0, -5)
      if (!CODE.test(code)) throw new Error(`Balíček textů ${f} nemá platný kód jazyka`)
      bundles.set(code, JSON.parse(readFileSync(join(dir, f), 'utf8')) as Record<string, string>)
    }
  }
  const base = bundles.get(source)
  if (!base) throw new Error(`Chybí balíček textů zdrojového jazyka ${source} v ${dir}`)
  const errors: string[] = []
  for (const [code, bundle] of bundles) {
    for (const [key, text] of Object.entries(bundle)) {
      if (!KEY.test(key)) errors.push(`${code}: klíč ${key} nemá platný tvar`)
      else if (!(key in base)) errors.push(`${code}: klíč ${key} není ve zdrojovém jazyce`)
      else errors.push(...checkMessage(base[key]!, text).map((e) => `${code}: ${key} ${e.key} ${JSON.stringify(e.params ?? {})}`))
    }
  }
  if (errors.length) throw new Error(`Neplatné balíčky textů:\n${errors.join('\n')}`)
  return { source, bundles }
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

// Překlad musí mít platnou syntaxi ICU a stejné proměnné jako zdrojový text (ADR-96).
export function checkMessage(sourceText: string, text: string): Msg[] {
  let translated: MessageFormatElement[]
  try {
    translated = parse(text)
  } catch (e) {
    return [msg('api.i18n.icu_syntax', { error: (e as Error).message })]
  }
  const expected = variables(parse(sourceText))
  const actual = variables(translated)
  const missing = [...expected].filter((v) => !actual.has(v))
  const extra = [...actual].filter((v) => !expected.has(v))
  return [...(missing.length ? [msg('api.i18n.missing_variables', { variables: missing.join(', ') })] : []), ...(extra.length ? [msg('api.i18n.unknown_variables', { variables: extra.join(', ') })] : [])]
}
