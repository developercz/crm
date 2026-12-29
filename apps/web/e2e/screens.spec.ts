import { expect, test } from '@playwright/test'
import { expectAccessible, expectReflow, open } from './support'

// Hlavní obrazovky pilotu bez porušení WCAG 2.2 AA na desktopu a s reflow při šířce 320 CSS px.
const SCREENS: [string, string | RegExp][] = [
  ['/accounts', 'Firmy'],
  ['/accounts/10000000-0000-4000-8000-000000000000', 'Firma 00'],
  ['/contacts', 'Kontakty'],
  ['/contacts/20000000-0000-4000-8000-000000000001', 'Eva Malá'],
  // Kontakt, u kterého Marketing neodpovídá: stav souhlasu jako klidné sdělení (ADR-237).
  ['/contacts/20000000-0000-4000-8000-000000000003', 'Eva Malová'],
  ['/leads', 'Leady'],
  ['/leads/60000000-0000-4000-8000-000000000001', 'Jan Nový'],
  ['/deals', 'Obchody'],
  ['/deals/30000000-0000-4000-8000-000000000001', 'Licence'],
  ['/tasks', /Úkoly/],
  ['/work', /.+/],
  ['/processes/70000000-0000-4000-8000-000000000011', 'Předprodej'],
  ['/processes/70000000-0000-4000-8000-000000000012', 'Schválení slevy'],
  ['/processes/70000000-0000-4000-8000-000000000013', 'Právní kontrola'],
  ['/reports', 'Reporty'],
  ['/reports/new', 'Nový report'],
  ['/reports/a2000000-0000-4000-8000-000000000101', 'Otevřené obchody aktivních firem podle fáze'],
  ['/reports/a2000000-0000-4000-8000-000000000101/edit', /Úprava reportu/],
  ['/reports/a2000000-0000-4000-8000-000000000102', 'Pipeline podle fáze'],
  ['/reports/a2000000-0000-4000-8000-000000000105', 'Otevřené obchody za měsíc'],
  ['/dashboards', 'Nástěnky'],
  ['/dashboards/new', 'Nová nástěnka'],
  ['/dashboards/a4000000-0000-4000-8000-000000000201', 'Přehled obchodu'],
  ['/dashboards/a4000000-0000-4000-8000-000000000201/edit', /Úprava nástěnky/],
  ['/reports?visibility=inactive', 'Reporty'],
  ['/dashboards/a4000000-0000-4000-8000-000000000201?period=2026-11-01..2026-11-30', 'Přehled obchodu'],
  // Fronta duplicit s volbou vlastních polí při sloučení (ADR-205).
  ['/duplicates', 'Duplicity'],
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
  ['/settings/custom-fields', 'Vlastní pole'],
  ['/settings/validation-rules', 'Validační pravidla'],
  ['/settings/page-layouts', 'Rozložení stránek'],
  ['/settings/lead-conversion', 'Přenos při konverzi'],
  ['/settings/pipelines', 'Pipeline'],
  ['/settings/pipelines/50000000-0000-4000-8000-000000000001', /Prodej/],
  ['/settings/pipelines/new', /Nová pipeline/],
  ['/settings/discount-rules', 'Pravidla slev'],
  ['/settings/definitions', 'Definice podprocesů'],
  ['/settings/definitions/71000000-0000-4000-8000-000000000003', /Právní kontrola/],
  ['/settings/roles', 'Role a oprávnění'],
  ['/settings/features', 'Moduly a funkce'],
  // Konfigurace mezi prostředími s historií a import čekající na schválení (ADR-211, ADR-212).
  ['/settings/config', 'Konfigurace'],
  // Integrační klienti, detail klienta s odběry a detail odběru s historií doručení (ADR-214 až ADR-219).
  ['/settings/integrations', 'Integrace'],
  ['/settings/integrations/1a7e0000-0000-4000-8000-000000000001', 'Zapier – marketing'],
  // Klient Marketing jako účastník výmazu osobních údajů (ADR-232).
  ['/settings/integrations/1a7e0000-0000-4000-8000-0000000000aa', 'Marketing'],
  ['/settings/integrations/subscriptions/5ab50000-0000-4000-8000-000000000004', /Odběr n8n\.firma\.cz/],
  ['/settings/config/imports/c0f10000-0000-4000-8000-000000000002', 'Náhled importu konfigurace'],
  ['/settings/org', 'Organizace'],
  ['/settings/calendars', 'Pracovní kalendáře'],
  ['/settings/calendars/c0000000-0000-4000-8000-000000000101', /Kalendář Německo, Bavorsko/],
  ['/settings/calendars/new', /Nový kalendář/],
  ['/settings/exchange-rates', 'Kurzy měn'],
  ['/settings/import', 'Import dat'],
  ['/settings/import/sources/hubspot', /HubSpot/],
  // Zkušební běh s přehledem porušení validačních pravidel (ADR-204).
  ['/settings/import/runs/a1000000-0000-4000-8000-000000000001', /Zkušební běh ze zdroje HubSpot/],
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

// Dialog svátku v editoru kalendáře (ADR-178).
test('obrazovka kalendáře a dialog svátku', async ({ page }) => {
  await open(page, '/settings/calendars/c0000000-0000-4000-8000-000000000001', 'Nastavení')
  await expect(page.getByRole('heading', { level: 2, name: /Kalendář Česko/ })).toBeVisible()
  await expect(page.getByText('Velikonoční pondělí').first()).toBeVisible()
  await page.getByRole('button', { name: 'Přidat svátek' }).click()
  await expect(page.getByRole('dialog', { name: 'Přidat svátek' })).toBeVisible()
  await expectAccessible(page)
  await page.setViewportSize({ width: 320, height: 640 })
  await expectReflow(page)
  await expectAccessible(page)
  await page.getByRole('button', { name: 'Zrušit' }).click()
  await expectReflow(page)
  await expectAccessible(page)
})

// Časové pásmo uživatele v profilu (ADR-178).
test('dialog časového pásma v profilu', async ({ page }) => {
  await open(page, '/accounts', 'Firmy')
  await page.getByRole('button', { name: 'Jana Nováková, profil uživatele' }).click()
  await page.getByRole('menuitem', { name: 'Časové pásmo' }).click()
  await expect(page.getByRole('dialog', { name: 'Moje časové pásmo' })).toBeVisible()
  await expect(page.getByRole('combobox', { name: 'Časové pásmo' })).toHaveValue('Pásmo firmy (Europe/Prague)')
  await expectAccessible(page)
  await page.setViewportSize({ width: 320, height: 640 })
  await expectReflow(page)
  await expectAccessible(page)
})

// Dialogy exportu a předání vlastnictví reportu a pevné období ve filtru nástěnky (ADR-193 až ADR-195).
test('dialog exportu a předání vlastnictví reportu', async ({ page }) => {
  await open(page, '/reports/a2000000-0000-4000-8000-000000000102', 'Pipeline podle fáze')
  await page.getByRole('button', { name: 'Exportovat' }).click()
  await expect(page.getByRole('dialog', { name: 'Export reportu' })).toBeVisible()
  await expectAccessible(page)
  await page.setViewportSize({ width: 320, height: 640 })
  await expectReflow(page)
  await expectAccessible(page)
  await page.getByRole('button', { name: 'Zrušit' }).click()
  await page.getByRole('button', { name: 'Předat vlastnictví' }).click()
  await expect(page.getByRole('dialog', { name: 'Předat report' })).toBeVisible()
  await expectReflow(page)
  await expectAccessible(page)
})

test('filtr nástěnky s pevným obdobím', async ({ page }) => {
  await open(page, '/dashboards/a4000000-0000-4000-8000-000000000201', 'Přehled obchodu')
  await page.locator('summary', { hasText: 'Filtr nástěnky' }).click()
  await page.getByRole('button', { name: /Období/ }).first().click()
  await page.getByRole('option', { name: 'Pevné období od do' }).click()
  await expect(page.getByLabel(/^Od/)).toBeVisible()
  await expectAccessible(page)
  await page.setViewportSize({ width: 320, height: 640 })
  await expectReflow(page)
  await expectAccessible(page)
})

// Editory validačního pravidla a rozložení stránky (ADR-200, ADR-202) bez porušení WCAG 2.2 AA a s reflow při 320 CSS px.
test('dialog validačního pravidla a editor rozložení', async ({ page }) => {
  await open(page, '/settings/validation-rules', 'Nastavení')
  await page.getByRole('button', { name: 'Upravit pravidlo Obor u firmy' }).click()
  const rule = page.getByRole('dialog', { name: /Upravit pravidlo/ })
  await expect(rule.getByRole('group', { name: 'Hlavní skupina podmínek' })).toBeVisible()
  await expectAccessible(page)
  await page.setViewportSize({ width: 320, height: 640 })
  await expectReflow(page)
  await page.setViewportSize({ width: 1440, height: 900 })
  await rule.getByRole('button', { name: 'Zrušit' }).click()
  await open(page, '/settings/page-layouts', 'Nastavení')
  await page.getByRole('button', { name: 'Přidat rozložení' }).click()
  const layout = page.getByRole('dialog', { name: /Nové rozložení/ })
  await expect(layout.getByRole('region', { name: 'Náhled' })).toBeVisible()
  await expectAccessible(page)
  await page.setViewportSize({ width: 320, height: 640 })
  await expectReflow(page)
  await expectAccessible(page)
})

// Historie změn vlastních polí na detailu a výběr záznamu v editoru pravidel (ADR-207, ADR-209) bez porušení WCAG 2.2 AA
// a s reflow při 320 CSS px.
test('historie vlastních polí na detailu a výběr fáze v editoru pravidla', async ({ page }) => {
  await open(page, '/accounts/10000000-0000-4000-8000-000000000000', 'Firma 00')
  await page.getByRole('button', { name: 'Historie změn vlastních polí' }).click()
  await expect(page.getByText(/Strojírenství → Energetika/)).toBeVisible()
  await expectAccessible(page)
  await page.setViewportSize({ width: 320, height: 640 })
  await expectReflow(page)
  await expectAccessible(page)
  await page.setViewportSize({ width: 1440, height: 900 })
  await open(page, '/settings/validation-rules', 'Nastavení')
  await page.getByRole('tab', { name: 'Obchody' }).click()
  await page.getByRole('button', { name: 'Upravit pravidlo Stará fáze' }).click()
  const rule = page.getByRole('dialog', { name: /Stará fáze/ })
  await expect(rule.getByRole('button', { name: /Hodnota podmínky 1/ })).toContainText('Nedostupný záznam')
  await expectAccessible(page)
  await page.setViewportSize({ width: 320, height: 640 })
  await expectReflow(page)
  await expectAccessible(page)
})
