import axe from 'axe-core'

// Automatická kontrola přístupnosti (UX 15). jsdom nepočítá barvy, kontrast se ověřuje v prohlížeči.
export async function axeViolations(node: Element): Promise<string[]> {
  const res = await axe.run(node, { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } })
  return res.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)
}
