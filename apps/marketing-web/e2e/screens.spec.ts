import { expect, test } from '@playwright/test'
import { expectAccessible, expectReflow, open } from './support'

const SCREENS: [string, string][] = [
  ['/subscribers', 'Odběratelé'],
  ['/subscribers/9c000000-0000-4000-8000-000000000001', 'jana.novakova@example.com'],
  ['/purposes', 'Účely souhlasu'],
  ['/forms', 'Formuláře'],
  ['/forms/9e000000-0000-4000-8000-000000000001', 'Patička webu'],
  ['/templates', 'Šablony e-mailů'],
  ['/templates/9a200000-0000-4000-8000-000000000001', 'Prosincový newsletter'],
  ['/templates/new', 'Nová šablona'],
  ['/suppressions', 'Potlačené adresy'],
  ['/settings', 'Nastavení'],
]

// Každá obrazovka splní WCAG 2.2 AA včetně kontrastu a vejde se do 320 CSS px (ADR-134, WCAG 1.4.10).
for (const [path, heading] of SCREENS) {
  test(`obrazovka ${path} je přístupná a vejde se do 320 px`, async ({ page }) => {
    await open(page, path, heading)
    await expectAccessible(page)
    await page.setViewportSize({ width: 320, height: 640 })
    await expectReflow(page)
    await expectAccessible(page)
  })
}

test('nový formulář, kód pro vložení a kopírování z klávesnice', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await open(page, '/forms', 'Formuláře')
  await page.getByRole('button', { name: 'Nový formulář' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Nový formulář' })).toBeFocused()
  await page.getByRole('textbox', { name: /Název/ }).fill('Blog')
  await page.getByText('Newsletter (Obchodní sdělení)').click()
  await expect(page.getByRole('checkbox', { name: /Newsletter/ })).toBeChecked()
  await page.getByText('https://www.example.com', { exact: true }).click()
  await page.getByRole('button', { name: 'Uložit' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Blog' })).toBeVisible()
  const html = page.getByRole('textbox', { name: 'HTML formuláře' })
  await expect(html).toHaveValue(/data-mk-form/)
  await page.getByRole('button', { name: 'Kopírovat' }).first().focus()
  await page.keyboard.press('Enter')
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('data-mk-form')
  await expectAccessible(page)
})

test('odvolání souhlasu v dialogu ovladatelné klávesnicí, fokus se vrátí', async ({ page }) => {
  await open(page, '/subscribers/9c000000-0000-4000-8000-000000000001', 'jana.novakova@example.com')
  const trigger = page.getByRole('button', { name: 'Odvolat souhlas newsletter' })
  await trigger.focus()
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('dialog', { name: 'Odvolat souhlas za odběratele' })
  await expect(dialog).toBeVisible()
  await expectAccessible(page, '[role="dialog"]')
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(trigger).toBeFocused()
  await trigger.click()
  await dialog.getByRole('textbox', { name: /Důvod/ }).fill('Telefonická žádost')
  await dialog.getByRole('button', { name: 'Odvolat souhlas' }).click()
  await expect(dialog).toBeHidden()
  await expect(page.getByText('Odvoláno').first()).toBeVisible()
})

test('analytik nemá akce zápisu', async ({ page }) => {
  await open(page, '/settings', 'Nastavení', { as: 'analyst' })
  await expect(page.getByRole('button', { name: 'Přidat web' })).toHaveCount(0)
  await open(page, '/purposes', 'Účely souhlasu', { as: 'analyst' })
  await expect(page.getByRole('button', { name: 'Nový účel' })).toHaveCount(0)
})
