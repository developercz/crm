import AxeBuilder from '@axe-core/playwright'
import { expect, type Page } from '@playwright/test'

// delivery volí scénář obrazovky Stav doručení v ukázce (active, slowed, paused, blocked).
export async function open(page: Page, path: string, heading: string | RegExp, opts: { as?: 'analyst'; delivery?: 'active' | 'slowed' | 'paused' | 'blocked' } = {}) {
  await page.goto(`/demo.html?path=${encodeURIComponent(path)}${opts.as ? `&as=${opts.as}` : ''}${opts.delivery ? `&delivery=${opts.delivery}` : ''}`)
  await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible()
}

// Kontrola WCAG 2.2 AA ve vykreslené stránce včetně kontrastu barev.
export async function expectAccessible(page: Page, include?: string) {
  const builder = new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
  const result = await (include ? builder.include(include) : builder).analyze()
  expect(result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([])
}

// Obsah se při šířce 320 CSS px vejde bez vodorovného posuvníku (WCAG 1.4.10).
export async function expectReflow(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  expect(overflow).toBeLessThanOrEqual(0)
}
