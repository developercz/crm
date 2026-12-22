import { expect, test } from '@playwright/test'
import { expectAccessible, open } from './support'

test('upozornění na nového držitele citlivého oprávnění vede do auditu jeho změn (ADR-165)', async ({ page }) => {
  await open(page, '/accounts', 'Firmy')
  await page.getByRole('button', { name: /^Upozornění, \d+ nepřečten/ }).click()
  const dialog = page.getByRole('dialog', { name: 'Upozornění' })
  const item = dialog.getByRole('button', { name: /Uživatel Petr Svoboda získal citlivé oprávnění, ověřte schválení/ })
  await expect(item).toBeVisible()
  await expectAccessible(page, '[role="dialog"]')
  await item.click()
  await expect(page.getByRole('heading', { level: 2, name: 'Audit' })).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'Akce' })).toHaveValue('user.sensitive_access_changed')
  const row = page.getByRole('row').filter({ hasText: 'user.sensitive_access_changed' })
  await expect(row).toContainText('crm:audit:read')
  await expect(page.getByText('deal.reopened')).toHaveCount(0)
  await expectAccessible(page)
})
