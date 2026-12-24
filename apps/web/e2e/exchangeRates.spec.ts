import { expect, test, type Page } from '@playwright/test'
import { expectAccessible, expectReflow, open } from './support'

// Kurzy ČNB nad ukázkou (ADR-177). Den je pevně 24. 12. 2026 v 10:00, Štědrý den: ČNB nevyhlašuje, poslední lístek je
// z 23. 12. a kurz pro dnešek je předběžný. Pevné je jen Date, časovače běží, takže pracovník ručních stažení v ukázce
// posouvá stažení každou sekundu a obrazovka si stav dotazuje sama.
async function openRates(page: Page) {
  await page.clock.setFixedTime(new Date('2026-12-24T10:00:00+01:00'))
  await open(page, '/settings/exchange-rates', 'Nastavení')
  await expect(page.getByRole('heading', { level: 2, name: 'Kurzy měn' })).toBeVisible()
  await expect(page.getByRole('region', { name: 'Kurzy k datu' }).getByRole('rowheader', { name: 'EUR' })).toBeVisible()
}

test('přepočet měn s použitým kurzem a předběžným kurzem', async ({ page }) => {
  await openRates(page)
  const form = page.getByRole('region', { name: 'Přepočet měn' })
  await form.getByRole('textbox', { name: 'Částka' }).fill('2 500')
  await form.getByLabel('Datum', { exact: true }).fill('2026-12-22')
  await form.getByRole('button', { name: 'Přepočítat' }).click()
  const output = form.locator('output')
  await expect(output).toContainText('2 500,00 €')
  await expect(output).toContainText(/= [\d\s]+,\d{2}\sKč/)
  await expect(output).toContainText('Podle lístku ze dne 22. 12. 2026.')
  await expect(output).not.toContainText('Předběžný kurz')
  await expectAccessible(page)

  // Kurz japonského jenu platí za 100 jednotek, dnešek je předběžný.
  await form.getByRole('button', { name: /Z měny/ }).click()
  await page.getByRole('option', { name: /JPY – japonský jen/ }).click()
  await form.getByLabel('Datum', { exact: true }).fill('2026-12-24')
  await form.getByRole('button', { name: 'Přepočítat' }).click()
  await expect(output).toContainText('Předběžný kurz')
  await expect(output).toContainText('Podle lístku ze dne 23. 12. 2026.')
  await expect(output).toContainText(/Kurz 1 JPY = 0,\d{4,6} CZK/)
  await page.setViewportSize({ width: 320, height: 640 })
  await expectReflow(page)
  await expectAccessible(page)
})

test('ruční stažení dnešního lístku a doplnění chybějící historie se stavem úlohy', async ({ page }) => {
  await openRates(page)
  const fetches = page.getByRole('region', { name: 'Ruční stažení kurzů' })
  await fetches.getByRole('button', { name: 'Stáhnout dnešní lístek' }).click()
  const dialog = page.getByRole('alertdialog', { name: 'Stáhnout dnešní lístek' })
  await expect(dialog).toBeVisible()
  await expectAccessible(page)
  await dialog.getByRole('button', { name: 'Stáhnout dnešní lístek' }).click()
  await expect(dialog).toBeHidden()
  const status = fetches.getByRole('status')
  await expect(status).toContainText('Stažení je dokončené.')
  await expect(fetches.getByRole('grid', { name: 'Historie ručních stažení' }).getByRole('row')).toHaveCount(4)

  // Den před historií chybí, správce ho doplní z hlášení u tabulky.
  const rates = page.getByRole('region', { name: 'Kurzy k datu' })
  await rates.getByLabel('Datum', { exact: true }).fill('2026-09-07')
  await expect(rates.getByText('Kurzy k 7. 9. 2026 chybí.')).toBeVisible()
  await rates.getByRole('button', { name: 'Doplnit kurzy k tomuto dni' }).click()
  await expect(fetches.getByLabel('Od', { exact: true })).toBeFocused()
  await expect(fetches.getByLabel('Do', { exact: true })).toHaveValue('2026-09-07')
  await fetches.getByLabel('Do', { exact: true }).fill('2026-09-14')
  await fetches.getByRole('button', { name: 'Doplnit kurzy' }).click()
  await page.getByRole('alertdialog', { name: 'Doplnit kurzy za období' }).getByRole('button', { name: 'Doplnit kurzy' }).click()
  await expect(status).toContainText('Stažení je dokončené.')
  await expect(status).toContainText('6 lístků, 180 nových kurzů, 0 opravených, 8 potvrzených dnů')
  await expect(rates.getByRole('rowheader', { name: 'EUR' })).toBeVisible()
  await expectAccessible(page)
  await page.setViewportSize({ width: 320, height: 640 })
  await expectReflow(page)
  await expectAccessible(page)
})
