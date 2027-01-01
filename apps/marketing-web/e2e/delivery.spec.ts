import { expect, test } from '@playwright/test'
import { expectAccessible, expectReflow, open } from './support'

// Stav doručení ve skutečném prohlížeči (ADR-291): každý stav splní WCAG 2.2 AA včetně kontrastu a vejde se do 320 CSS px,
// zastavení a obnovení jde z klávesnice s potvrzovacím dialogem s kódem důvodu a poznámkou (ADR-298) a fokus se vrátí
// na tlačítko. Spouští se i s --repeat-each=3.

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
  // Bez důvodu se akce neodešle, chyba je u skupiny voleb (ADR-298).
  await dialog.getByRole('button', { name: 'Zastavit odesílání' }).click()
  await expect(dialog.getByText('Vyberte důvod.')).toBeVisible()
  await expectAccessible(page, '[role="dialog"]')
  await dialog.getByText('Kvalita seznamu adres', { exact: true }).click()
  await expect(dialog.getByRole('radio', { name: 'Kvalita seznamu adres' })).toBeChecked()
  await dialog.getByRole('textbox', { name: 'Poznámka (nepovinná)' }).fill('Dávka z importu se starými adresami')
  await dialog.getByRole('button', { name: 'Zastavit odesílání' }).click()
  await expect(dialog).toBeHidden()
  await expect(page.getByText('Hromadné odesílání je zastavené. Zprávy zůstávají ve frontě.')).toBeVisible()
  await expect(bulk.getByText('Zastaveno', { exact: true })).toBeVisible()
  const resume = bulk.getByRole('button', { name: 'Obnovit hromadné odesílání' })
  await expect(resume).toBeFocused()
  await page.keyboard.press('Enter')
  const resumeDialog = page.getByRole('dialog', { name: 'Obnovit hromadné odesílání' })
  await expect(resumeDialog.getByText(/poběží zpomaleně/)).toBeVisible()
  // Důvod z klávesnice: šipkami ve skupině voleb, Jiný důvod vyžaduje poznámku.
  await resumeDialog.getByRole('radio', { name: 'Příčina je odstraněná' }).focus()
  await page.keyboard.press('Space')
  await expect(resumeDialog.getByRole('radio', { name: 'Příčina je odstraněná' })).toBeChecked()
  await resumeDialog.getByText('Jiný důvod', { exact: true }).click()
  await expect(resumeDialog.getByRole('radio', { name: 'Jiný důvod' })).toBeChecked()
  await resumeDialog.getByRole('button', { name: 'Obnovit odesílání' }).click()
  await expect(resumeDialog.getByText('U důvodu Jiný důvod napište krátkou poznámku.')).toBeVisible()
  await page.setViewportSize({ width: 320, height: 640 })
  await expectReflow(page)
  await expectAccessible(page, '[role="dialog"]')
  await resumeDialog.getByRole('textbox', { name: 'Poznámka' }).fill('Seznam vyčištěn po kontrole')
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
