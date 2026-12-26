import { expect, test, type Page } from '@playwright/test'
import { expectAccessible, expectReflow, open } from './support'

// Reporty nad ukázkou (R3, ADR-183 až ADR-187): tvorba s filtrem přes odkaz, náhled, uložení, spuštění a sdílení s týmem.
// Firmu 06 v ukázce vlastní kolega a Jana u ní má obchod Rozšíření úložiště, filtr přes firmu ho proto nevrátí.
const SAVED = 'a2000000-0000-4000-8000-000000000101'

async function choose(page: Page, label: RegExp, option: string | RegExp, scope = page.locator('body')) {
  await scope.getByRole('button', { name: label }).click()
  await page.getByRole('option', { name: option, exact: typeof option === 'string' }).click()
}

test('nový souhrn obchodů s filtrem přes firmu: náhled, uložení a spuštění uloženého reportu', async ({ page }) => {
  await open(page, '/reports', 'Reporty')
  await page.getByRole('button', { name: 'Nový report' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Nový report' })).toBeVisible()
  await choose(page, /Záznamy$/, 'Obchody')
  await choose(page, /Výpočet$/, 'Součet')
  await choose(page, /Z pole$/, 'Částka')
  await page.getByRole('button', { name: 'Přidat úroveň seskupení' }).click()
  await choose(page, /Úroveň 1$/, 'Fáze')
  await page.getByRole('button', { name: 'Přidat filtr' }).click()
  await choose(page, /Pole$/, 'Firma › Stav')
  await choose(page, /Hodnota$/, 'Aktivní')
  await page.getByRole('button', { name: 'Zobrazit náhled' }).click()
  const preview = page.getByRole('table', { name: 'Náhled reportu: Obchody' })
  await expect(preview.getByRole('rowheader', { name: 'Celkem' })).toBeVisible()
  await expect(page.getByText(/Částky výpočtů jsou v měně CZK/)).toBeVisible()
  await expectAccessible(page)

  await page.getByRole('button', { name: 'Uložit report' }).click()
  const dialog = page.getByRole('dialog', { name: 'Uložit nový report' })
  await dialog.getByRole('textbox', { name: /Název reportu/ }).fill('Obchody aktivních firem')
  await dialog.getByRole('button', { name: 'Uložit' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Obchody aktivních firem' })).toBeVisible()
  const result = page.getByRole('table', { name: 'Obchody aktivních firem' })
  await expect(result.getByRole('columnheader', { name: 'Součet: Částka' })).toBeVisible()
  await expect(page.getByText('Jen já')).toBeVisible()
  await expectAccessible(page)
  await page.getByRole('button', { name: 'Spustit znovu' }).click()
  await expect(result).toBeVisible()
  await page.setViewportSize({ width: 320, height: 640 })
  await expectReflow(page)
  await expectAccessible(page)
})

test('seznam obchodů přes odkaz nevrátí obchod u firmy mimo rozsah dat', async ({ page }) => {
  await open(page, '/reports/new?entity=deal', 'Nový report')
  await page.getByRole('radiogroup', { name: 'Podoba reportu' }).getByText('Seznam záznamů').click()
  await page.getByRole('button', { name: 'Zobrazit náhled' }).click()
  const all = page.getByRole('table', { name: /Náhled reportu/ })
  await expect(all.getByRole('rowheader', { name: 'Rozšíření úložiště' })).toBeVisible()
  await page.getByRole('button', { name: 'Přidat filtr' }).click()
  await choose(page, /Pole$/, 'Firma › Stav')
  await choose(page, /Podmínka$/, 'není')
  await choose(page, /Hodnota$/, 'Archivovaná')
  await page.getByRole('button', { name: 'Zobrazit náhled' }).click()
  await expect(all.getByRole('rowheader', { name: 'Servis', exact: true })).toBeVisible()
  await expect(all.getByRole('rowheader', { name: 'Rozšíření úložiště' })).toHaveCount(0)
})

test('sdílení reportu s týmem a jeho nalezení v pohledu Reporty týmu', async ({ page }) => {
  await open(page, '/reports/new?entity=lead', 'Nový report')
  await page.getByRole('button', { name: 'Přidat úroveň seskupení' }).click()
  await choose(page, /Úroveň 1$/, 'Zdroj')
  await page.getByRole('button', { name: 'Uložit report' }).click()
  const dialog = page.getByRole('dialog', { name: 'Uložit nový report' })
  await dialog.getByRole('textbox', { name: /Název reportu/ }).fill('Leady týmu podle zdroje')
  await dialog.getByRole('radiogroup', { name: 'Kdo report uvidí' }).getByText('Můj tým').click()
  await expect(dialog.getByRole('button', { name: /Tým$/ })).toContainText('Prodej Praha')
  await expectAccessible(page)
  await dialog.getByRole('button', { name: 'Uložit' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Leady týmu podle zdroje' })).toBeVisible()
  await expect(page.getByText('Můj tým', { exact: true })).toBeVisible()
  await page.getByRole('link', { name: 'Reporty' }).click()
  await choose(page, /Pohled$/, 'Reporty týmu')
  await expect(page.getByRole('row', { name: /Leady týmu podle zdroje/ })).toBeVisible()
  await expect(page.getByRole('row', { name: /Otevřené obchody aktivních firem/ })).toHaveCount(0)
})

test('úprava uloženého firemního reportu a uložení jako nový soukromý', async ({ page }) => {
  await open(page, `/reports/${SAVED}`, 'Otevřené obchody aktivních firem podle fáze')
  await expect(page.getByRole('table', { name: 'Otevřené obchody aktivních firem podle fáze' })).toBeVisible()
  await expect(page.getByText(/Některé kurzy jsou předběžné|přepočtené kurzem ČNB/).first()).toBeVisible()
  await page.getByRole('button', { name: 'Upravit report' }).click()
  await expect(page.getByRole('heading', { level: 1, name: /Úprava reportu/ })).toBeVisible()
  await expect(page.getByRole('button', { name: /Záznamy$/ })).toBeDisabled()
  await page.getByRole('button', { name: 'Uložit jako nový' }).click()
  const dialog = page.getByRole('dialog', { name: 'Uložit nový report' })
  await expect(dialog.getByRole('textbox', { name: /Název reportu/ })).toHaveValue('Otevřené obchody aktivních firem podle fáze (kopie)')
  await dialog.getByRole('button', { name: 'Uložit' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Otevřené obchody aktivních firem podle fáze (kopie)' })).toBeVisible()
  await expect(page.getByText('Jen já')).toBeVisible()
})
