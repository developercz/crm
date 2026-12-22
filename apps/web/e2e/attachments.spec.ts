import { expect, test } from '@playwright/test'
import { expectAccessible, expectReflow, open } from './support'

const EVA = '/contacts/20000000-0000-4000-8000-000000000001'

test('poznámka se souborem: výběr klávesnicí, nahrání po uložení a příloha v časové ose (ADR-51, ADR-106)', async ({ page }) => {
  await open(page, EVA, 'Eva Malá')
  await expect(page.getByRole('button', { name: 'Stáhnout tabule po schůzce.jpg' })).toBeVisible()
  const add = page.getByRole('button', { name: 'Přidat poznámku' })
  await add.click()
  const dialog = page.getByRole('dialog', { name: 'Poznámka' })
  await dialog.getByRole('textbox', { name: 'Předmět' }).fill('Fotka smlouvy')
  // Výběr souboru otevře systémový dialog, test ho obslouží přes událost filechooser.
  const chooser = page.waitForEvent('filechooser')
  await dialog.getByRole('button', { name: 'Přidat soubor' }).focus()
  await page.keyboard.press('Enter')
  await (await chooser).setFiles({ name: 'smlouva-foto.png', mimeType: 'image/png', buffer: Buffer.from('obrazek') })
  await expect(dialog.getByText('smlouva-foto.png')).toBeVisible()
  await expectAccessible(page, '[role="dialog"]')
  await dialog.getByRole('button', { name: 'Uložit' }).click()
  await expect(dialog).toBeHidden()
  await expect(add).toBeFocused()
  await expect(page.getByRole('list', { name: 'Přílohy aktivity Fotka smlouvy' }).getByRole('button', { name: 'Stáhnout smlouva-foto.png' })).toBeVisible()
  await expectAccessible(page)
})

test('přílohy v časové ose a v panelu se vejdou do šířky 320 px (WCAG 1.4.10)', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 })
  await open(page, EVA, 'Eva Malá')
  await expect(page.getByRole('button', { name: 'Stáhnout tabule po schůzce.jpg' })).toBeVisible()
  await expectReflow(page)
  await page.getByRole('tab', { name: 'Přílohy' }).click()
  await expect(page.getByRole('rowheader', { name: 'vizitka Eva Malá.jpg' })).toBeVisible()
  await expectReflow(page)
})
