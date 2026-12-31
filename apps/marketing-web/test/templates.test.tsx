import { describe, expect, it } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { DEFAULT_THEME, type TemplateContent } from '@crm/email-templates'
import { App } from '../src/app/App'
import { addLocale, check, createBlock, errorsByBlock, moveBlock, newContent, removeLocale, reorderRoot } from '../src/features/templates/editorModel'
import { parseInline, parsePlain, parseRich, serializeRich } from '../src/features/templates/markup'
import messages from '../../../i18n/marketing/cs-CZ.json'
import { axeViolations } from './axe'
import { fakeApi } from './fakeApi'

const catalog = messages as Record<string, string>
const t = (key: string, params: Record<string, string | number> = {}) => Object.entries(params).reduce((m, [k, v]) => m.replace(`{${k}}`, String(v)), catalog[key] ?? key)

const open = async (path: string, heading: RegExp | string, opts: { role?: 'admin' | 'analyst' } = {}) => {
  const fake = fakeApi(opts)
  const view = render(<App api={fake.api} logout={() => undefined} initialPath={path} />)
  await screen.findByRole('heading', { level: 1, name: heading })
  return { ...fake, view }
}

const TEMPLATE = '/templates/9a200000-0000-4000-8000-000000000001'

describe('zápis textu v editoru', () => {
  it('převede zkratky na uzly a zpět beze ztráty', () => {
    const src = 'Dobrý den, **{{first_name|příteli}}**, máme _novinky_ na [webu](https://www.example.com/a_b).\nDruhý řádek\n\n- první\n- druhá\n\n1. jedna\n2. dvě\n\nZnaky \\* \\_ \\[ \\{ zůstanou.'
    const rich = parseRich(src)
    expect(rich[0]).toEqual({
      type: 'paragraph',
      children: [
        { type: 'text', text: 'Dobrý den, ' },
        { type: 'var', name: 'first_name', fallback: 'příteli' },
        { type: 'text', text: ', máme ' },
        { type: 'text', text: 'novinky', italic: true },
        { type: 'text', text: ' na ' },
        { type: 'link', href: 'https://www.example.com/a_b', children: [{ type: 'text', text: 'webu' }] },
        { type: 'text', text: '.\nDruhý řádek' },
      ],
    })
    expect(rich[1]).toMatchObject({ type: 'list', ordered: false })
    expect(rich[2]).toMatchObject({ type: 'list', ordered: true })
    expect(rich[3]).toEqual({ type: 'paragraph', children: [{ type: 'text', text: 'Znaky * _ [ { zůstanou.' }] })
    expect(parseRich(serializeRich(rich))).toEqual(rich)
  })

  it('HTML zůstane textem a nebezpečný odkaz ohlásí kontrola stejně jako API', () => {
    expect(parseInline('<script>alert(1)</script><img src=x onerror=alert(1)>', { links: true, marks: true })).toEqual([{ type: 'text', text: '<script>alert(1)</script><img src=x onerror=alert(1)>' }])
    const c = newContent('cs-CZ', t)
    const text = c.blocks[1]!
    if (text.type !== 'text') throw new Error('čekám text')
    text.content['cs-CZ'] = parseRich('[klikni](javascript:alert(1)) a [web](http://www.example.com)')
    expect(check(c, { allowedLocales: ['cs-CZ'], imageHosts: [], maxBlocks: 150, attributes: null, conditionFields: null }, t)).toEqual([
      { field: 'content.blocks.1.content.cs-CZ.0.children.0.href', message: catalog['api.templates.nepovolene_schema_odkazu'] },
      { field: 'content.blocks.1.content.cs-CZ.0.children.2.href', message: catalog['api.templates.nepovolene_schema_odkazu'] },
    ])
    expect(parsePlain('Předmět **bez** formátu\nna řádek', false)).toEqual([{ type: 'text', text: 'Předmět **bez** formátu na řádek' }])
  })
})

describe('pravidla editoru', () => {
  const base = (): TemplateContent => newContent('cs-CZ', t)

  it('nový blok jde před patičku a patička zůstane po přetažení i posunu poslední', () => {
    const c = base()
    expect(c.blocks.map((b) => b.type)).toEqual(['heading', 'text', 'footer'])
    const ids = c.blocks.map((b) => b.id)
    expect(reorderRoot(c, [ids[2]!, ids[1]!, ids[0]!]).blocks.map((b) => b.type)).toEqual(['text', 'heading', 'footer'])
    expect(moveBlock(c, ids[1]!, 1).blocks.map((b) => b.type)).toEqual(['heading', 'text', 'footer'])
    expect(moveBlock(c, ids[1]!, -1).blocks.map((b) => b.type)).toEqual(['text', 'heading', 'footer'])
  })

  it('přidaný jazyk má prázdné texty, které kontrola ohlásí, a jde odebrat', () => {
    const original = base()
    const withEn = addLocale(original, 'en-GB')
    const errors = check(withEn, { allowedLocales: ['cs-CZ', 'en-GB'], imageHosts: [], maxBlocks: 150, attributes: null, conditionFields: null }, t)
    expect(errors.map((e) => e.field)).toEqual(['content.subject.en-GB', 'content.blocks.0.text.en-GB', 'content.blocks.1.content.en-GB'])
    const grouped = errorsByBlock(withEn, errors)
    expect([...grouped.blocks.keys()]).toEqual([withEn.blocks[0]!.id, withEn.blocks[1]!.id])
    expect(grouped.general.map((e) => e.field)).toEqual(['content.subject.en-GB'])
    expect(removeLocale(withEn, 'en-GB')).toEqual(original)
  })

  it('blok se sloupci a tlačítko mají platná výchozí data kromě adres, které vyplní uživatel', () => {
    const c = base()
    const button = createBlock('button', c, t)
    expect(button).toMatchObject({ type: 'button', href: { 'cs-CZ': 'https://' } })
    expect(createBlock('columns', c, t)).toMatchObject({ type: 'columns', columns: [{ blocks: [] }, { blocks: [] }] })
    const theme: TemplateContent['theme'] = { ...DEFAULT_THEME }
    expect(c.theme).toEqual(theme)
  })
})

describe('obrazovky šablon', () => {
  it('seznam šablon a editor s bloky jsou přístupné', async () => {
    const { view } = await open('/templates', 'Šablony e-mailů')
    expect(await screen.findByRole('link', { name: 'Prosincový newsletter' })).toBeTruthy()
    expect(await axeViolations(view.container)).toEqual([])
    await userEvent.setup().click(screen.getByRole('link', { name: 'Prosincový newsletter' }))
    await screen.findByRole('heading', { level: 1, name: 'Prosincový newsletter' })
    const list = screen.getByRole('grid', { name: 'Bloky' })
    expect(within(list).getAllByRole('row').map((r) => r.textContent)).toEqual(expect.arrayContaining([expect.stringContaining('nadpis: Dobrý den, {{first_name}}'), expect.stringContaining('patička')]))
    expect(await axeViolations(view.container)).toEqual([])
  })

  it('úprava textu: chyba odkazu před uložením u bloku, po opravě nová verze', async () => {
    const user = userEvent.setup()
    const { calls } = await open(TEMPLATE, 'Prosincový newsletter')
    await user.click(screen.getByRole('row', { name: /text: Máme pro vás/ }))
    const field = await screen.findByRole('textbox', { name: 'Text' })
    expect((field as HTMLTextAreaElement).value).toBe('Máme pro vás **nové funkce**. Více na [webu](https://www.example.com/novinky).')
    await user.clear(field)
    await user.click(field)
    await user.paste('Klikněte [sem](javascript:alert(1))')
    await user.click(screen.getByRole('button', { name: 'Uložit' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Odkaz musí začínat https://, mailto: nebo tel:.')
    expect(screen.getByRole('row', { name: /text: Klikněte/ }).textContent).toContain('1 chyba')
    expect(calls.filter((c) => c.method === 'PATCH')).toEqual([])
    await user.clear(field)
    await user.click(field)
    await user.paste('Klikněte [sem](https://www.example.com/akce)')
    await user.click(screen.getByRole('button', { name: 'Uložit' }))
    expect(await screen.findByText('Uloženo jako verze 3.')).toBeTruthy()
    const patch = calls.find((c) => c.method === 'PATCH') as { body: { content: TemplateContent } }
    expect(patch.body.content.blocks[1]).toMatchObject({ type: 'text', content: { 'cs-CZ': [{ type: 'paragraph', children: [{ type: 'text', text: 'Klikněte ' }, { type: 'link', href: 'https://www.example.com/akce' }] }] } })
  })

  it('nový blok, posun, odebrání a nový jazyk s chybějícími překlady', async () => {
    const user = userEvent.setup()
    const { calls, view } = await open('/templates/new', 'Nová šablona')
    await user.type(screen.getByRole('textbox', { name: /Název/ }), 'Uvítání')
    await user.click(screen.getByRole('button', { name: 'Přidat tlačítko' }))
    expect(await screen.findByRole('heading', { name: 'Vlastnosti bloku tlačítko' })).toBeTruthy()
    await user.clear(screen.getByRole('textbox', { name: /Odkaz tlačítka/ }))
    await user.type(screen.getByRole('textbox', { name: /Odkaz tlačítka/ }), 'https://www.example.com/start')
    await user.click(screen.getByRole('button', { name: /^Posunout nahoru tlačítko/ }))
    expect(within(screen.getByRole('grid', { name: 'Bloky' })).getAllByRole('row').map((r) => r.querySelector('.block-title')?.textContent)).toEqual(['nadpis: Nadpis', 'tlačítko: Více informací', 'text: Text e-mailu', 'patička'])
    await user.click(screen.getByRole('button', { name: /^Odebrat nadpis/ }))
    await user.selectOptions(screen.getByRole('combobox', { name: 'Přidat jazyk' }), 'en-GB')
    expect((screen.getByRole('combobox', { name: 'Jazyk úprav' }) as HTMLSelectElement).value).toBe('en-GB')
    await user.click(screen.getByRole('button', { name: 'Uložit' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Text nesmí být prázdný.')
    expect(await axeViolations(view.container)).toEqual([])
    await user.click(screen.getByRole('button', { name: /Odebrat jazyk/ }))
    await user.click(screen.getByRole('button', { name: 'Uložit' }))
    await screen.findByRole('heading', { level: 1, name: 'Uvítání' })
    const post = calls.find((c) => c.method === 'POST' && c.path === '/v1/templates') as { body: { content: TemplateContent } }
    expect(post.body.content.locales).toEqual(['cs-CZ'])
    expect(post.body.content.blocks.map((b) => b.type)).toEqual(['button', 'text', 'footer'])
  })

  it('náhled v iframe bez skriptů na šířce počítače i mobilu a náhled pro odběratele', async () => {
    const user = userEvent.setup()
    const { view, calls } = await open(TEMPLATE, 'Prosincový newsletter')
    await user.click(screen.getByRole('button', { name: 'Zobrazit náhled' }))
    const frame = (await screen.findByTitle('Náhled e-mailu Prosincové novinky pro Jana')) as HTMLIFrameElement
    expect(frame.getAttribute('sandbox')).toBe('')
    expect(frame.getAttribute('srcdoc')).toContain('Toto je obchodní sdělení. Odesílatel: Example s.r.o.')
    expect(frame.parentElement!.className).toContain('preview-desktop')
    await user.click(screen.getByRole('radio', { name: 'Mobil' }))
    expect(frame.parentElement!.className).toContain('preview-mobile')
    await user.type(screen.getByRole('textbox', { name: /Náhled pro odběratele/ }), 'jana.novakova@example.com')
    await user.click(screen.getByRole('button', { name: 'Zobrazit náhled pro odběratele' }))
    expect(await screen.findByText('jana.novakova@example.com', { selector: 'dd' })).toBeTruthy()
    expect(calls.some((c) => c.path === '/v1/template-previews/subscriber')).toBe(true)
    expect(await axeViolations(view.container)).toEqual([])
  })

  it('testovací e-mail jen z uložené verze a verze jde načíst do editoru', async () => {
    const user = userEvent.setup()
    const { calls } = await open(TEMPLATE, 'Prosincový newsletter')
    await user.click(screen.getByRole('button', { name: 'Poslat testovací e-mail' }))
    expect(await screen.findByText('Testovací e-mail čeká na odeslání na adresu marie.marketingova@example.cz.')).toBeTruthy()
    expect(calls.find((c) => c.path.endsWith('/test-sends'))).toMatchObject({ body: { version: 2, locale: 'cs-CZ' } })
    await user.click(await screen.findByRole('button', { name: 'Načíst do editoru verzi 1' }))
    await waitFor(() => expect(screen.getByRole('row', { name: /nadpis: Ahoj/ })).toBeTruthy())
    expect((screen.getByRole('button', { name: 'Poslat testovací e-mail' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('analytik šablonu jen čte a náhled pro odběratele ani test nemá', async () => {
    const user = userEvent.setup()
    await open(TEMPLATE, 'Prosincový newsletter', { role: 'analyst' })
    expect(screen.queryByRole('button', { name: 'Uložit' })).toBeNull()
    expect(screen.queryByRole('group', { name: 'Přidat blok' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Poslat testovací e-mail' })).toBeNull()
    expect(screen.queryByRole('textbox', { name: /Náhled pro odběratele/ })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Zobrazit náhled' }))
    expect(await screen.findByTitle(/Náhled e-mailu/)).toBeTruthy()
  })

  it('nastavení: identifikace odesílatele a domény obrázků', async () => {
    const user = userEvent.setup()
    const { data, view } = await open('/settings', 'Nastavení')
    const name = await screen.findByRole('textbox', { name: /Obchodní firma/ })
    await user.clear(name)
    await user.type(name, 'Nová firma s.r.o.')
    await user.click(screen.getByRole('button', { name: 'Uložit identifikaci' }))
    expect(await screen.findByText('Identifikace je uložená.')).toBeTruthy()
    expect(data.identity).toMatchObject({ legal_name: 'Nová firma s.r.o.', version: 2 })
    const hosts = screen.getByRole('textbox', { name: /Domény/ })
    await user.type(hosts, '\ncdn.example.com')
    await user.type(screen.getByRole('textbox', { name: /Proč se domény mění/ }), 'CDN')
    await user.click(screen.getByRole('button', { name: 'Uložit domény' }))
    await waitFor(() => expect((data.policies.values as Record<string, unknown>).template_image_hosts).toEqual(['img.example.com', 'cdn.example.com']))
    expect(await axeViolations(view.container)).toEqual([])
  })
})

describe('CSP webu pro náhled šablony', () => {
  it('všechny konfigurace webu Marketingu povolují vložené styly a obrázky https, ne skripty ani prvek style', async () => {
    const { readFileSync } = await import('node:fs')
    const { resolve } = await import('node:path')
    const root = resolve(import.meta.dirname, '../../..')
    const files = ['apps/marketing-web/nginx/security.conf', 'deploy/marketing/overlays/dev/web/security.conf', 'deploy/marketing/overlays/staging/web/security.conf', 'deploy/marketing/overlays/prod/web/security.conf', 'tools/local/marketing/security.conf']
    for (const f of files) {
      const csp = /Content-Security-Policy "([^"]+)"/.exec(readFileSync(resolve(root, f), 'utf8'))![1]!
      expect(csp, f).toContain("style-src-attr 'unsafe-inline'")
      expect(csp, f).toMatch(/img-src 'self' data: https:;/)
      expect(csp, f).toContain("script-src 'self';")
      expect(csp, f).not.toMatch(/style-src [^;]*unsafe-inline/)
    }
  })
})
