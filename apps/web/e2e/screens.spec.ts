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
  ['/processes/70000000-0000-4000-8000-000000000011', 'Předprodej'],
  ['/processes/70000000-0000-4000-8000-000000000012', 'Schválení slevy'],
  ['/processes/70000000-0000-4000-8000-000000000013', 'Právní kontrola'],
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

// Každá obrazovka nastavení (UX 12) s nadpisem oddílu, bez porušení WCAG 2.2 AA a s reflow při 320 CSS px.
// Seznam oddílů odpovídá navigaci v SettingsLayout, editory mají vlastní adresu.
const SETTINGS: [string, string | RegExp][] = [
  ['/settings/policies', 'Politiky'],
  ['/settings/privacy', 'Soukromí'],
  ['/settings/reason-codes', 'Číselníky'],
  ['/settings/pipelines', 'Pipeline'],
  ['/settings/pipelines/50000000-0000-4000-8000-000000000001', /Prodej/],
  ['/settings/pipelines/new', /Nová pipeline/],
  ['/settings/discount-rules', 'Pravidla slev'],
  ['/settings/definitions', 'Definice podprocesů'],
  ['/settings/definitions/71000000-0000-4000-8000-000000000003', /Právní kontrola/],
  ['/settings/roles', 'Role a oprávnění'],
  ['/settings/features', 'Moduly a funkce'],
  ['/settings/org', 'Organizace'],
  ['/settings/import', 'Import dat'],
  ['/settings/import/sources/hubspot', /HubSpot/],
  ['/settings/mail', 'Náhled e-mailů'],
  ['/settings/audit', 'Audit'],
  ['/settings/languages', 'Jazyky'],
  ['/settings/languages/en', /jazyka en/],
]

for (const [path, section] of SETTINGS) {
  test(`obrazovka ${path}`, async ({ page }) => {
    await open(page, path, 'Nastavení')
    await expect(page.getByRole('heading', { level: 2, name: section })).toBeVisible()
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
