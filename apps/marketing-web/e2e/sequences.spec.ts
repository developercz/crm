import { expect, test } from '@playwright/test'
import { expectAccessible, expectReflow, open } from './support'

// Automatické řady ve skutečném prohlížeči (ADR-307): WCAG 2.2 AA včetně kontrastu, reflow 320 CSS px a ovládání
// editoru klávesnicí. Spouští se i s --repeat-each=3 kvůli stabilitě.

const SCREENS: [string, string][] = [
  ['/sequences', 'Automatické řady'],
  ['/sequences/new', 'Nová řada'],
  ['/sequences/9a700000-0000-4000-8000-000000000001', 'Uvítání nových odběratelů'],
  ['/sequences/9a700000-0000-4000-8000-000000000002', 'Obnovení zájmu'],
  ['/sequence-runs/9a710000-0000-4000-8000-000000000001', 'Běh v řadě Uvítání nových odběratelů'],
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

test('editor řady z klávesnice: krok ve větvi, chyba u kroku, oprava a uložení', async ({ page }) => {
  await open(page, '/sequences/new', 'Nová řada')
  await page.getByRole('textbox', { name: /Název/ }).fill('Péče o zájemce')
  await page.getByRole('combobox', { name: 'Účel souhlasu' }).selectOption('newsletter')
  const root = page.getByRole('combobox', { name: 'Nový krok na konec řady' })
  await root.selectOption('branch')
  await page.getByRole('button', { name: 'Přidat krok' }).last().press('Enter')
  await page.getByRole('combobox', { name: 'Nový krok do větve branch_1, když podmínka platí' }).selectOption('crm_task')
  await page.getByRole('button', { name: 'Přidat krok' }).first().press('Enter')
  await expect(page.getByRole('heading', { level: 3, name: 'Krok crm_task_1: Úkol v CRM' })).toBeVisible()
  await page.getByRole('button', { name: 'Uložit koncept' }).press('Enter')
  const summary = page.getByText(/^Řada má chyby/)
  await expect(summary).toBeVisible()
  await expect(page.locator('.seq-step.invalid')).toHaveCount(2)
  await expectAccessible(page)
  await page.getByRole('button', { name: /^Krok branch_1:/ }).press('Enter')
  await expect(page.getByRole('heading', { level: 3, name: 'Krok branch_1: Větev' })).toBeVisible()
  await page.getByRole('combobox', { name: 'Pole podmínky 1' }).selectOption('locale')
  await page.getByRole('combobox', { name: 'Porovnání podmínky 1' }).selectOption('eq')
  await page.getByRole('textbox', { name: 'Hodnota podmínky 1' }).fill('cs-CZ')
  await page.getByRole('button', { name: /^Úkol v CRM/ }).press('Enter')
  await page.getByRole('textbox', { name: 'Název úkolu' }).fill('Zavolat zájemci')
  await page.setViewportSize({ width: 320, height: 640 })
  await expectReflow(page)
  await expectAccessible(page)
  await page.getByRole('button', { name: 'Uložit koncept' }).press('Enter')
  await expect(page.getByRole('heading', { level: 1, name: 'Péče o zájemce' })).toBeVisible()
})

test('publikovaná řada: pozastavení s důvodem v dialogu a historie jen s počty', async ({ page }) => {
  await open(page, '/sequences/9a700000-0000-4000-8000-000000000001', 'Uvítání nových odběratelů')
  await page.getByRole('button', { name: 'Pozastavit' }).press('Enter')
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await dialog.getByRole('combobox', { name: 'Důvod' }).selectOption('legal')
  await expectAccessible(page)
  await dialog.getByRole('button', { name: 'Pozastavit' }).press('Enter')
  await expect(page.getByText('Řada je pozastavená.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Obnovit' })).toBeVisible()
  await expect(page.getByRole('heading', { level: 2, name: 'Historie běhů' })).toBeVisible()
  await expect(page.getByText('Splněný cíl')).toBeVisible()
})
