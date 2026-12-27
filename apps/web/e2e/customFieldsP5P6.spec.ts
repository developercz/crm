import { expect, test } from '@playwright/test'
import { expectAccessible, open } from './support'

// Mapování vlastních polí v importu, výběr záznamu v editoru pravidel, sloučení vlastních polí a historie změn hodnot
// ve skutečném prohlížeči (ADR-204, ADR-205, ADR-207, ADR-209). Ukázka drží data jen v paměti stránky.

test('admin namapuje vlastnost zdroje na vlastní pole a uloží mapování', async ({ page }) => {
  await open(page, '/settings/import/sources/hubspot', 'Nastavení')
  const section = page.getByRole('region', { name: 'Vlastní pole' })
  await expect(section.getByRole('button', { name: /Vlastnost ve zdroji, mapování 1/ })).toContainText('Odvětví (industry)')
  await section.getByRole('button', { name: 'Přidat mapování vlastního pole' }).click()
  await section.getByRole('button', { name: /Druh záznamu, mapování 2/ }).click()
  await page.getByRole('option', { name: 'Kontakty' }).click()
  await section.getByRole('button', { name: /Vlastnost ve zdroji, mapování 2/ }).click()
  await page.getByRole('option', { name: 'Datum narození (date_of_birth)' }).click()
  await section.getByRole('button', { name: /Vlastní pole v CRM, mapování 2/ }).click()
  await page.getByRole('option', { name: 'Datum narození' }).click()
  await expect(section.getByText(/Pole nese osobní údaj/)).toBeVisible()
  await expectAccessible(page)
  await page.getByRole('button', { name: 'Uložit mapování' }).click()
  await expect(page.getByText(/Mapování verze 2/)).toBeVisible()
})

test('zkušební běh ukáže přehled porušení pravidel s odkazem na pravidla', async ({ page }) => {
  await open(page, '/settings/import/runs/a1000000-0000-4000-8000-000000000001', 'Nastavení')
  const table = page.getByRole('table', { name: 'Porušení validačních pravidel' })
  await expect(table.getByRole('rowheader', { name: 'Firma s oborem' })).toBeVisible()
  await page.getByRole('link', { name: 'Otevřít validační pravidla' }).click()
  await expect(page.getByRole('heading', { level: 2, name: 'Validační pravidla' })).toBeVisible()
})

test('admin vybere firmu hledáním v podmínce pravidla kontaktu', async ({ page }) => {
  await open(page, '/settings/validation-rules', 'Nastavení')
  await page.getByRole('tab', { name: 'Kontakty' }).click()
  await page.getByRole('button', { name: 'Přidat pravidlo' }).click()
  const dialog = page.getByRole('dialog', { name: /Nové pravidlo/ })
  await dialog.getByRole('textbox', { name: /^Název/ }).fill('Kontakty jen u Firmy 02')
  await dialog.getByRole('button', { name: /Pole podmínky 1/ }).click()
  await page.getByRole('option', { name: 'Firma', exact: true }).click()
  await dialog.getByRole('button', { name: /Porovnání podmínky 1/ }).click()
  await page.getByRole('option', { name: 'je rovno' }).click()
  await dialog.getByRole('combobox', { name: 'Hodnota podmínky 1' }).fill('Firma 02')
  await page.getByRole('option', { name: /Firma 02/ }).click()
  await dialog.getByRole('button', { name: /Chybu ukázat u pole/ }).click()
  await page.getByRole('option', { name: 'Firma', exact: true }).click()
  await dialog.getByRole('textbox', { name: /^Text chyby/ }).fill('Jen u Firmy 02')
  await expectAccessible(page)
  await dialog.getByRole('button', { name: 'Uložit' }).click()
  await expect(page.getByRole('rowheader', { name: 'Kontakty jen u Firmy 02' })).toBeVisible()
})

test('sloučení kontaktů s volbou hodnoty vlastního pole a historie přeživšího', async ({ page }) => {
  await open(page, '/duplicates', 'Duplicity')
  const card = page.getByRole('listitem', { name: /duplicita kontaktu/ })
  const group = card.getByRole('radiogroup', { name: 'Hodnota pole Datum narození' })
  await expect(group.getByText(/vyplněno/).first()).toBeVisible()
  await group.getByText('Nový záznam: vyplněno').click()
  await expect(group.getByRole('radio', { name: /Nový záznam/ })).toBeChecked()
  await expectAccessible(page)
  await card.getByRole('button', { name: 'Sloučit' }).click()
  await expect(page.getByRole('listitem', { name: /duplicita kontaktu/ })).toHaveCount(0)
  // Data ukázky jsou jen v paměti stránky, na kontakt se proto jde globálním hledáním, ne novým načtením.
  await page.keyboard.press('Control+k')
  const search = page.getByRole('dialog', { name: 'Globální hledání' })
  await page.keyboard.type('malá')
  await expect(search.getByRole('group', { name: 'Kontakty' })).toBeVisible()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('heading', { level: 1, name: 'Eva Malá' })).toBeVisible()
  await page.getByRole('button', { name: 'Historie změn vlastních polí' }).click()
  await expect(page.getByText(/sloučení duplicit/)).toBeVisible()
  await expect(page.getByText('hodnota osobního údaje je skrytá')).toBeVisible()
})
