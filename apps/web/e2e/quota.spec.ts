import { expect, test } from '@playwright/test'
import { expectAccessible } from './support'

// Odpověď 429 v prohlížeči nad ukázkou (ADR-163): hláška s odpočtem, zakázaná akce do konce Retry-After a úspěšné
// opakování po čekání. Ukázka vrátí 429 na první POST /v1/tasks podle parametru limit429.
test('po 429 hláška s počtem sekund, zakázaná akce a opakování po čekání', async ({ page }) => {
  const path = '/deals/30000000-0000-4000-8000-000000000001'
  await page.goto(`/demo.html?path=${encodeURIComponent(path)}&limit429=${encodeURIComponent('POST /v1/tasks')}&retry_after=2`)
  await expect(page.getByRole('heading', { level: 1, name: 'Licence' })).toBeVisible()
  await page.getByRole('button', { name: 'Nový úkol' }).click()
  const dialog = page.getByRole('dialog', { name: 'Nový úkol' })
  await dialog.getByRole('textbox', { name: /Úkol/ }).fill('Ověřit limit')
  const submit = dialog.getByRole('button', { name: 'Založit úkol' })
  await submit.click()
  await expect(dialog.getByRole('alert')).toContainText(/Příliš mnoho požadavků\. Akci můžete zopakovat za [12] sekund/)
  await expect(submit).toBeDisabled()
  await expectAccessible(page, '[role="dialog"]')
  await expect(dialog.getByRole('alert')).toHaveText('Limit požadavků vypršel, akci můžete zopakovat.', { timeout: 5000 })
  await expect(submit).toBeEnabled()
  await submit.click()
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('checkbox', { name: 'Ověřit limit' })).toBeVisible()
})
