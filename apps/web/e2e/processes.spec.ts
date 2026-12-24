import { expect, test, type Page } from '@playwright/test'
import { expectAccessible, expectReflow, open } from './support'

const LICENCE = '/deals/30000000-0000-4000-8000-000000000001'
const PRESALES = '/processes/70000000-0000-4000-8000-000000000011'
const APPROVAL = '/processes/70000000-0000-4000-8000-000000000012'
const LEGAL = '/processes/70000000-0000-4000-8000-000000000013'

const history = (page: Page) => page.getByRole('grid', { name: 'Historie' })
const levels = (page: Page) => page.getByRole('region', { name: 'Úrovně schválení' }).getByRole('listitem')
const status = (page: Page, text: string) => page.getByRole('article').locator('header').getByText(text, { exact: true })

test.describe('schválení slevy (UX 15 úloha 4, ADR-50, ADR-72)', () => {
  test('schválení na poslední úrovni pustí obchod přes bránu fáze', async ({ page }) => {
    await open(page, LICENCE, 'Licence')
    const bar = page.getByRole('navigation', { name: 'Pruh fází' })
    await bar.getByRole('button', { name: /Nabídka/ }).click()
    const gate = page.getByRole('status').filter({ hasText: 'Do vybrané fáze teď obchod nepustí brány:' })
    await expect(gate).toContainText('schválení slevy běží')
    await gate.getByRole('link', { name: 'otevřít podproces' }).click()

    await expect(page.getByRole('heading', { level: 1, name: 'Schválení slevy' })).toBeVisible()
    // Licenci vlastní Marie Horáková a žádost podal Petr Svoboda. Úroveň 1 schvaluje Jana jako nadřízená vlastnice (ADR-76).
    await expect(levels(page)).toHaveText(['úroveň 1 · přiděleno · Jana Nováková'])
    await expectAccessible(page)
    await page.getByRole('button', { name: 'Schválit' }).click()
    const dialog = page.getByRole('dialog', { name: 'Schválit slevu' })
    await expectAccessible(page, '[role="dialog"]')
    await dialog.getByRole('textbox', { name: /Komentář/ }).fill('Strategický zákazník')
    await dialog.getByRole('button', { name: 'Schválit' }).click()
    await expect(dialog).toBeHidden()
    await expect(status(page, 'Schválený')).toBeVisible()
    await expect(levels(page).nth(0)).toContainText('úroveň 1 · schváleno · Jana Nováková')
    await expect(levels(page).nth(0)).toContainText('Strategický zákazník')
    await expect(page.getByRole('button', { name: 'Schválit' })).toHaveCount(0)
    await expect(history(page)).toContainText('Rozhodnutí')
    await expectAccessible(page)

    // Zpět na obchod: brána Nabídky je splněná a přechod projde.
    await page.getByRole('link', { name: 'Licence' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Licence' })).toBeVisible()
    await expect(bar.getByRole('button', { name: /Nabídka/ })).not.toHaveAccessibleName(/Chybí/)
    await bar.getByRole('button', { name: /Nabídka/ }).click()
    await page.getByRole('button', { name: 'Přesunout do fáze Nabídka' }).click()
    await expect(bar.getByRole('button', { name: /^Nabídka\s*, aktuální fáze/ })).toHaveAttribute('aria-current', 'step')
    await expectAccessible(page)
  })

  test('zamítnutí s povinným komentářem nechá bránu zavřenou a nová žádost jde nadřízenému', async ({ page }) => {
    await open(page, APPROVAL, 'Schválení slevy')
    await page.getByRole('button', { name: 'Zamítnout' }).click()
    const dialog = page.getByRole('dialog', { name: 'Zamítnout slevu' })
    const comment = dialog.getByRole('textbox', { name: /Komentář/ })
    // Bez komentáře se zamítnutí neodešle a pole ohlásí chybu (ApprovalDecision).
    await dialog.getByRole('button', { name: 'Zamítnout' }).click()
    await expect(comment).toHaveAttribute('aria-invalid', 'true')
    await expect(comment).toBeFocused()
    await expectAccessible(page, '[role="dialog"]')
    await comment.fill('Sleva nad rámec ceníku')
    await dialog.getByRole('button', { name: 'Zamítnout' }).click()
    await expect(dialog).toBeHidden()
    await expect(status(page, 'Zamítnutý')).toBeVisible()
    await expect(levels(page).nth(0)).toContainText('úroveň 1 · zamítnuto · Jana Nováková')
    await expect(levels(page).nth(0)).toContainText('Sleva nad rámec ceníku')
    await expectAccessible(page)

    await page.getByRole('link', { name: 'Licence' }).click()
    const bar = page.getByRole('navigation', { name: 'Pruh fází' })
    await bar.getByRole('button', { name: /Nabídka/ }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Do vybrané fáze teď obchod nepustí brány:' })).toContainText('schválení slevy chybí')

    // Nová žádost: úrovně a snapshot z pravidel slev. Úroveň 1 by schvalovala Jana jako nadřízená vlastnice obchodu, žádost
    // ale podala ona, a proto úroveň eskaluje na dalšího nadřízeného v hierarchii (ADR-76, ADR-86).
    await page.getByRole('button', { name: 'Spustit podproces' }).click()
    const start = page.getByRole('dialog', { name: 'Spustit podproces' })
    await start.getByRole('button', { name: /Typ/ }).click()
    await page.getByRole('option', { name: 'Schválení slevy' }).click()
    await expectAccessible(page, '[role="dialog"]')
    await start.getByRole('button', { name: 'Spustit' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Schválení slevy' })).toBeVisible()
    await expect(page.getByRole('region', { name: 'Úrovně schválení' })).toContainText(/sleva 10\s?%/)
    await expect(levels(page)).toHaveText(['úroveň 1 · přiděleno · Petr Svoboda'])
    // Žadatel o své slevě nerozhoduje.
    await expect(page.getByRole('button', { name: 'Schválit' })).toHaveCount(0)
    await expectAccessible(page)
  })
})

test.describe('spuštění podprocesu (ADR-76, ADR-97)', () => {
  test('druhý předprodej na obchodu, kde jeden běží, se nespustí a dialog ukáže konflikt', async ({ page }) => {
    await open(page, LICENCE, 'Licence')
    await page.getByRole('button', { name: 'Spustit podproces' }).click()
    const start = page.getByRole('dialog', { name: 'Spustit podproces' })
    await start.getByRole('button', { name: 'Spustit' }).click()
    await expect(start.getByRole('alert')).toContainText('Podproces stejného typu už na záznamu běží')
    await expectAccessible(page, '[role="dialog"]')
    await expect(start).toBeVisible()
  })

  test('vlastník obchodu se jako řešitel nenabízí a předprodej s jiným řešitelem se spustí', async ({ page }) => {
    // Rozšíření úložiště vlastní Jana a žádný podproces na něm neběží.
    await open(page, '/deals/30000000-0000-4000-8000-000000000004', 'Rozšíření úložiště')
    await page.getByRole('button', { name: 'Spustit podproces' }).click()
    const start = page.getByRole('dialog', { name: 'Spustit podproces' })
    await start.getByRole('button', { name: /Řešitel/ }).click()
    // Lucie má crm:processes:write přes roli legal, předprodej ji ale podle rolí řešitelů definice nenabízí (ADR-175).
    await expect(page.getByRole('option')).toHaveText(['Podle pravidla definice', 'Petr Svoboda', 'Marie Horáková'])
    await page.getByRole('option', { name: 'Marie Horáková' }).click()
    await start.getByRole('button', { name: 'Spustit' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Předprodej' })).toBeVisible()
    await expect(page.getByText('řeší Marie Horáková')).toBeVisible()
    // Posouvá jen řešitelka, vlastnice obchodu ne.
    await expect(page.getByRole('button', { name: /Posunout/ })).toHaveCount(0)
    await expectAccessible(page)
  })
})

test.describe('detail podprocesu (UX 7)', () => {
  test('předprodej: posun fází až do dokončení a historie', async ({ page }) => {
    await open(page, PRESALES, 'Předprodej')
    await expectAccessible(page)
    const steps = page.getByRole('navigation', { name: 'Průběh podprocesu' })
    await page.getByRole('button', { name: 'Posunout do fáze Návrh' }).click()
    await expect(steps.locator('[aria-current="step"]')).toContainText('Návrh')
    await page.getByRole('button', { name: 'Posunout do fáze Dokončeno' }).click()
    await expect(status(page, 'Dokončený')).toBeVisible()
    await expect(steps.locator('[aria-current="step"]')).toContainText('Dokončeno')
    // Ukončený podproces nemá akce.
    await expect(page.getByRole('button', { name: /Posunout|Zrušit podproces|Přeřadit/ })).toHaveCount(0)
    await expect(history(page)).toContainText('Analýza → Návrh')
    await expect(history(page)).toContainText('Návrh → Dokončeno')
    await expectAccessible(page)
  })

  test('přeřazení řešitele s důvodem a zrušení podprocesu', async ({ page }) => {
    await open(page, PRESALES, 'Předprodej')
    await page.getByRole('button', { name: 'Přeřadit' }).click()
    const reassign = page.getByRole('dialog', { name: 'Přeřadit řešitele' })
    await expectAccessible(page, '[role="dialog"]')
    const assignee = reassign.getByRole('button', { name: /Nový řešitel/ })
    // Vlastnice obchodu Marie Horáková řešitelkou předprodeje být nesmí, dialog ji podle parent_owner_id nenabízí (ADR-97).
    await assignee.click()
    // Posuzovatelka smluv řešitelkou předprodeje být nesmí (ADR-175).
    await expect(page.getByRole('option')).toHaveText(['Jana Nováková', 'Petr Svoboda'])
    await page.getByRole('option', { name: 'Petr Svoboda' }).click()
    await reassign.getByRole('textbox', { name: /Důvod/ }).fill('Má kapacitu')
    await expectAccessible(page, '[role="dialog"]')
    await reassign.getByRole('button', { name: 'Přeřadit' }).click()
    await expect(reassign).toBeHidden()
    await expect(page.getByText('řeší Petr Svoboda')).toBeVisible()
    await expect(history(page)).toContainText('Přidělení')
    await expect(history(page)).toContainText('Má kapacitu')
    // Posouvá jen řešitel. Správce podprocesů může dál přeřadit nebo zrušit.
    await expect(page.getByRole('button', { name: /Posunout/ })).toHaveCount(0)

    await page.getByRole('button', { name: 'Zrušit podproces' }).click()
    const cancel = page.getByRole('dialog', { name: 'Zrušit podproces' })
    await expectAccessible(page, '[role="dialog"]')
    await cancel.getByRole('textbox', { name: /Důvod/ }).fill('Zákazník řešení odložil')
    await cancel.getByRole('button', { name: 'Zrušit podproces' }).click()
    await expect(cancel).toBeHidden()
    await expect(status(page, 'Zrušený')).toBeVisible()
    await expect(page.getByRole('button', { name: /Zrušit podproces|Přeřadit/ })).toHaveCount(0)
    await expect(history(page)).toContainText('Zákazník řešení odložil')
    await expectAccessible(page)
  })

  test('posuzovatelka s rolí legal najde právní kontrolu ve frontě a projde ji ručně až do dokončení (ADR-144, ADR-174)', async ({ page }) => {
    // Lucie má jen roli legal. Úvodní stránka je Ke zpracování, protože firmy číst nesmí, a navigace nabízí jen
    // Ke zpracování, Obchody a Nastavení s kurzy měn, které čte každý přihlášený. Vlastní obchody nemá, seznam obchodů
    // je proto prázdný.
    await open(page, '/', 'Ke zpracování', { as: 'legal' })
    const nav = page.getByRole('navigation', { name: 'Navigace' })
    await expect(nav.getByRole('link')).toHaveCount(3)
    await expect(nav.getByRole('link', { name: 'Nastavení' })).toBeVisible()
    await expect(nav.getByRole('link', { name: /Ke zpracování/ })).toBeVisible()
    await expect(nav.getByRole('link', { name: 'Obchody', exact: true })).toBeVisible()
    await page.getByRole('tab', { name: 'Moje role' }).click()
    await page.getByRole('row', { name: /Právní kontrola/ }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Právní kontrola' })).toBeVisible()
    const steps = page.getByRole('navigation', { name: 'Průběh podprocesu' })
    await expect(steps.getByRole('listitem')).toHaveText([/Posouzení/, /Podpis mimo CRM/, /Dokončeno/])
    await expect(page.getByText('Fáze čeká na podpis smlouvy')).toHaveCount(0)
    // Fáze Posouzení i Podpis mimo CRM mají v pilotní definici frontu role legal (docs/provoz/docusign-pilot.md).
    // Lucie obchod nevlastní, obě fáze proto posune jako členka fronty a posuzovanou smlouvu stáhne přes výjimku (ADR-99).
    await expect(steps.locator('[aria-current="step"]')).toContainText('Posouzení')
    await expect(page.getByText('fronta role Právník', { exact: true })).toBeVisible()
    const subject = page.getByRole('region', { name: 'Posuzovaná smlouva' })
    await expect(subject).toContainText('smlouva.pdf · v1')
    const popup = page.waitForEvent('popup')
    await subject.getByRole('button', { name: 'Stáhnout smlouva.pdf' }).click()
    await (await popup).close()
    await expectAccessible(page)
    // Obchod vidí jen výjimkou členky fronty: souhrn, pruh fází a podrobnosti, bez souvisejících seznamů, akcí
    // a chybových hlášek (ADR-175).
    await page.getByRole('link', { name: 'Licence' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Licence' })).toBeVisible()
    await expect(page.getByText(/Záznam vidíte jen jako řešitel podprocesu/)).toBeVisible()
    await expect(page.getByRole('heading', { level: 2, name: 'Podrobnosti' })).toBeVisible()
    await expect(page.getByRole('tab')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Spustit podproces' })).toHaveCount(0)
    await expect(page.getByRole('link', { name: 'Firma 00' })).toHaveCount(0)
    await expect(page.getByRole('alert')).toHaveCount(0)
    await expectAccessible(page)
    // Ukázka běží v paměťovém routeru bez historie prohlížeče, zpět se jde přes frontu.
    await nav.getByRole('link', { name: /Ke zpracování/ }).click()
    await page.getByRole('tab', { name: 'Moje role' }).click()
    await page.getByRole('row', { name: /Právní kontrola/ }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Právní kontrola' })).toBeVisible()

    await page.getByRole('button', { name: 'Posunout do fáze Podpis mimo CRM' }).click()
    await expect(steps.locator('[aria-current="step"]')).toContainText('Podpis mimo CRM')
    await expect(page.getByText('fronta role Právník', { exact: true })).toBeVisible()
    await expect(page.getByText('Bez řešitele', { exact: true })).toHaveCount(0)
    await page.getByRole('button', { name: 'Posunout do fáze Dokončeno' }).click()
    // Dokončením výjimka zaniká. Stránka to oznámí, podproces, historii ani obchod znovu nenačítá a chybu neukáže.
    await expect(status(page, 'Dokončený')).toBeVisible()
    await expect(page.getByRole('status').filter({ hasText: 'Podproces už neřešíte' })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Licence' })).toHaveCount(0)
    await expect(page.getByRole('alert')).toHaveCount(0)
    await expectAccessible(page)
    await page.getByRole('link', { name: 'Zpět na Ke zpracování' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Ke zpracování' })).toBeVisible()

    // Obchod mimo rozsah dat se po zániku výjimky v seznamu obchodů neobjeví.
    await nav.getByRole('link', { name: 'Obchody' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Obchody' })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Licence' })).toHaveCount(0)
  })

  test('obchodnice bez role legal právní kontrolu ve frontě nemá a neposune ji', async ({ page }) => {
    await open(page, '/work?queue=role', 'Ke zpracování')
    await expect(page.getByRole('row', { name: /Právní kontrola/ })).toHaveCount(0)
    await open(page, LEGAL, 'Právní kontrola')
    await expect(page.getByText('fronta role Právník', { exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: /Posunout|Zamítnout/ })).toHaveCount(0)
  })

  test('právní kontrola: zamítnutí v posouzení s komentářem ukončí přístup posuzovatelky', async ({ page }) => {
    await open(page, LEGAL, 'Právní kontrola', { as: 'legal' })
    await page.getByRole('button', { name: 'Zamítnout' }).click()
    const dialog = page.getByRole('dialog', { name: 'Zamítnout podproces' })
    await expectAccessible(page, '[role="dialog"]')
    await dialog.getByRole('textbox', { name: /Komentář/ }).fill('Chybí ujednání o odpovědnosti')
    await dialog.getByRole('button', { name: 'Zamítnout' }).click()
    await expect(dialog).toBeHidden()
    await expect(status(page, 'Zamítnutý')).toBeVisible()
    // Zamítnutím posuzovatelka kontrolu ukončila a obchod mimo svůj rozsah dat už nevidí. Historii proto stránka
    // nenačítá a oznámí konec přístupu (ADR-175). Komentář v historii ověřují testy API.
    await expect(page.getByRole('status').filter({ hasText: 'Podproces už neřešíte' })).toBeVisible()
    await expect(history(page)).toHaveCount(0)
    await expect(page.getByRole('alert')).toHaveCount(0)
    await page.setViewportSize({ width: 320, height: 640 })
    await expectReflow(page)
    await expectAccessible(page)
  })
})
