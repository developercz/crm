import { IntlMessageFormat } from 'intl-messageformat'

type Node = { type: number; value?: unknown; options?: Record<string, { value: Node[] }>; children?: Node[] }

// Proměnné zprávy ICU včetně vnořených ve výběrech a množném čísle.
function collect(nodes: Node[], out: Set<string>) {
  for (const n of nodes) {
    // Typ 0 je literál a typ 7 je # v množném čísle, ostatní uzly nesou jméno proměnné ve value.
    if (n.type !== 0 && n.type !== 7 && typeof n.value === 'string') out.add(n.value)
    for (const option of Object.values(n.options ?? {})) collect(option.value, out)
    if (n.children) collect(n.children, out)
  }
}

export type IcuProblem = { kind: 'syntax' } | { kind: 'variables'; missing: string[]; extra: string[] }

// Kontrola překladu proti zdrojovému textu (ADR-96, ADR-108): platná syntaxe ICU a stejné proměnné. API kontroluje znovu.
export function checkTranslation(source: string, translation: string, locale: string): IcuProblem | null {
  let target: Set<string>
  try {
    target = new Set()
    collect(new IntlMessageFormat(translation, locale).getAst() as Node[], target)
  } catch {
    return { kind: 'syntax' }
  }
  const wanted = new Set<string>()
  try {
    collect(new IntlMessageFormat(source, locale).getAst() as Node[], wanted)
  } catch {
    return null
  }
  const missing = [...wanted].filter((v) => !target.has(v))
  const extra = [...target].filter((v) => !wanted.has(v))
  return missing.length || extra.length ? { kind: 'variables', missing, extra } : null
}
