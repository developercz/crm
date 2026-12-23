import AxeBuilder from '@axe-core/playwright'
import { expect, type Page } from '@playwright/test'

// Otevře ukázku na dané cestě a počká na nadpis obrazovky. as: 'legal' přihlásí posuzovatelku smluv (ADR-174).
export async function open(page: Page, path: string, heading?: string | RegExp, opts: { as?: 'legal' } = {}) {
  await page.goto(`/demo.html?path=${encodeURIComponent(path)}${opts.as ? `&as=${opts.as}` : ''}`)
  await expect(page.getByRole('heading', { level: 1, ...(heading ? { name: heading } : {}) })).toBeVisible()
}

// Kontrola WCAG 2.2 AA ve vykreslené stránce včetně kontrastu barev (UX 15).
export async function expectAccessible(page: Page, include?: string) {
  const builder = new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
  const result = await (include ? builder.include(include) : builder).analyze()
  expect(result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([])
}

// Prvek s fokusem jako role a přístupné jméno, pro ověření pořadí fokusu.
export async function focused(page: Page) {
  return page.evaluate(() => {
    const e = document.activeElement
    if (!e || e === document.body) return null
    return { tag: e.tagName.toLowerCase(), role: e.getAttribute('role'), name: (e.getAttribute('aria-label') ?? e.textContent ?? '').trim() }
  })
}

// Obsah se při šířce 320 CSS px vejde bez vodorovného posuvníku (WCAG 1.4.10).
export async function expectReflow(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  expect(overflow).toBeLessThanOrEqual(0)
}
