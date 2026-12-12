import { expect, test } from '@playwright/test'
import { expectAccessible, open } from './support'

test('úkol na obchodu: založení, splnění a návrat fokusu (UX 6.6)', async ({ page }) => {
  await open(page, '/deals/30000000-0000-4000-8000-000000000001', 'Licence')
  const create = page.getByRole('button', { name: 'Nový úkol' })
  await create.click()
  const dialog = page.getByRole('dialog', { name: 'Nový úkol' })
  await expectAccessible(page, '[role="dialog"]')
  await dialog.getByRole('textbox', { name: /Úkol/ }).fill('Zavolat jednateli')
  await dialog.getByRole('button', { name: 'Založit úkol' }).click()
  await expect(dialog).toBeHidden()
  // Po zavření dialogu se fokus vrátí na tlačítko, které ho otevřelo (WCAG 2.4.3).
  await expect(create).toBeFocused()
  await expect(page.getByRole('checkbox', { name: 'Zavolat jednateli' })).toBeVisible()
  const done = page.getByRole('checkbox', { name: 'Poslat upravenou nabídku' })
  await done.focus()
  await page.keyboard.press('Space')
  await expect(done).toBeHidden()
  // Splněný úkol zmizí a fokus přejde na nadpis záznamu, ne na začátek stránky (WCAG 2.4.3).
  await expect(page.getByRole('heading', { level: 1, name: 'Licence' })).toBeFocused()
  await expectAccessible(page)
})
