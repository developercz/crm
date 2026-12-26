import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { cspDirective, permission, securityHeaders, storageOrigins } from './securityHeaders'
import { open } from './support'

// Produkční CSP ze souboru nginx/security.conf nad buildem ukázky (vite.csp.config.ts).
// React Aria vkládá za běhu element <style>, který style-src 'self' bez otisku zablokuje (CSP-K1).
// Test ověří, že prohlížeč žádný styl ani skript nezablokoval, že pravidla React Aria opravdu platí
// a že otisk každého vloženého stylu je v style-src. Při změně verze React Aria tak nový obsah stylu neprojde tiše.

const LICENCE = '/deals/30000000-0000-4000-8000-000000000001'
const CSP = securityHeaders()['Content-Security-Policy']!

// Záznam porušení CSP dřív, než se načte první skript stránky.
async function recordViolations(page: Page) {
  const console: string[] = []
  page.on('console', (m) => {
    if (/Content Security Policy/i.test(m.text())) console.push(m.text())
  })
  await page.addInitScript(() => {
    const w = window as unknown as { cspViolations: string[] }
    w.cspViolations = []
    document.addEventListener('securitypolicyviolation', (e) => w.cspViolations.push(`${e.effectiveDirective} ${e.blockedURI}`))
  })
  return async () => [...console, ...(await page.evaluate(() => (window as unknown as { cspViolations: string[] }).cspViolations))]
}

// Otisky obsahu všech elementů <style> ve stránce ve tvaru zdroje CSP.
async function inlineStyleHashes(page: Page) {
  const texts = await page.evaluate(() => [...document.querySelectorAll('style')].map((s) => s.textContent ?? ''))
  return texts.map((t) => `'sha256-${createHash('sha256').update(t, 'utf8').digest('base64')}'`)
}

async function selectStage(page: Page) {
  await open(page, LICENCE, 'Licence')
  await page.getByRole('navigation', { name: 'Pruh fází' }).getByRole('button', { name: /Jednání/ }).click()
  await expect(page.getByRole('button', { name: 'Přesunout do fáze Jednání' })).toBeVisible()
}

test.describe('produkční CSP nad buildem (CSP-K1, ADR-116)', () => {
  test('stránka dostane hlavičky z nginx/security.conf', async ({ page }) => {
    const response = await page.goto('/demo.html')
    expect(response?.headers()['content-security-policy']).toBe(CSP)
  })

  test('stisknutelné prvky dostanou touch-action bez porušení CSP', async ({ page }) => {
    const violations = await recordViolations(page)
    await selectStage(page)
    await expect(page.locator('style#react-aria-pressable-style')).toHaveCount(1)
    // Pravidlo platí jen tehdy, když prohlížeč styl nezablokoval.
    // Prohlížeč hodnotu serializuje po svém (Chromium jako manipulation), proto srovnání s prvkem nastaveným přes CSSOM.
    const button = page.getByRole('button', { name: 'Přesunout do fáze Jednání' })
    const [actual, expected] = await button.evaluate((e) => {
      const reference = document.createElement('div')
      reference.style.touchAction = 'pan-x pan-y pinch-zoom'
      document.body.append(reference)
      const pair = [getComputedStyle(e).touchAction, getComputedStyle(reference).touchAction]
      reference.remove()
      return pair
    })
    expect(actual).not.toBe('auto')
    expect(actual).toBe(expected)
    expect(cspDirective(CSP, 'style-src')).toEqual(expect.arrayContaining(await inlineStyleHashes(page)))
    expect(await violations()).toEqual([])
  })

  test('dialog na iPhonu zabrání posunu stránky bez porušení CSP', async ({ page }) => {
    // React Aria pozná iOS podle navigator.platform a pod dialogem vloží styl overscroll-behavior.
    await page.addInitScript(() => {
      Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'iPhone' })
      Object.defineProperty(Navigator.prototype, 'userAgentData', { get: () => undefined })
    })
    const violations = await recordViolations(page)
    await open(page, '/leads', 'Leady')
    await page.getByRole('button', { name: 'Nový lead' }).click()
    const dialog = page.getByRole('dialog', { name: 'Nový lead' })
    await expect(dialog).toBeVisible()
    expect(await dialog.evaluate((e) => getComputedStyle(e).overscrollBehavior)).toBe('contain')
    expect(cspDirective(CSP, 'style-src')).toEqual(expect.arrayContaining(await inlineStyleHashes(page)))
    expect(await violations()).toEqual([])
  })
  test('hlasová poznámka: mikrofon, náhled z blob: a přehrání bez porušení CSP a Permissions-Policy (ADR-169)', async ({ page }) => {
    const violations = await recordViolations(page)
    await open(page, '/contacts/20000000-0000-4000-8000-000000000001', 'Eva Malá')
    await page.getByRole('button', { name: 'Přehrát Hlasová poznámka 3. 12. 2026 14-10.wav' }).click()
    const player = page.getByLabel('Přehrávač Hlasová poznámka 3. 12. 2026 14-10.wav')
    await expect.poll(() => player.evaluate((a: HTMLAudioElement) => a.readyState >= 1)).toBe(true)
    await page.getByRole('button', { name: 'Přidat poznámku' }).click()
    const dialog = page.getByRole('dialog', { name: 'Poznámka' })
    await dialog.getByRole('button', { name: 'Nahrát hlasovou poznámku' }).click()
    await expect(dialog.getByRole('timer')).toHaveAttribute('aria-label', /^Nahráno 0:0[1-9]/, { timeout: 5000 })
    await dialog.getByRole('button', { name: 'Zastavit nahrávání' }).click()
    const preview = dialog.getByLabel(/^Náhled nahrávky/)
    await expect.poll(() => preview.evaluate((a: HTMLAudioElement) => a.readyState >= 1)).toBe(true)
    expect(await violations()).toEqual([])
  })

  test('graf vývoje kurzu je SVG bez knihovny a bez porušení CSP (ADR-177)', async ({ page }) => {
    const violations = await recordViolations(page)
    await open(page, '/settings/exchange-rates', 'Nastavení')
    const chart = page.getByRole('img', { name: /Vývoj kurzu 1 EUR v CZK/ })
    await expect(chart).toBeVisible()
    // Barva čáry jde ze stylu modulu, ne z atributu style, který by CSP zablokovala.
    expect(await chart.locator('path[class]').evaluate((e) => getComputedStyle(e).stroke)).not.toBe('none')
    expect(await violations()).toEqual([])
  })

  // Grafy reportů a nástěnka používají stejnou komponentu: barvy, vzory a mřížka jsou třídy, ne atribut style (ADR-189).
  test('nástěnka se sloupcovým, čárovým a prstencovým grafem a číslem s trendem bez porušení CSP (ADR-189, ADR-190)', async ({ page }) => {
    const violations = await recordViolations(page)
    await open(page, '/dashboards/a4000000-0000-4000-8000-000000000201', 'Přehled obchodu')
    const bar = page.getByRole('img', { name: /Pipeline podle fáze/ })
    await expect(bar).toBeVisible()
    await expect(page.getByRole('img', { name: /Aktivity podle druhu/ })).toBeVisible()
    await expect(page.getByRole('figure', { name: /Otevřené obchody za měsíc/ })).toBeVisible()
    expect(await bar.locator('rect[class]').first().evaluate((e) => getComputedStyle(e).fill)).not.toBe('rgb(0, 0, 0)')
    expect(await violations()).toEqual([])
  })

  test('graf na stránce uloženého reportu bez porušení CSP (ADR-189)', async ({ page }) => {
    const violations = await recordViolations(page)
    await open(page, '/reports/a2000000-0000-4000-8000-000000000103', 'Vyhrané obchody podle měsíce')
    await expect(page.getByRole('img', { name: /Vyhrané obchody podle měsíce/ })).toBeVisible()
    await page.getByRole('radio', { name: 'Tabulka' }).click()
    await expect(page.getByRole('table', { name: 'Vyhrané obchody podle měsíce' })).toBeVisible()
    expect(await violations()).toEqual([])
  })
})

// Overlay prostředí a lokální prostředí dodávají vlastní security.conf s adresami Keycloaku a úložiště. Otisky stylů
// React Aria v style-src musí být stejné jako v souboru image, jinak by se v prostředí styly tiše zablokovaly (CSP-K1).
test.describe('style-src v konfiguraci prostředí (CSP-K1)', () => {
  const root = join(import.meta.dirname, '../../..')
  const files = ['deploy/overlays/dev/web/security.conf', 'deploy/overlays/staging/web/security.conf', 'deploy/overlays/prod/web/security.conf', 'tools/local/web/security.conf']
  for (const file of files) {
    test(file, () => {
      const headers = securityHeaders(join(root, file))
      const csp = headers['Content-Security-Policy']!
      expect(cspDirective(csp, 'style-src')).toEqual(cspDirective(CSP, 'style-src'))
      // Přehrávač hlasové poznámky načítá zvuk z úložiště příloh, náhled nahrávky z blob: (ADR-169).
      expect(cspDirective(csp, 'media-src')).toEqual([...cspDirective(CSP, 'media-src'), ...storageOrigins(csp)])
      expect(permission(headers['Permissions-Policy']!, 'microphone')).toBe('microphone=(self)')
    })
  }
})
