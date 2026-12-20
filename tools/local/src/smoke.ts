// Ověřovací průchod lokálního prostředí ve skutečném prohlížeči: přihlášení přes Keycloak s PKCE, hlavní obrazovky
// nad daty ze seedu, fronta schvalování, nastavení pro admina a nahrání přílohy z prohlížeče předpodepsanou URL
// do úložiště (CORS a CSP podle ADR-106 a ADR-116). Spuštění po tools/local/up.sh:
//   pnpm --filter @crm/local exec playwright install chromium
//   pnpm --filter @crm/local smoke
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { chromium, type Browser, type Page } from '@playwright/test'

const CRM_URL = (process.env.CRM_URL ?? 'http://localhost:8080').replace(/\/$/, '')
const KEYCLOAK_ORIGIN = process.env.KEYCLOAK_ORIGIN ?? 'http://localhost:8081'

// Heslo testovacích uživatelů z prostředí nebo z .env.local, které vygeneroval up.sh.
function password(): string {
  if (process.env.LOCAL_USER_PASSWORD) return process.env.LOCAL_USER_PASSWORD
  const file = new URL('../../../.env.local', import.meta.url)
  const line = readFileSync(file, 'utf8')
    .split('\n')
    .find((l) => l.startsWith('LOCAL_USER_PASSWORD='))
  if (!line) throw new Error('V .env.local chybí LOCAL_USER_PASSWORD, spusťte tools/local/up.sh')
  return line.slice('LOCAL_USER_PASSWORD='.length).trim()
}

type Result = { name: string; ok: boolean; detail?: string }
const results: Result[] = []
const warnings = new Set<string>()

// Známý nález: React Aria vkládá element <style id="react-aria-pressable-style"> s pravidlem touch-action a CSP webu
// style-src 'self' ho blokuje, stejně jako v produkčním image (docs/provoz/lokalni-prostredi.md, Známá omezení).
// Hlásí se jako upozornění, každé jiné porušení CSP nebo chyba konzole kontrolu shodí.
const KNOWN = [/Applying inline style violates the following Content Security Policy directive 'style-src 'self''.*sha256-38RhXrc7EdReTKsOm23ZPOCUgniTUUcjky8QOOrQx6o=/]

async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn()
    results.push({ name, ok: true })
    console.log(`  ok    ${name}`)
  } catch (e) {
    const detail = (e as Error).message.split('\n')[0] ?? String(e)
    results.push({ name, ok: false, detail })
    console.log(`  CHYBA ${name}: ${detail}`)
  }
}

// Nová relace prohlížeče a přihlášení přes přihlašovací stránku Keycloaku. Vrací stránku po návratu do CRM.
async function login(browser: Browser, username: string, secret: string): Promise<{ page: Page; problems: string[] }> {
  const context = await browser.newContext({ locale: 'cs-CZ', timezoneId: 'Europe/Prague', viewport: { width: 1440, height: 900 } })
  const page = await context.newPage()
  const problems: string[] = []
  page.on('console', (m) => {
    if (m.type() !== 'error') return
    if (KNOWN.some((re) => re.test(m.text()))) warnings.add('CSP blokuje styl react-aria-pressable-style (známý nález, touch-action na dotykových zařízeních)')
    else problems.push(`konzole: ${m.text()}`)
  })
  page.on('response', (r) => {
    const url = r.url()
    if (url.startsWith(`${CRM_URL}/v1/`) && r.status() >= 400) problems.push(`${r.request().method()} ${new URL(url).pathname} ${r.status()}`)
  })
  await page.goto(`${CRM_URL}/`)
  await page.waitForURL((u) => u.origin === KEYCLOAK_ORIGIN, { timeout: 20_000 })
  await page.locator('#username').fill(username)
  await page.locator('#password').fill(secret)
  await page.locator('#kc-login').click()
  await page.waitForURL((u) => u.origin === CRM_URL && !u.pathname.startsWith('/auth/'), { timeout: 20_000 })
  return { page, problems }
}

async function heading(page: Page, path: string, name: string | RegExp) {
  await page.goto(`${CRM_URL}${path}`)
  await page.getByRole('heading', { level: 1, name }).waitFor({ timeout: 15_000 })
}

async function seeText(page: Page, text: string) {
  await page.getByText(text, { exact: false }).first().waitFor({ timeout: 15_000 })
}

// Nahrání souboru z prohlížeče stejnou cestou jako UI: init v API, PUT na předpodepsanou URL s SHA-256, potvrzení, archivace.
async function browserUpload(page: Page, accountName: string) {
  const content = `Ověřovací soubor ${new Date().toISOString()}`
  const sha = createHash('sha256').update(content).digest('hex')
  const outcome = await page.evaluate(
    async ({ accountName, content, sha }) => {
      const key = Object.keys(sessionStorage).find((k) => k.startsWith('oidc.user:'))
      const token = key ? (JSON.parse(sessionStorage.getItem(key)!) as { access_token: string }).access_token : null
      if (!token) return 'v sessionStorage chybí token'
      const h = (extra: Record<string, string> = {}) => ({ authorization: `Bearer ${token}`, ...extra })
      const accounts = (await (await fetch(`/v1/accounts?q=${encodeURIComponent(accountName)}`, { headers: h() })).json()) as { items: { id: string; name: string }[] }
      const account = accounts.items.find((a) => a.name === accountName)
      if (!account) return `firma ${accountName} nenalezena`
      const size = new TextEncoder().encode(content).length
      const init = await fetch('/v1/attachments', {
        method: 'POST',
        headers: h({ 'idempotency-key': crypto.randomUUID(), 'content-type': 'application/json' }),
        body: JSON.stringify({ parent_type: 'account', parent_id: account.id, filename: 'overeni-prohlizece.txt', mime: 'text/plain', size_bytes: size, sha256: sha }),
      })
      if (init.status !== 201) return `init ${init.status} ${await init.text()}`
      const u = (await init.json()) as { id: string; version: number; upload_url: string; upload_headers: Record<string, string> }
      const put = await fetch(u.upload_url, { method: 'PUT', headers: u.upload_headers, body: content })
      if (!put.ok) return `PUT do úložiště ${put.status}`
      const done = await fetch(`/v1/attachments/${u.id}/complete`, { method: 'POST', headers: h({ 'idempotency-key': crypto.randomUUID(), 'if-match': `"${u.version}"` }) })
      if (done.status !== 200) return `potvrzení ${done.status} ${await done.text()}`
      const dl = await fetch(`/v1/attachments/${u.id}/download`, { method: 'POST', headers: h() })
      const url = ((await dl.json()) as { download_url: string }).download_url
      const file = await fetch(url)
      if ((await file.text()) !== content) return 'stažený obsah nesouhlasí'
      const etag = (await fetch(`/v1/attachments/${u.id}`, { headers: h() })).headers.get('etag') ?? ''
      const archived = await fetch(`/v1/attachments/${u.id}/archive`, { method: 'POST', headers: h({ 'idempotency-key': crypto.randomUUID(), 'if-match': etag }) })
      return archived.ok ? 'ok' : `archivace ${archived.status} ${await archived.text()}`
    },
    { accountName, content, sha },
  )
  if (outcome !== 'ok') throw new Error(outcome)
}

async function main() {
  const secret = password()
  const browser = await chromium.launch()
  try {
    console.log(`Ověření ${CRM_URL}`)

    console.log('obchodník ondrej.obchodnik')
    const sales = await login(browser, 'ondrej.obchodnik', secret)
    await check('přihlášení přes Keycloak a návrat do CRM', async () => {
      if (!sales.page.url().startsWith(CRM_URL)) throw new Error(`stránka ${sales.page.url()}`)
    })
    await check('Firmy s daty ze seedu', async () => {
      await heading(sales.page, '/accounts', 'Firmy')
      await seeText(sales.page, 'Pekárna U Mlýna')
    })
    await check('Obchody', async () => {
      await heading(sales.page, '/deals', 'Obchody')
      await seeText(sales.page, 'Licence CAD pro konstrukci')
    })
    await check('Leady', async () => {
      await heading(sales.page, '/leads', 'Leady')
      await seeText(sales.page, 'Kavárna Zrnko')
    })
    await check('Kontakty', async () => {
      await heading(sales.page, '/contacts', 'Kontakty')
    })
    await check('Úkoly', async () => {
      await heading(sales.page, '/tasks', /Úkoly/)
      await seeText(sales.page, 'Poslat cenovou nabídku pokladen')
    })
    await check('rozsah dat obchodníka: cizí obchod není vidět', async () => {
      await heading(sales.page, '/deals', 'Obchody')
      await seeText(sales.page, 'Licence CAD pro konstrukci')
      if ((await sales.page.getByText('Rezervační portál hotelu').count()) > 0) throw new Error('obchodník vidí obchod kolegyně')
    })
    await check('nahrání přílohy z prohlížeče do úložiště a stažení', () => browserUpload(sales.page, 'Strojírny Bystřice a.s.'))
    await check('bez chyb API a konzole (CSP)', async () => {
      if (sales.problems.length) throw new Error(sales.problems.join(' | '))
    })

    console.log('manažerka marketa.manazerova')
    const manager = await login(browser, 'marketa.manazerova', secret)
    await check('fronta Ke zpracování se schválením slevy', async () => {
      await manager.page.goto(`${CRM_URL}/work`)
      await seeText(manager.page, 'Rezervační portál hotelu')
    })
    await check('manažerka vidí obchody týmu', async () => {
      await heading(manager.page, '/deals', 'Obchody')
      await seeText(manager.page, 'Rezervační portál hotelu')
      await seeText(manager.page, 'Licence CAD pro konstrukci')
    })
    await check('bez chyb API a konzole (CSP)', async () => {
      if (manager.problems.length) throw new Error(manager.problems.join(' | '))
    })

    console.log('admin alena.adminova')
    const admin = await login(browser, 'alena.adminova', secret)
    await check('Nastavení: moduly a funkce', async () => {
      await heading(admin.page, '/settings/features', 'Nastavení')
      await admin.page.getByRole('heading', { level: 2, name: 'Moduly a funkce' }).waitFor({ timeout: 15_000 })
    })
    await check('Nastavení: pipeline Prodej', async () => {
      await heading(admin.page, '/settings/pipelines', 'Nastavení')
      await seeText(admin.page, 'Prodej')
    })
    await check('Duplicity ve frontě', async () => {
      await admin.page.goto(`${CRM_URL}/duplicates`)
      await seeText(admin.page, 'Strojírny Bystřice')
    })
    await check('bez chyb API a konzole (CSP)', async () => {
      if (admin.problems.length) throw new Error(admin.problems.join(' | '))
    })
  } finally {
    await browser.close()
  }
  const failed = results.filter((r) => !r.ok)
  for (const w of warnings) console.log(`\nUpozornění: ${w}`)
  console.log(`\nVýsledek: ${results.length - failed.length} z ${results.length} kontrol prošlo`)
  if (failed.length) process.exit(1)
}

main().catch((e: unknown) => {
  console.error(e)
  process.exit(1)
})
