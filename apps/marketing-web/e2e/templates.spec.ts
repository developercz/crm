import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import { DEFAULT_THEME, renderEmail, type TemplateContent } from '@crm/email-templates'
import { expectAccessible, expectReflow, open } from './support'

const TEMPLATE = '/templates/9a200000-0000-4000-8000-000000000001'
const rows = (page: import('@playwright/test').Page) => page.getByRole('grid', { name: 'Bloky' }).locator('.block-title')

// Editor šablon ve skutečném prohlížeči (ADR-264): přetažení bloku myší i klávesnicí, náhled na šířce mobilu a přístupnost.
test('přetažení bloku myší a klávesnicí, patička zůstane poslední', async ({ page }) => {
  await open(page, TEMPLATE, 'Prosincový newsletter')
  await expect(rows(page)).toHaveText(['nadpis: Dobrý den, {{first_name}}', 'text: Máme pro vás nové funkce. Více na webu.', 'tlačítko: Vyzkoušet', 'patička'])
  // Myší: tlačítko přetáhnout na nadpis.
  await page.getByRole('row', { name: /tlačítko:/ }).dragTo(page.getByRole('row', { name: /nadpis:/ }), { targetPosition: { x: 120, y: 3 } })
  await expect(rows(page)).toHaveText(['tlačítko: Vyzkoušet', 'nadpis: Dobrý den, {{first_name}}', 'text: Máme pro vás nové funkce. Více na webu.', 'patička'])
  // Klávesnicí: úchyt nadpisu, Enter zahájí přesun, šipky vyberou místo za textem, Enter přesun dokončí.
  await page.getByRole('button', { name: /^Přesunout blok nadpis/ }).focus()
  await page.keyboard.press('Enter')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect(rows(page).last()).toHaveText('patička')
  await expect(rows(page).first()).toHaveText('tlačítko: Vyzkoušet')
  await expect(rows(page).nth(1)).toHaveText('text: Máme pro vás nové funkce. Více na webu.')
  await expectAccessible(page)
})

test('vlastnosti bloku, náhled na mobilu a v 320 px bez vodorovného posunu stránky', async ({ page }) => {
  await open(page, TEMPLATE, 'Prosincový newsletter')
  await page.getByRole('row', { name: /tlačítko:/ }).click()
  await expect(page.getByRole('heading', { name: 'Vlastnosti bloku tlačítko' })).toBeVisible()
  await page.getByRole('textbox', { name: 'Text tlačítka' }).fill('Chci to')
  await page.getByRole('button', { name: 'Zobrazit náhled', exact: true }).click()
  const frame = page.frameLocator('iframe[title^="Náhled e-mailu"]')
  await expect(frame.getByRole('link', { name: 'Chci to' })).toBeVisible()
  await page.getByRole('radio', { name: 'Mobil' }).click()
  await expect(page.locator('iframe[title^="Náhled e-mailu"]')).toHaveCSS('width', '360px')
  await expectAccessible(page)
  await page.setViewportSize({ width: 320, height: 640 })
  await expectReflow(page)
  await expectAccessible(page)
})

test('chyba v šabloně se ukáže u bloku a dá se k ní přejít klávesnicí', async ({ page }) => {
  await open(page, TEMPLATE, 'Prosincový newsletter')
  await page.getByRole('row', { name: /tlačítko:/ }).click()
  await page.getByRole('textbox', { name: /Odkaz tlačítka/ }).fill('javascript:alert(1)')
  await page.getByRole('button', { name: 'Uložit' }).click()
  const alert = page.getByRole('alert')
  await expect(alert).toContainText('Odkaz musí začínat https://, mailto: nebo tel:.')
  await expect(alert).toBeFocused()
  await expect(page.getByRole('row', { name: /tlačítko:/ })).toContainText('1 chyba')
  await expectAccessible(page)
})

// Vykreslený e-mail v iframe se sandbox pod CSP webu z nginx: vložené styly a obrázky z https se použijí, skripty ani
// prvek style e-mail nemá, takže CSP nic neblokuje. Obsah e-mailu splní WCAG 2.2 AA.
test('náhled e-mailu projde CSP webu a e-mail je přístupný', async ({ page }) => {
  const conf = readFileSync(resolve(import.meta.dirname, '../nginx/security.conf'), 'utf8')
  const csp = /Content-Security-Policy "([^"]+)"/.exec(conf)![1]!.replace(/frame-ancestors[^;]*;\s*/, '')
  const content: TemplateContent = {
    locales: ['cs-CZ'],
    default_locale: 'cs-CZ',
    subject: { 'cs-CZ': [{ type: 'text', text: 'Novinky' }] },
    preheader: { 'cs-CZ': 'Co je nového' },
    theme: { ...DEFAULT_THEME },
    blocks: [
      { id: 'h1', type: 'heading', level: 1, align: 'left', text: { 'cs-CZ': [{ type: 'text', text: 'Dobrý den' }] } },
      { id: 't1', type: 'text', align: 'left', content: { 'cs-CZ': [{ type: 'paragraph', children: [{ type: 'text', text: 'Více na ' }, { type: 'link', href: 'https://www.example.com/', children: [{ type: 'text', text: 'webu' }] }] }] } },
      { id: 'b1', type: 'button', label: { 'cs-CZ': 'Vyzkoušet' }, href: { 'cs-CZ': 'https://www.example.com/zkusit' }, align: 'center', color: '#0b5d4b', text_color: '#ffffff' },
      { id: 'c1', type: 'columns', columns: [{ id: 'c1a', blocks: [{ id: 'h2', type: 'heading', level: 2, align: 'left', text: { 'cs-CZ': [{ type: 'text', text: 'Akce' }] } }] }, { id: 'c1b', blocks: [{ id: 'h3', type: 'heading', level: 2, align: 'left', text: { 'cs-CZ': [{ type: 'text', text: 'Tipy' }] } }] }] },
      { id: 'f1', type: 'footer' },
    ],
  }
  const email = renderEmail(content, {
    locale: 'cs-CZ',
    data: {},
    formatDate: (d) => d.toISOString(),
    footer: { notice: 'Toto je obchodní sdělení. Odesílatel: Example s.r.o.', identity: ['Ukázková 1, Praha'], unsubscribe: { label: 'Odhlásit odběr', url: 'https://forms.example.cz/u' }, preferences: { label: 'Nastavit odběr', url: 'https://forms.example.cz/p' } },
  })
  const violations: string[] = []
  page.on('console', (m) => {
    if (/Content Security Policy/i.test(m.text())) violations.push(m.text())
  })
  await page.route('https://csp.test/', (route) => route.fulfill({ contentType: 'text/html', headers: { 'Content-Security-Policy': csp }, body: '<!doctype html><html lang="cs"><head><title>CSP</title></head><body><main><iframe title="Náhled" sandbox="" style="width:640px;height:900px"></iframe></main></body></html>' }))
  await page.goto('https://csp.test/')
  // srcdoc nastaví stránka stejně jako React, ne vložením HTML do odpovědi.
  await page.locator('iframe').evaluate((el, html) => el.setAttribute('srcdoc', html), email.html)
  const frame = page.frameLocator('iframe')
  const button = frame.getByRole('link', { name: 'Vyzkoušet' })
  await expect(button).toBeVisible()
  await expect(button).toHaveCSS('color', 'rgb(255, 255, 255)')
  await expect(button.locator('xpath=..')).toHaveCSS('background-color', 'rgb(11, 93, 75)')
  expect(violations).toEqual([])
  const frameHandle = page.frames().find((f) => f !== page.mainFrame())!
  const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).include('iframe').analyze()
  expect(result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([])
  expect(await frameHandle.locator('[role="article"]').getAttribute('lang')).toBe('cs-CZ')
})
