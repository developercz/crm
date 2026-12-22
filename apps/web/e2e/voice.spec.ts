import { expect, test } from '@playwright/test'
import { expectAccessible, expectReflow, open } from './support'

const EVA = '/contacts/20000000-0000-4000-8000-000000000001'

// Hlasová poznámka s falešným mikrofonem Chromia (ADR-169). MediaRecorder tu nahrává skutečně, ne napodobeně.
test('hlasová poznámka: nahrání klávesnicí, náhled, přidání k poznámce a přehrání u aktivity', async ({ page }) => {
  await open(page, EVA, 'Eva Malá')
  await page.getByRole('button', { name: 'Přidat poznámku' }).click()
  const dialog = page.getByRole('dialog', { name: 'Poznámka' })
  await dialog.getByRole('textbox', { name: 'Předmět' }).fill('Diktát po schůzce')
  await dialog.getByRole('button', { name: 'Nahrát hlasovou poznámku' }).focus()
  await page.keyboard.press('Enter')
  const stop = dialog.getByRole('button', { name: 'Zastavit nahrávání' })
  await expect(stop).toBeFocused()
  await expect(dialog.getByRole('timer')).toHaveAttribute('aria-label', /^Nahráno 0:0[1-9] z 5:00$/, { timeout: 5000 })
  await expectAccessible(page, '[role="dialog"]')
  await page.keyboard.press('Enter')
  const preview = dialog.getByLabel(/^Náhled nahrávky/)
  await expect(preview).toBeVisible()
  // Náhled je skutečná nahrávka, prohlížeč zná její délku.
  await expect.poll(() => preview.evaluate((a: HTMLAudioElement) => (a.readyState >= 1 ? a.src.slice(0, 5) : ''))).toBe('blob:')
  await dialog.getByRole('button', { name: 'Přidat k poznámce' }).click()
  await expect(dialog.getByText(/^Hlasová poznámka .+\.webm$/)).toBeVisible()
  await dialog.getByRole('button', { name: 'Uložit' }).click()
  await expect(dialog).toBeHidden()
  const files = page.getByRole('list', { name: 'Přílohy aktivity Diktát po schůzce' })
  await files.getByRole('button', { name: /^Přehrát Hlasová poznámka/ }).click()
  const player = files.getByLabel(/^Přehrávač Hlasová poznámka/)
  await expect.poll(() => player.evaluate((a: HTMLAudioElement) => a.readyState >= 1 && a.duration > 0)).toBe(true)
  await expectAccessible(page)
})

test('přehrávač hlasové poznámky v časové ose na 320 px', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 })
  await open(page, EVA, 'Eva Malá')
  await page.getByRole('button', { name: 'Přehrát Hlasová poznámka 3. 12. 2026 14-10.wav' }).click()
  await expect(page.getByLabel('Přehrávač Hlasová poznámka 3. 12. 2026 14-10.wav')).toBeVisible()
  await expectReflow(page)
})
