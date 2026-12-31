import { expect, test } from '@playwright/test'
import { expectAccessible, expectReflow, open } from './support'

// Oddělení povinností u prominutí potvrzení výmazu v prohlížeči (ADR-257) s kontrolou WCAG 2.2 AA a reflow při 320 CSS px.

test('prominutí nenabídne tomu, kdo klienta pozastavil, ani u pozastavení bez záznamu', async ({ page }) => {
  await open(page, '/settings/privacy', 'Nastavení')
  await page.getByRole('button', { name: /Stav/ }).click()
  await page.getByRole('option', { name: 'Dokončené' }).click()
  await page.getByRole('row', { name: /Eva Malová/ }).click()
  const participants = page.getByRole('region', { name: 'Potvrzení výmazu v dalších aplikacích' })
  const own = participants.getByRole('row').filter({ hasText: 'Starý web' })
  await expect(own).toContainText('Prominout nemůžete, klienta jste pozastavili vy.')
  await expect(own.getByRole('button')).toHaveCount(0)
  const unknown = participants.getByRole('row').filter({ hasText: 'Pobočkový systém' })
  await expect(unknown).toContainText('chybí záznam, kdo ho provedl')
  await expect(unknown.getByRole('button')).toHaveCount(0)
  // Klienta pozastaveného jiným uživatelem prominout jde.
  await expect(participants.getByRole('button', { name: 'Prominout potvrzení klienta Archivní pokladna' })).toBeVisible()
  await expectAccessible(page)
  await page.setViewportSize({ width: 320, height: 640 })
  await expectReflow(page)
  await expectAccessible(page)
})

test('detail pozastaveného integračního klienta ukáže, kdo ho pozastavil', async ({ page }) => {
  await open(page, '/settings/integrations/1a7e0000-0000-4000-8000-000000000002', 'Nastavení')
  await expect(page.getByRole('heading', { level: 2, name: 'n8n – fakturace' })).toBeVisible()
  await expect(page.getByText('Pozastavil', { exact: true })).toBeVisible()
  await expect(page.getByText(/^Petr Svoboda, 26\. 12\. 2026/)).toBeVisible()
  await expectAccessible(page)
  await page.setViewportSize({ width: 320, height: 640 })
  await expectReflow(page)
  await expectAccessible(page)
})
