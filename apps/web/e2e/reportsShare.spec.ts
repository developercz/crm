import { readFile } from 'node:fs/promises'
import { expect, test, type Page } from '@playwright/test'
import { expectAccessible, expectReflow, open } from './support'

// Export, sdílení a předání reportu a pevné období nástěnky nad ukázkou (ADR-193 až ADR-195). Spouští se i s
// --repeat-each=3, testy proto nesdílejí stav a každý začíná čerstvou ukázkou.
const PIPELINE = '/reports/a2000000-0000-4000-8000-000000000102'
const SAMPLE = '/dashboards/a4000000-0000-4000-8000-000000000201'

async function choose(page: Page, label: RegExp, option: string | RegExp) {
  await page.getByRole('button', { name: label }).first().click()
  await page.getByRole('option', { name: option, exact: typeof option === 'string' }).click()
}

test('export reportu do CSV stáhne soubor bez vzorců a oznámí ho', async ({ page }) => {
  await open(page, PIPELINE, 'Pipeline podle fáze')
  await page.getByRole('button', { name: 'Exportovat' }).click()
  const dialog = page.getByRole('dialog', { name: 'Export reportu' })
  await dialog.getByText('CSV pro další zpracování').click()
  await expect(dialog.getByRole('radio', { name: /CSV/ })).toBeChecked()
  const download = page.waitForEvent('download')
  await dialog.getByRole('button', { name: 'Stáhnout soubor' }).click()
  const file = await download
  // Název souboru z Content-Disposition ukazuje hlášení. Prohlížeč v testu u názvu s diakritikou hlásí obecný název.
  const text = await readFile((await file.path())!, 'utf8')
  expect(text.startsWith('\ufeff')).toBe(true)
  expect(text).toContain('stage_id')
  await expect(page.getByRole('status').filter({ hasText: /^Soubor Pipeline podle fáze-\d{4}-\d{2}-\d{2}\.csv je stažený\.$/ })).toBeVisible()
  await expectAccessible(page)
})

test('odkaz na report jde do schránky a kopie se otevře jako vlastní soukromý report', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await open(page, PIPELINE, 'Pipeline podle fáze')
  await page.getByRole('button', { name: 'Kopírovat odkaz' }).click()
  await expect(page.getByText(/uvidí jen svá data/)).toBeVisible()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('/reports/a2000000-0000-4000-8000-000000000102')
  await page.getByRole('button', { name: 'Vytvořit kopii' }).click()
  await expect(page.getByText('Jen já')).toBeVisible()
  await expect(page.getByRole('heading', { level: 1, name: 'Pipeline podle fáze' })).toBeVisible()
  await expectAccessible(page)
  await page.setViewportSize({ width: 320, height: 640 })
  await expectReflow(page)
})

test('předání vlastnictví kopie kolegovi vrátí na seznam a report už v něm není', async ({ page }) => {
  await open(page, PIPELINE, 'Pipeline podle fáze')
  await page.getByRole('button', { name: 'Vytvořit kopii' }).click()
  await expect(page.getByText('Jen já')).toBeVisible()
  await page.getByRole('button', { name: 'Předat vlastnictví' }).click()
  const dialog = page.getByRole('dialog', { name: 'Předat report' })
  await expect(dialog.getByText(/uvidí jen nový vlastník/)).toBeVisible()
  await choose(page, /Nový vlastník/, 'Petr Svoboda')
  await expectAccessible(page)
  await dialog.getByRole('button', { name: 'Předat' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Reporty' })).toBeVisible()
  await choose(page, /Pohled/, 'Moje reporty')
  await expect(page.getByText('Zatím nemáte žádný vlastní report.')).toBeVisible()
})

test('nástěnka s pevným obdobím: chybné pořadí neprojde, platné období se použije na díly', async ({ page }) => {
  await open(page, SAMPLE, 'Přehled obchodu')
  await expect(page.getByRole('img', { name: /Pipeline podle fáze/ })).toBeVisible()
  const summary = page.locator('summary', { hasText: 'Filtr nástěnky' })
  await summary.click()
  await choose(page, /Období/, 'Pevné období od do')
  await page.getByLabel(/^Od/).fill('2026-12-31')
  await page.getByLabel(/^Do/).fill('2026-01-01')
  await page.getByRole('button', { name: 'Použít filtr' }).click()
  await expect(page.getByText('Začátek období musí být nejpozději v den konce.')).toBeVisible()
  await page.getByLabel(/^Od/).fill('2026-01-01')
  await page.getByLabel(/^Do/).fill('2026-12-31')
  await page.getByRole('button', { name: 'Použít filtr' }).click()
  await expect(summary).toHaveText('Filtr nástěnky (použitý)')
  await expect(page.getByRole('img', { name: /Pipeline podle fáze/ })).toBeVisible()
  await expectAccessible(page)
  await page.setViewportSize({ width: 320, height: 640 })
  await expectReflow(page)
  await expectAccessible(page)
})
