import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { checkBundles, LOCALE_CODE } from './index.js'

// Texty dodané nasazením (ADR-96, ADR-108). Zdrojový jazyk určuje sadu klíčů a proměnné. Neplatný balíček zastaví start.
export type ShippedMessages = { source: string; bundles: Map<string, Record<string, string>> }

export function loadShippedMessages(dir: string, source: string): ShippedMessages {
  const bundles = new Map<string, Record<string, string>>()
  if (existsSync(dir)) {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
      const code = f.slice(0, -5)
      if (!LOCALE_CODE.test(code)) throw new Error(`Balíček textů ${f} nemá platný kód jazyka`)
      bundles.set(code, JSON.parse(readFileSync(join(dir, f), 'utf8')) as Record<string, string>)
    }
  }
  if (!bundles.has(source)) throw new Error(`Chybí balíček textů zdrojového jazyka ${source} v ${dir}`)
  const errors = checkBundles(bundles, source)
  if (errors.length) throw new Error(`Neplatné balíčky textů:\n${errors.join('\n')}`)
  return { source, bundles }
}
