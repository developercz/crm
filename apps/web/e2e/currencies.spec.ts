import { expect, test } from '@playwright/test'
import { expectAccessible, open } from './support'

// Měny obchodu podle politiky allowed_currencies nad ukázkou (ADR-181). Výchozí politika má jen CZK a EUR, ukázka ji nastaví
// na CZK, EUR, PLN, GBP a USD a má obchody v PLN, GBP a USD.
test('seznam obchodů ukáže částky v PLN, GBP a USD podle jazyka a obchod v librách má částku v detailu', async ({ page }) => {
  await open(page, '/deals', 'Obchody')
  // Vyhraný obchod v dolarech je vidět jen bez filtru otevřených.
  await page.getByRole('button', { name: /Stav$/ }).click()
  await page.getByRole('option', { name: 'Všechny' }).click()
  const table = page.getByRole('grid')
  await expect(table.getByRole('row', { name: /Distribuce Polsko/ })).toContainText(/85\s000,00\sPLN/)
  await expect(table.getByRole('row', { name: /Podpora pobočky v Londýně/ })).toContainText(/12\s500,00\s£/)
  await expect(table.getByRole('row', { name: /Podpora v USA/ })).toContainText(/64\s000,00\sUS\$/)
  await expectAccessible(page)
  await table.getByRole('rowheader', { name: 'Podpora pobočky v Londýně' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Podpora pobočky v Londýně' })).toBeVisible()
  await expect(page.getByRole('main')).toContainText(/12\s500,00\s£/)
})

test('nový obchod v zlotých z nabídky měn politiky', async ({ page }) => {
  await open(page, '/deals', 'Obchody')
  await page.getByRole('button', { name: 'Nový obchod' }).click()
  const dialog = page.getByRole('dialog', { name: 'Nový obchod' })
  await dialog.getByRole('combobox', { name: /Firma/ }).fill('Firma 07')
  await page.getByRole('option', { name: 'Firma 07' }).click()
  await dialog.getByRole('textbox', { name: /Název/ }).fill('Dodávka Krakov')
  await dialog.getByRole('textbox', { name: /Částka/ }).fill('40 000,5')
  await dialog.getByRole('button', { name: /Měna/ }).click()
  await expect(page.getByRole('option')).toHaveText(['CZK', 'EUR', 'PLN', 'GBP', 'USD'])
  await page.getByRole('option', { name: 'PLN' }).click()
  await expectAccessible(page)
  await dialog.getByRole('button', { name: 'Založit obchod' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Dodávka Krakov' })).toBeVisible()
  await expect(page.getByRole('main')).toContainText(/40\s000,50\sPLN/)
})
