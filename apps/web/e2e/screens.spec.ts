import { expect, test } from '@playwright/test'
import { expectAccessible, expectReflow, open } from './support'

// Hlavní obrazovky pilotu bez porušení WCAG 2.2 AA na desktopu a s reflow při šířce 320 CSS px.
const SCREENS: [string, string | RegExp][] = [
  ['/accounts', 'Firmy'],
  ['/accounts/10000000-0000-4000-8000-000000000000', 'Firma 00'],
  ['/contacts', 'Kontakty'],
  ['/leads', 'Leady'],
  ['/leads/60000000-0000-4000-8000-000000000001', 'Jan Nový'],
  ['/deals', 'Obchody'],
  ['/deals/30000000-0000-4000-8000-000000000001', 'Licence'],
  ['/tasks', /Úkoly/],
  ['/work', /.+/],
]

for (const [path, heading] of SCREENS) {
  test(`obrazovka ${path}`, async ({ page }) => {
    await open(page, path, heading)
    await expectAccessible(page)
    await page.setViewportSize({ width: 320, height: 640 })
    await expectReflow(page)
    await expectAccessible(page)
  })
}

// Moduly a funkce v nastavení a dialog vypnutí modulu (ADR-137).
test('obrazovka /settings/features a dialog vypnutí', async ({ page }) => {
  await open(page, '/settings/features', 'Nastavení')
  await expect(page.getByRole('heading', { level: 2, name: 'Moduly a funkce' })).toBeVisible()
  await expectAccessible(page)
  await page.getByRole('button', { name: 'Vypnout: Úkoly' }).click()
  await expect(page.getByRole('dialog', { name: 'Vypnout: Úkoly' })).toBeVisible()
  await expectAccessible(page)
  await page.setViewportSize({ width: 320, height: 640 })
  await expectReflow(page)
  await expectAccessible(page)
  await page.getByRole('button', { name: 'Zrušit' }).click()
  await expectReflow(page)
  await expectAccessible(page)
})
