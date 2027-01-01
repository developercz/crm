import { expect, test } from '@playwright/test'
import { expectAccessible, expectReflow, open } from './support'

// Segmenty a kampaně ve skutečném prohlížeči (ADR-288): WCAG 2.2 AA včetně kontrastu, reflow 320 CSS px a ovládání
// klávesnicí. Spouští se i s --repeat-each=3 kvůli stabilitě.

const SCREENS: [string, string][] = [
  ['/segments', 'Segmenty'],
  ['/segments/new', 'Nový segment'],
  ['/segments/9a500000-0000-4000-8000-000000000001', 'Velkoobchod'],
  ['/campaigns', 'Kampaně'],
  ['/campaigns/new', 'Nová kampaň'],
  ['/campaigns/9a600000-0000-4000-8000-000000000001', 'Prosincový newsletter'],
  ['/campaigns/9a600000-0000-4000-8000-000000000002', 'Lednová nabídka'],
]

for (const [path, heading] of SCREENS) {
  test(`obrazovka ${path} je přístupná a vejde se do 320 px`, async ({ page }) => {
    await open(page, path, heading)
    await expectAccessible(page)
    await page.setViewportSize({ width: 320, height: 640 })
    await expectReflow(page)
    await expectAccessible(page)
  })
}

test('editor segmentu z klávesnice: chyba u řádku, náhled počtu a uložení', async ({ page }) => {
  await open(page, '/segments/new', 'Nový segment')
  await page.getByRole('textbox', { name: /Název/ }).fill('Souhlas s newsletterem')
  await page.getByRole('combobox', { name: 'Pole podmínky 1' }).selectOption('attr.obrat')
  await page.getByRole('combobox', { name: 'Porovnání podmínky 1' }).selectOption('gte')
  await page.getByRole('textbox', { name: 'Hodnota podmínky 1' }).fill('mnoho')
  await page.getByRole('button', { name: 'Uložit' }).press('Enter')
  await expect(page.getByText('Hodnota neodpovídá typu pole.')).toBeVisible()
  await expectAccessible(page)
  await page.getByRole('textbox', { name: 'Hodnota podmínky 1' }).fill('100000')
  await page.getByRole('button', { name: 'Přidat skupinu' }).press('Enter')
  await page.getByRole('combobox', { name: 'Pole podmínky 2' }).selectOption('consent.newsletter')
  await page.getByRole('combobox', { name: 'Porovnání podmínky 2' }).selectOption('in')
  await page.getByText('Uděleno', { exact: true }).click()
  await expect(page.getByRole('checkbox', { name: 'Uděleno' })).toBeChecked()
  await page.setViewportSize({ width: 320, height: 640 })
  await expectReflow(page)
  await expectAccessible(page)
  await page.getByRole('combobox', { name: 'Účel souhlasu kampaně' }).selectOption('newsletter')
  await page.getByRole('button', { name: 'Spočítat odběratele' }).press('Enter')
  await expect(page.getByText(/^Podmínku splňuje/)).toBeVisible()
  await page.getByRole('button', { name: 'Uložit' }).press('Enter')
  await expect(page.getByRole('heading', { level: 1, name: 'Souhlas s newsletterem' })).toBeVisible()
})

test('průvodce kampaní až do naplánování a přehled s počty', async ({ page }) => {
  await open(page, '/campaigns/new', 'Nová kampaň')
  await page.getByRole('textbox', { name: /Název/ }).fill('Únorový newsletter')
  await page.getByRole('combobox', { name: 'Šablona' }).selectOption({ label: 'Prosincový newsletter' })
  await page.getByRole('button', { name: 'Pokračovat' }).click()
  await expect(page.getByRole('heading', { level: 2, name: 'Příjemci' })).toBeFocused()
  await page.getByRole('combobox', { name: 'Segment' }).selectOption({ label: 'Velkoobchod' })
  await page.getByRole('combobox', { name: /Účel souhlasu$/ }).selectOption('newsletter')
  await page.getByRole('button', { name: 'Spočítat odběratele' }).click()
  await expect(page.getByText(/^Kampaň by šla/)).toBeVisible()
  await expectAccessible(page)
  await page.getByRole('button', { name: 'Pokračovat' }).click()
  await page.getByText('Naplánovat na čas', { exact: true }).click()
  await expect(page.getByRole('radio', { name: 'Naplánovat na čas' })).toBeChecked()
  await page.getByLabel(/Datum a čas odeslání/).fill('2027-02-01T09:30')
  await page.setViewportSize({ width: 320, height: 640 })
  await expectReflow(page)
  await expectAccessible(page)
  await page.getByRole('button', { name: 'Uložit a naplánovat' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Únorový newsletter' })).toBeVisible()
  await expect(page.getByText('Naplánovaná')).toBeVisible()
  await expectAccessible(page)
})

test('zrušení kampaně v dialogu z klávesnice, fokus se po zavření vrátí', async ({ page }) => {
  await open(page, '/campaigns/9a600000-0000-4000-8000-000000000002', 'Lednová nabídka')
  const trigger = page.getByRole('button', { name: 'Zrušit kampaň' })
  await trigger.focus()
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('dialog', { name: 'Zrušit kampaň' })
  await expect(dialog).toBeVisible()
  await expectAccessible(page, '[role="dialog"]')
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(trigger).toBeFocused()
})

test('přehled kampaně ukáže kliknutí a otevření se strojovými zvlášť, přístupně i na 320 px (M9)', async ({ page }) => {
  await open(page, '/campaigns/9a600000-0000-4000-8000-000000000001', 'Prosincový newsletter')
  const overview = page.getByRole('region', { name: 'Přehled' })
  await expect(overview.getByRole('heading', { level: 3, name: 'Kliknutí a otevření' })).toBeVisible()
  await expect(overview.getByText(/Měřených zpráv: 512/)).toBeVisible()
  await expect(overview.getByText('Kliknutí skenerů', { exact: true })).toBeVisible()
  await expect(overview.getByText('Strojová otevření', { exact: true })).toBeVisible()
  await expect(overview.getByText(/Otevření jsou jen orientační/)).toBeVisible()
  await expectAccessible(page)
  await page.setViewportSize({ width: 320, height: 640 })
  await expectReflow(page)
  await expectAccessible(page)
})
