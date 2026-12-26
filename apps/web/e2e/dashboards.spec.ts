import { expect, test, type Page } from '@playwright/test'
import { expectAccessible, expectReflow, open } from './support'

// Grafy reportů a nástěnky nad ukázkou (R4, ADR-189 až ADR-192): tvorba grafu, nástěnka se vzorovými díly, filtr a nová
// nástěnka. Ukázka má router v paměti, filtr v adrese proto ověřují testy v jsdom. Spouští se i s --repeat-each=3, testy proto nesdílejí stav a každý začíná čerstvou ukázkou.
const SAMPLE = '/dashboards/a4000000-0000-4000-8000-000000000201'

async function choose(page: Page, label: RegExp, option: string | RegExp) {
  await page.getByRole('button', { name: label }).click()
  await page.getByRole('option', { name: option, exact: typeof option === 'string' }).click()
}

test('nový report se sloupcovým grafem: náhled, klávesnice, uložení a přepnutí na tabulku', async ({ page }) => {
  await open(page, '/reports/new?entity=deal', 'Nový report')
  await page.getByRole('button', { name: 'Přidat úroveň seskupení' }).click()
  await choose(page, /Úroveň 1$/, 'Stav')
  await choose(page, /Podoba výsledku$/, 'Sloupcový graf')
  await page.getByRole('button', { name: 'Zobrazit náhled' }).click()
  const chart = page.getByRole('img', { name: /Náhled reportu: Obchody: Počet záznamů/ })
  await expect(chart).toBeVisible()
  const explore = page.getByRole('group', { name: /Náhled reportu/ })
  await explore.focus()
  await page.keyboard.press('ArrowRight')
  await expect(page.getByText(/^Otevřený: \d+$/)).toBeVisible()
  await expectAccessible(page)

  await page.getByRole('button', { name: 'Uložit report' }).click()
  const dialog = page.getByRole('dialog', { name: 'Uložit nový report' })
  await dialog.getByRole('textbox', { name: /Název reportu/ }).fill('Obchody podle stavu')
  await dialog.getByRole('button', { name: 'Uložit' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Obchody podle stavu' })).toBeVisible()
  await expect(page.getByRole('img', { name: /Obchody podle stavu: Počet záznamů/ })).toBeVisible()
  await page.getByRole('radio', { name: 'Tabulka' }).click()
  await expect(page.getByRole('table', { name: 'Obchody podle stavu' })).toBeVisible()
  await page.getByRole('radio', { name: 'Graf' }).click()
  await expectAccessible(page)
  await page.setViewportSize({ width: 320, height: 640 })
  await expectReflow(page)
  await expectAccessible(page)
})

test('vzorová nástěnka ukáže sloupcový, čárový a prstencový graf, číslo s trendem a tabulku', async ({ page }) => {
  await open(page, SAMPLE, 'Přehled obchodu')
  await expect(page.getByRole('img', { name: /Pipeline podle fáze/ })).toBeVisible()
  await expect(page.getByRole('img', { name: /Vyhrané obchody podle měsíce/ })).toBeVisible()
  await expect(page.getByRole('img', { name: /Aktivity podle druhu/ })).toBeVisible()
  await expect(page.getByRole('figure', { name: /Otevřené obchody za měsíc/ })).toBeVisible()
  await expect(page.getByRole('table', { name: 'Otevřené obchody aktivních firem podle fáze' })).toBeVisible()
  await expect(page.getByRole('list', { name: 'Legenda' }).first()).toBeVisible()
  await expectAccessible(page)
  await page.getByRole('button', { name: 'Obnovit' }).click()
  await expect(page.getByRole('img', { name: /Pipeline podle fáze/ })).toBeVisible()
  await page.setViewportSize({ width: 320, height: 640 })
  await expectReflow(page)
  await expectAccessible(page)
})

test('filtr nástěnky platí tlačítkem a nepoužitou část ukáže u dílu, výchozí filtr ho zruší', async ({ page }) => {
  await open(page, SAMPLE, 'Přehled obchodu')
  await expect(page.getByRole('img', { name: /Pipeline podle fáze/ })).toBeVisible()
  const summary = page.locator('summary', { hasText: 'Filtr nástěnky' })
  await summary.click()
  await choose(page, /Vlastník$/, 'Já')
  await choose(page, /Období$/, 'Tento rok')
  await page.getByRole('button', { name: 'Použít filtr' }).click()
  await expect(summary).toHaveText('Filtr nástěnky (použitý)')
  await expect(page.getByText(/Na tento díl se nepoužil filtr: období/)).toBeVisible()
  await expectAccessible(page)
  await page.getByRole('button', { name: 'Výchozí filtr nástěnky' }).click()
  await expect(summary).toHaveText('Filtr nástěnky')
  await expect(page.getByText(/Na tento díl se nepoužil filtr/)).toHaveCount(0)
})

test('nová soukromá nástěnka ze dvou reportů a její zobrazení', async ({ page }) => {
  await open(page, '/dashboards', 'Nástěnky')
  await page.getByRole('button', { name: 'Nová nástěnka' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Nová nástěnka' })).toBeVisible()
  await page.getByRole('textbox', { name: /Název nástěnky/ }).fill('Můj přehled')
  for (const name of ['Pipeline podle fáze', 'Otevřené obchody za měsíc']) {
    await choose(page, /Report$/, name)
    await page.getByRole('button', { name: 'Přidat díl' }).click()
  }
  await page.getByRole('button', { name: 'Posunout díl Otevřené obchody za měsíc výš' }).click()
  await expectAccessible(page)
  await page.getByRole('button', { name: 'Uložit nástěnku' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Můj přehled' })).toBeVisible()
  await expect(page.getByText('Jen já')).toBeVisible()
  await expect(page.getByRole('img', { name: /Pipeline podle fáze/ })).toBeVisible()
  await expect(page.getByRole('figure', { name: /Otevřené obchody za měsíc/ })).toBeVisible()
})
