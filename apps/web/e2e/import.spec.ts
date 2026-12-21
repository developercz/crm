import { expect, test } from '@playwright/test'
import { expectAccessible, expectReflow, open } from './support'

// Import dat nad ukázkou (ADR-143): mapování, zkušební běh s průběhem a výsledkem, ostrý běh s potvrzením a jen jeden
// ostrý běh ze zkušebního (ADR-160).
// Ukázka má pracovníka běhů, který každou sekundu posune běh o jeden stav, obrazovka si stav dotazuje sama.
test('průchod importu: mapování, zkušební běh, výsledek a ostrý běh', async ({ page }) => {
  await open(page, '/settings/import', 'Nastavení')
  await expect(page.getByRole('heading', { level: 2, name: 'Import dat' })).toBeVisible()
  await expect(page.getByRole('grid', { name: 'Historie běhů' }).getByRole('row')).toHaveCount(3)
  await expectAccessible(page)
  await page.getByRole('link', { name: 'Mapování a spuštění: HubSpot' }).click()

  await expect(page.getByRole('heading', { level: 2, name: 'Import ze zdroje HubSpot' })).toBeVisible()
  await expect(page.getByText(/Nemapováno: 1 otevřená fáze obchodů, 1 fáze leadů, 2 vlastníci/)).toBeVisible()
  await expectAccessible(page)

  const choose = async (select: RegExp, option: string) => {
    await page.getByRole('button', { name: select }).click()
    await page.getByRole('option', { name: option, exact: true }).click()
  }
  await choose(/Fáze v CRM pro Smlouva odeslána/, 'Prodej · Jednání')
  // Výběr jde ovládat klávesnicí: Enter otevře nabídku, šipky vyberou stav leadu.
  await page.getByRole('button', { name: /Stav leadu v CRM pro Bez zájmu/ }).focus()
  await page.keyboard.press('Enter')
  await page.getByRole('option', { name: 'Diskvalifikovaný' }).press('Enter')
  await expect(page.getByRole('button', { name: /Stav leadu v CRM pro Bez zájmu/ })).toContainText('Diskvalifikovaný')
  await expect(page.getByRole('button', { name: 'Uložit mapování' })).toBeDisabled()
  await choose(/Důvod diskvalifikace pro Bez zájmu/, 'Ztracený zájem')
  await choose(/Uživatel CRM pro Petr Svoboda/, 'Petr Svoboda')
  await choose(/Uživatel CRM pro byvaly@example.cz/, 'Jana Nováková')
  await expect(page.getByText('Všechny fáze a vlastníci zdroje jsou namapovaní.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Spustit zkušební běh' })).toBeDisabled()
  await page.getByRole('button', { name: 'Uložit mapování' }).click()
  await expect(page.getByText(/Mapování verze 2/)).toBeVisible()

  await page.setViewportSize({ width: 320, height: 640 })
  await expectReflow(page)
  await expectAccessible(page)
  await page.setViewportSize({ width: 1440, height: 900 })

  await page.getByRole('button', { name: 'Spustit zkušební běh' }).click()
  await expect(page.getByRole('heading', { level: 2, name: 'Zkušební běh ze zdroje HubSpot' })).toBeVisible()
  await expect(page.getByRole('status')).toContainText('Dokončeno')
  const counts = page.getByRole('table', { name: 'Počty po druzích záznamů' })
  await expect(counts.getByRole('columnheader', { name: 'Založí se' })).toBeVisible()
  await expect(counts.getByRole('row', { name: /Kontakty/ })).toContainText('401')
  const issues = page.getByRole('grid', { name: 'Problémy (55)' })
  await expect(issues.getByRole('row')).toHaveCount(51)
  await page.getByRole('button', { name: 'Načíst další' }).click()
  await expect(issues.getByRole('row')).toHaveCount(56)
  await expectAccessible(page)
  await page.setViewportSize({ width: 320, height: 640 })
  await expectReflow(page)
  await expectAccessible(page)
  await page.setViewportSize({ width: 1440, height: 900 })

  await page.getByRole('button', { name: 'Spustit ostrý běh' }).click()
  const dialog = page.getByRole('alertdialog', { name: 'Spustit ostrý běh?' })
  await expect(dialog).toContainText('podle mapování verze 2')
  await expectAccessible(page)
  await dialog.getByRole('button', { name: 'Spustit ostrý běh' }).click()
  await expect(page.getByRole('heading', { level: 2, name: 'Ostrý běh ze zdroje HubSpot' })).toBeVisible()
  await expect(page.getByRole('status')).toContainText('Dokončeno')
  await expect(page.getByRole('table', { name: 'Počty po druzích záznamů' }).getByRole('columnheader', { name: 'Založeno' })).toBeVisible()
  // Ze zkušebního běhu jen jeden ostrý běh (ADR-160): zkušební běh místo tlačítka odkáže na vzniklý ostrý běh.
  await page.getByRole('link', { name: 'Zobrazit zkušební běh' }).click()
  await expect(page.getByRole('heading', { level: 2, name: 'Zkušební běh ze zdroje HubSpot' })).toBeVisible()
  await expect(page.getByText(/Z tohoto zkušebního běhu už ostrý běh vznikl/)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Spustit ostrý běh' })).toHaveCount(0)
  await expectAccessible(page)
  await page.getByRole('link', { name: 'Otevřít ostrý běh' }).click()
  await expect(page.getByRole('heading', { level: 2, name: 'Ostrý běh ze zdroje HubSpot' })).toBeVisible()
  await page.getByRole('link', { name: 'Zpět na import dat' }).click()
  await expect(page.getByRole('grid', { name: 'Historie běhů' }).getByRole('row')).toHaveCount(5)
})
