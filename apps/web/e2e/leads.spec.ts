import { expect, test } from '@playwright/test'
import { expectAccessible, open } from './support'

test.describe('lead od založení po konverzi (UX 6.3)', () => {
  test('nový lead jen klávesnicí, s normalizací telefonu', async ({ page }) => {
    await open(page, '/leads', 'Leady')
    await expectAccessible(page)
    await page.getByRole('button', { name: 'Nový lead' }).focus()
    await page.keyboard.press('Enter')
    const dialog = page.getByRole('dialog', { name: 'Nový lead' })
    await expect(dialog).toBeVisible()
    await expectAccessible(page, '[role="dialog"]')
    await dialog.getByRole('textbox', { name: /Příjmení/ }).fill('Klávesnice')
    await dialog.getByRole('textbox', { name: /Telefon/ }).fill('+420 601 123 456')
    await dialog.getByRole('button', { name: 'Založit lead' }).focus()
    await page.keyboard.press('Enter')
    await expect(page.getByRole('heading', { level: 1, name: /Klávesnice/ })).toBeVisible()
    await expect(page.getByRole('link', { name: '+420601123456' })).toHaveAttribute('href', 'tel:+420601123456')
    await expect(page).toHaveTitle(/Klávesnice · CRM/)
  })

  test('konverze kvalifikovaného leadu na firmu, kontakt a obchod', async ({ page }) => {
    await open(page, '/leads/60000000-0000-4000-8000-000000000002', 'Petra Kvalitní')
    await expectAccessible(page)
    await page.getByRole('button', { name: 'Konvertovat' }).click()
    const dialog = page.getByRole('dialog', { name: 'Konverze leadu' })
    await expect(dialog.getByRole('radio', { name: 'Nová firma Omega a.s.' })).toBeChecked()
    await expectAccessible(page, '[role="dialog"]')
    await dialog.getByRole('button', { name: 'Další' }).click()
    await dialog.getByRole('button', { name: 'Další' }).click()
    await expect(dialog.getByText(/předprodej: přenese se na obchod/)).toBeVisible()
    await expectAccessible(page, '[role="dialog"]')
    await dialog.getByRole('textbox', { name: /Částka obchodu/ }).fill('50 000')
    await dialog.getByRole('button', { name: 'Konvertovat' }).click()
    const heading = page.getByRole('heading', { level: 1 })
    await expect(heading).toBeVisible()
    await expect(page.getByRole('navigation', { name: 'Pruh fází' })).toBeVisible()
    // Po přechodu na nový záznam je fokus na jeho nadpisu (WCAG 2.4.3).
    await expect(heading).toBeFocused()
  })
})
