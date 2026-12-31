import { expect, test } from '@playwright/test'
import { expectAccessible, expectReflow, open } from './support'

// Stav doručení ve skutečném prohlížeči (ADR-291): každý stav splní WCAG 2.2 AA včetně kontrastu a vejde se do 320 CSS px,
// zastavení a obnovení jde z klávesnice s potvrzovacím dialogem a fokus se vrátí na tlačítko. Spouští se i s --repeat-each=3.

for (const delivery of ['active', 'slowed', 'paused', 'blocked'] as const) {
  test(`stav doručení ${delivery} je přístupný a vejde se do 320 px`, async ({ page }) => {
    await open(page, '/delivery', 'Stav doručení', { delivery })
    await expect(page.getByRole('heading', { level: 2, name: 'Reputace hromadných zpráv' })).toBeVisible()
    await expectAccessible(page)
    await page.setViewportSize({ width: 320, height: 640 })
    await expectReflow(page)
    await expectAccessible(page)
  })
}

test('zastavení a obnovení z klávesnice s dialogem, fokus se vrátí na tlačítko', async ({ page }) => {
  await open(page, '/delivery', 'Stav doručení')
  const bulk = page.getByRole('region', { name: 'Hromadné zprávy' })
  const pause = bulk.getByRole('button', { name: 'Zastavit hromadné odesílání' })
  await pause.focus()
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('dialog', { name: 'Zastavit hromadné odesílání' })
  await expect(dialog).toBeVisible()
  await expectAccessible(page, '[role="dialog"]')
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(pause).toBeFocused()
  await page.keyboard.press('Enter')
  await dialog.getByRole('button', { name: 'Zastavit odesílání' }).click()
  await expect(dialog).toBeHidden()
  await expect(page.getByText('Hromadné odesílání je zastavené. Zprávy zůstávají ve frontě.')).toBeVisible()
  await expect(bulk.getByText('Zastaveno', { exact: true })).toBeVisible()
  const resume = bulk.getByRole('button', { name: 'Obnovit hromadné odesílání' })
  await expect(resume).toBeFocused()
  await page.keyboard.press('Enter')
  const resumeDialog = page.getByRole('dialog', { name: 'Obnovit hromadné odesílání' })
  await expect(resumeDialog.getByText(/poběží zpomaleně/)).toBeVisible()
  await page.setViewportSize({ width: 320, height: 640 })
  await expectReflow(page)
  await expectAccessible(page, '[role="dialog"]')
  await resumeDialog.getByRole('button', { name: 'Obnovit odesílání' }).click()
  await expect(resumeDialog).toBeHidden()
  await expect(bulk.getByText('Zpomaleno', { exact: true })).toBeVisible()
  await expectAccessible(page)
})

test('analytik vidí stav bez tlačítek zastavit a obnovit', async ({ page }) => {
  await open(page, '/delivery', 'Stav doručení', { as: 'analyst', delivery: 'paused' })
  await expect(page.getByRole('region', { name: 'Hromadné zprávy' }).getByText('Zastaveno', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: /hromadné odesílání/ })).toHaveCount(0)
})
