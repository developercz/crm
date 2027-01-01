import { expect, test } from '@playwright/test'
import { expectAccessible, expectReflow, open } from './support'

// Skórování ve skutečném prohlížeči (ADR-319): WCAG 2.2 AA včetně kontrastu, reflow 320 CSS px a ovládání editoru
// pravidla klávesnicí s chybou u pole a opravou.

const SCREENS: [string, string][] = [
  ['/scoring', 'Skórování'],
  ['/scoring/rules/new', 'Nové pravidlo'],
  ['/scoring/rules/9a800000-0000-4000-8000-000000000001', 'Klik v newsletteru'],
  ['/subscribers/9c000000-0000-4000-8000-000000000001', 'jana.novakova@example.com'],
]

for (const [path, heading] of SCREENS) {
  test(`obrazovka ${path} je přístupná a vejde se do 320 px`, async ({ page }) => {
    await open(page, path, heading)
    await expectAccessible(page)
    await page.setViewportSize({ width: 320, height: 640 })
    await expectReflow(page)
    await expectAccessible(page)
  })
}

test('editor pravidla z klávesnice: strop otevření, chyba u pole, oprava a uložení', async ({ page }) => {
  await open(page, '/scoring/rules/new', 'Nové pravidlo')
  await page.getByRole('textbox', { name: 'Název pravidla' }).fill('Kvalifikace')
  await page.getByRole('combobox', { name: 'Událost' }).selectOption('email_open')
  await page.getByRole('textbox', { name: 'Body' }).fill('4')
  await page.getByRole('button', { name: 'Uložit' }).press('Enter')
  await expect(page.getByText(/^Pravidlo má chyby/)).toBeVisible()
  await expect(page.getByText(/Otevření je jen orientační signál. Za otevření/)).toBeVisible()
  await expectAccessible(page)
  await page.getByRole('combobox', { name: 'Událost' }).selectOption('crm_lead_status')
  await page.getByRole('checkbox', { name: 'Kontaktovaný' }).press('Space')
  await page.getByRole('textbox', { name: 'Nejvýš bodů' }).fill('20')
  await page.getByRole('textbox', { name: 'Za dní' }).fill('30')
  await page.setViewportSize({ width: 320, height: 640 })
  await expectReflow(page)
  await page.getByRole('button', { name: 'Uložit' }).press('Enter')
  await expect(page.getByText(/^Pravidlo je uložené/)).toBeVisible()
  await expectAccessible(page)
})

test('analytik vidí přehled a pravidla bez úprav', async ({ page }) => {
  await open(page, '/scoring', 'Skórování', { as: 'analyst' })
  await expect(page.getByRole('link', { name: 'Klik v newsletteru' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Nové pravidlo' })).toHaveCount(0)
  await expectAccessible(page)
})
