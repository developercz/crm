import { expect, test } from '@playwright/test'
import { expectAccessible, expectReflow, open } from './support'

// Odběr webhooků integračního klienta: založení s tajemstvím zobrazeným jednou, detail odběru, opakování nedoručené
// události a rotace tajemství, s kontrolou WCAG 2.2 AA a reflow při 320 CSS px (ADR-217, ADR-218).
test('integrace: odběr webhooků s tajemstvím, historie doručení a rotace', async ({ page }) => {
  await open(page, '/settings/integrations/1a7e0000-0000-4000-8000-000000000001', 'Nastavení')
  await expect(page.getByRole('heading', { level: 2, name: 'Zapier – marketing' })).toBeVisible()
  await page.getByRole('textbox', { name: /^Adresa příjemce/ }).fill('https://hooks.zapier.com/hooks/catch/9/novy/')
  // Výběr událostí klávesnicí (WCAG 2.1.1).
  const created = page.getByRole('checkbox', { name: 'account.created' })
  await created.focus()
  await page.keyboard.press('Space')
  await expect(created).toBeChecked()
  await page.getByRole('button', { name: 'Založit odběr' }).click()
  const secret = page.getByRole('textbox', { name: 'Tajemství odběru' })
  await expect(secret).toHaveValue(/^whsec_/)
  await expectAccessible(page)
  await page.setViewportSize({ width: 320, height: 640 })
  await expectReflow(page)
  await expectAccessible(page)
  await page.setViewportSize({ width: 1440, height: 900 })

  await page.getByRole('link', { name: /Otevřít odběr hooks\.zapier\.com\/hooks\/catch/ }).first().click()
  await expect(page.getByRole('heading', { level: 2, name: /^Odběr hooks\.zapier\.com/ })).toBeVisible()
  const history = page.getByRole('table', { name: 'Historie doručení' })
  await expect(history).toBeVisible()
  await history.getByRole('row').filter({ hasText: 'Nedoručeno' }).getByRole('button').click()
  await expect(history.getByRole('row').filter({ hasText: 'Čeká' })).toHaveCount(1)
  await page.getByRole('button', { name: 'Vyměnit tajemství' }).click()
  const dialog = page.getByRole('alertdialog', { name: 'Výměna tajemství odběru' })
  await expect(dialog).toBeVisible()
  await expectAccessible(page)
  await dialog.getByRole('button', { name: 'Vyměnit tajemství' }).click()
  await expect(page.getByRole('textbox', { name: 'Tajemství odběru' })).toHaveValue(/^whsec_/)
  await expect(page.getByText(/Předchozí tajemství platí do/)).toBeVisible()
  await page.setViewportSize({ width: 320, height: 640 })
  await expectReflow(page)
  await expectAccessible(page)
})
