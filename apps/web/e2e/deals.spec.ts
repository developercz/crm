import { expect, test } from '@playwright/test'
import { expectAccessible, open } from './support'

const LICENCE = '/deals/30000000-0000-4000-8000-000000000001'
// Školení obchodníků je v Nabídce a schválení slevy nepotřebuje, protože nemá ceníkovou cenu (ADR-64, ADR-72).
const TRAINING = '/deals/30000000-0000-4000-8000-000000000003'

test.describe('obchod a pruh fází (UX 6.4)', () => {
  test('přesun do další fáze klávesnicí a záznam v historii', async ({ page }) => {
    await open(page, TRAINING, 'Školení obchodníků')
    await expectAccessible(page)
    const bar = page.getByRole('navigation', { name: 'Pruh fází' })
    await expect(bar.getByRole('button', { name: /^Nabídka\s*, aktuální fáze/ })).toHaveAttribute('aria-current', 'step')
    await bar.getByRole('button', { name: /Jednání/ }).focus()
    await page.keyboard.press('Enter')
    await page.getByRole('button', { name: 'Přesunout do fáze Jednání' }).press('Enter')
    await expect(bar.getByRole('button', { name: /^Jednání\s*, aktuální fáze/ })).toBeVisible()
    await page.getByRole('tab', { name: 'Historie' }).click()
    await expect(page.getByRole('tabpanel')).toContainText('Jednání')
    await expectAccessible(page)
  })

  test('fáze s nesplněnou branou ukáže, co chybí', async ({ page }) => {
    await open(page, LICENCE, 'Licence')
    const bar = page.getByRole('navigation', { name: 'Pruh fází' })
    await bar.getByRole('button', { name: /Nabídka/ }).click()
    await page.getByRole('button', { name: 'Přesunout do fáze Nabídka' }).click()
    await expect(page.getByRole('alert')).toContainText('Chybí schválení slevy')
    await expectAccessible(page)
  })

  test('seznam obchodů řadí klávesnicí a stav řazení oznamuje v aria-sort', async ({ page }) => {
    await open(page, '/deals', 'Obchody')
    await expectAccessible(page)
    // Fokus do tabulky bez otevření záznamu, dál jen klávesnicí.
    await page.getByRole('rowheader', { name: 'Licence' }).focus()
    const amount = page.getByRole('columnheader', { name: /^Částka/ })
    // Šipkami nahoru a doprava na záhlaví Částka, Enter seřadí.
    await page.keyboard.press('ArrowUp')
    for (let i = 0; i < 8 && !(await amount.evaluate((e) => e.contains(document.activeElement))); i++) await page.keyboard.press('ArrowRight')
    await page.keyboard.press('Enter')
    await expect(amount).toHaveAttribute('aria-sort', 'ascending')
    await expect(page.getByRole('rowheader').first()).toHaveText('Rozšíření úložiště')
    // Fokus zůstane na záhlaví, které řazení spustilo (WCAG 2.4.3).
    await expect(amount.locator(':focus')).toHaveCount(1)
  })
})
