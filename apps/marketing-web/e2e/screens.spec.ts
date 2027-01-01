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
  ['/subscribers/9c000000-0000-4000-8000-000000000002', 'petr.svoboda@example.com'],
  ['/crm-mappings', 'Pole z CRM'],
  ['/erasure-requests', 'Žádosti o výmaz'],
  ['/delivery', 'Stav doručení'],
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

test('mapování pole z CRM z klávesnice: výběr pole, potvrzení osobního údaje, náhled dopadu a fokus po zavření', async ({ page }) => {
  await open(page, '/crm-mappings', 'Pole z CRM')
  const trigger = page.getByRole('button', { name: 'Nové mapování' })
  await trigger.focus()
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('dialog', { name: 'Nové mapování pole z CRM' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('combobox', { name: 'Pole v CRM' }).selectOption('first_name')
  await expect(dialog.getByText(/Pole je osobní údaj/)).toBeVisible()
  await dialog.getByText('Segmenty', { exact: true }).click()
  await expect(dialog.getByRole('checkbox', { name: 'Segmenty' })).toBeChecked()
  await dialog.getByRole('button', { name: 'Náhled dopadu' }).click()
  await expect(dialog.getByText('Přepočet by se týkal 180 odběratelů.')).toBeVisible()
  await expectAccessible(page, '[role="dialog"]')
  await page.setViewportSize({ width: 320, height: 640 })
  await expectReflow(page)
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(trigger).toBeFocused()
  await page.setViewportSize({ width: 1280, height: 860 })
  await trigger.click()
  await dialog.getByRole('combobox', { name: 'Pole v CRM' }).selectOption('first_name')
  await dialog.getByText('Obsah zpráv', { exact: true }).click()
  await dialog.getByText(/Potvrzuji, že tento osobní údaj/).click()
  await expect(dialog.getByRole('checkbox', { name: /Potvrzuji, že tento osobní údaj/ })).toBeChecked()
  await dialog.getByRole('button', { name: 'Uložit' }).click()
  await expect(dialog).toBeHidden()
  await expect(page.getByText(/Mapování je uložené/)).toBeVisible()
  await expectAccessible(page)
})

test('žádost o výmaz z detailu odběratele a schválení cizí žádosti v dialogu ovladatelném klávesnicí', async ({ page }) => {
  await open(page, '/subscribers/9c000000-0000-4000-8000-000000000001', 'jana.novakova@example.com')
  await page.getByRole('button', { name: 'Požádat o výmaz' }).click()
  const request = page.getByRole('dialog', { name: 'Žádost o výmaz odběratele' })
  await expect(request).toBeVisible()
  await expectAccessible(page, '[role="dialog"]')
  await request.getByRole('button', { name: 'Podat žádost' }).click()
  await expect(request).toBeHidden()
  await expect(page.getByText('O výmaz odběratele je podaná žádost, čeká na schválení.')).toBeVisible()
  await page.getByRole('link', { name: 'Zobrazit žádosti' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Žádosti o výmaz' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Schválit výmaz jana.novakova@example.com' })).toHaveCount(0)
  const approve = page.getByRole('button', { name: 'Schválit výmaz eva.kralova@example.com' })
  await approve.focus()
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('dialog', { name: 'Schválit výmaz' })
  await expect(dialog).toBeVisible()
  await expectAccessible(page, '[role="dialog"]')
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(approve).toBeFocused()
  await approve.click()
  await dialog.getByRole('button', { name: 'Vymazat odběratele' }).click()
  await expect(page.getByText('Odběratel je vymazaný.')).toBeVisible()
  await page.setViewportSize({ width: 320, height: 640 })
  await expectReflow(page)
  await expectAccessible(page)
})

test('analytik nemá zápis mapování ani žádosti o výmaz', async ({ page }) => {
  await open(page, '/crm-mappings', 'Pole z CRM', { as: 'analyst' })
  await expect(page.getByRole('button', { name: 'Nové mapování' })).toHaveCount(0)
  await expect(page.getByRole('link', { name: 'Žádosti o výmaz' })).toHaveCount(0)
})
