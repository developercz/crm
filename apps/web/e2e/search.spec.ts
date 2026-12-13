import { expect, test } from '@playwright/test'
import { expectAccessible, open } from './support'

test('globální hledání klávesovou zkratkou a nedávno zobrazené záznamy (UX 4)', async ({ page }) => {
  await open(page, '/accounts', 'Firmy')
  await page.keyboard.press('Control+k')
  const dialog = page.getByRole('dialog', { name: 'Globální hledání' })
  await expect(dialog.getByRole('searchbox')).toBeFocused()
  await page.keyboard.type('firma 0')
  await expect(dialog.getByRole('group', { name: 'Firmy' })).toBeVisible()
  await expectAccessible(page, '[role="dialog"]')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('heading', { level: 1, name: 'Firma 01' })).toBeFocused()
  await expect(dialog).toBeHidden()
  await page.keyboard.press('Control+k')
  await expect(dialog.getByRole('group', { name: /Nedávno zobrazené/ })).toContainText('Firma 01')
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
})
