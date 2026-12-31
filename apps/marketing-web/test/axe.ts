import axe from 'axe-core'

// Automatická kontrola přístupnosti v jsdom. Kontrast jsdom nepočítá, ověřuje ho test v prohlížeči.
export async function axeViolations(node: Element): Promise<string[]> {
  // Náhled e-mailu je iframe se sandbox bez skriptů, do kterého axe v jsdom nevstoupí. Obsah e-mailu kontroluje test v prohlížeči.
  const res = await axe.run(node, { iframes: false, rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } })
  return res.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)
}
