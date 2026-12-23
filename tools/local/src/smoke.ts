// Ověřovací průchod lokálního prostředí ve skutečném prohlížeči: přihlášení přes Keycloak s PKCE, hlavní obrazovky
// nad daty ze seedu, fronta schvalování, právní kontrola na obchodu, upozornění, nastavení pro admina včetně modulů
// a importu dat, chování UI po odpovědi 429 a nahrání přílohy z prohlížeče předpodepsanou URL do úložiště
// (CORS a CSP podle ADR-106 a ADR-116). Spuštění po tools/local/up.sh:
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
    if (m.type() === 'error') problems.push(`konzole: ${m.text()}`)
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

// Otevře panel upozornění v hlavičce a ověří text upozornění. Panel zavře klávesou Escape.
async function notification(page: Page, text: string) {
  await page.getByRole('button', { name: /^Upozornění/ }).click()
  const dialog = page.getByRole('dialog', { name: 'Upozornění' })
  await dialog.getByText(text, { exact: false }).first().waitFor({ timeout: 15_000 })
  await page.keyboard.press('Escape')
}

// Stránka obchodu podle názvu přes seznam obchodů, jak by ji otevřel uživatel.
// Řádek tabulky, který obsahuje všechny texty. Název řádku nese jen hlavička řádku, proto filtr podle obsahu.
async function row(page: Page, ...texts: string[]) {
  let rows = page.getByRole('row')
  for (const text of texts) rows = rows.filter({ hasText: text })
  await rows.first().waitFor({ timeout: 15_000 })
}

async function openDeal(page: Page, name: string) {
  await heading(page, '/deals', 'Obchody')
  await page.getByText(name, { exact: true }).first().click()
  await page.getByRole('heading', { level: 1, name }).waitFor({ timeout: 15_000 })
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
    await check('obchod s běžící právní kontrolou: brána fáze Smlouva', async () => {
      await openDeal(sales.page, 'Zálohování a obnova dat')
      await seeText(sales.page, 'Chybí: právní kontrola běží')
      await row(sales.page, 'Právní kontrola', 'Posouzení', 'Běží')
    })
    await check('bez chyb API a konzole (CSP)', async () => {
      if (sales.problems.length) throw new Error(sales.problems.join(' | '))
    })
    // Odpověď 429 z API (ADR-163) nasimulovaná v prohlížeči, skutečný limit by čekal na vyčerpání kvóty. UI nesmí spadnout,
    // GET se jednou sám zopakuje a potom ukáže hlášku s odpočtem. Kontrola chyb výše tuto odpověď záměrně nevidí.
    await check('odpověď 429: hláška s odpočtem, aplikace běží dál', async () => {
      const page = sales.page
      await page.route('**/v1/deals?*', (r) =>
        r.fulfill({ status: 429, headers: { 'retry-after': '1', 'content-type': 'application/problem+json' }, body: JSON.stringify({ type: 'https://crm.example.cz/problems/rate-limited', title: 'Too Many Requests', status: 429 }) }),
      )
      try {
        await heading(page, '/deals', 'Obchody')
        await page.getByRole('alert').filter({ hasText: /Příliš mnoho požadavků|Limit požadavků vypršel/ }).first().waitFor({ timeout: 15_000 })
      } finally {
        await page.unroute('**/v1/deals?*')
      }
      await heading(page, '/accounts', 'Firmy')
      await seeText(page, 'Pekárna U Mlýna')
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
    await check('upozornění: schválení slevy čeká na manažerku', () => notification(manager.page, 'Čeká na vás schválení slevy'))
    await check('bez chyb API a konzole (CSP)', async () => {
      if (manager.problems.length) throw new Error(manager.problems.join(' | '))
    })

    console.log('posuzovatelka smluv s rolí legal lucie.pravnikova')
    const legal = await login(browser, 'lucie.pravnikova', secret)
    // Role legal nečte firmy, úvodní stránka je proto Ke zpracování a navigace nabízí jen ji a Obchody (ADR-174).
    await check('po přihlášení Ke zpracování, navigace jen Ke zpracování a Obchody', async () => {
      await legal.page.getByRole('heading', { level: 1, name: 'Ke zpracování' }).waitFor({ timeout: 15_000 })
      const nav = legal.page.getByRole('navigation', { name: 'Navigace' })
      const counts = [await nav.getByRole('link').count(), await nav.getByRole('link', { name: /Ke zpracování/ }).count(), await nav.getByRole('link', { name: 'Obchody', exact: true }).count()]
      if (counts.join() !== '2,1,1') throw new Error(`odkazy navigace celkem, Ke zpracování, Obchody: ${counts.join(', ')}`)
    })
    // Posouzení nemá pevného řešitele, úkol čeká ve frontě role legal a Lucie ho najde na kartě Moje role (ADR-115).
    await check('Ke zpracování, Moje role: právní kontrola ve fázi Posouzení', async () => {
      await legal.page.goto(`${CRM_URL}/work?queue=role`)
      await row(legal.page, 'Právní kontrola', 'Zálohování a obnova dat', 'Posouzení')
    })
    await check('detail právní kontroly s posuzovanou smlouvou přes výjimku člena fronty (ADR-99)', async () => {
      await legal.page.getByRole('row').filter({ hasText: 'Zálohování a obnova dat' }).first().click()
      await legal.page.getByRole('heading', { level: 1, name: 'Právní kontrola' }).waitFor({ timeout: 15_000 })
      const subject = legal.page.getByRole('region', { name: 'Posuzovaná smlouva' })
      await subject.getByText('Smlouva Zálohování a obnova dat.pdf', { exact: false }).waitFor({ timeout: 15_000 })
    })
    await check('Ke zpracování, Moje: bez přidělené právní kontroly', async () => {
      await legal.page.goto(`${CRM_URL}/work`)
      await seeText(legal.page, 'Nemáte žádné přidělené úkoly.')
    })
    await check('Obchody: posuzovatelka nevidí žádný obchod', async () => {
      await heading(legal.page, '/deals', 'Obchody')
      await legal.page.waitForLoadState('networkidle')
      if ((await legal.page.getByText('Zálohování a obnova dat').count()) > 0) throw new Error('posuzovatelka vidí obchod v seznamu')
    })
    await check('bez chyb API a konzole (CSP)', async () => {
      if (legal.problems.length) throw new Error(legal.problems.join(' | '))
    })

    console.log('admin alena.adminova')
    const admin = await login(browser, 'alena.adminova', secret)
    await check('Nastavení: moduly a funkce', async () => {
      await heading(admin.page, '/settings/features', 'Nastavení')
      await admin.page.getByRole('heading', { level: 2, name: 'Moduly a funkce' }).waitFor({ timeout: 15_000 })
    })
    await check('Nastavení: import dat, zdroje bez konfigurace jsou neaktivní', async () => {
      await heading(admin.page, '/settings/import', 'Nastavení')
      await row(admin.page, 'HubSpot', 'Vypnutý v nasazení')
      await row(admin.page, 'Salesforce', 'Vypnutý v nasazení')
      await heading(admin.page, '/settings/import/sources/hubspot', 'Nastavení')
      await seeText(admin.page, 'Zdroj není zapnutý v konfiguraci nasazení')
    })
    await check('upozornění: nový držitel citlivého oprávnění (ADR-165)', () => notification(admin.page, 'získal citlivé oprávnění'))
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
  console.log(`\nVýsledek: ${results.length - failed.length} z ${results.length} kontrol prošlo`)
  if (failed.length) process.exit(1)
}

main().catch((e: unknown) => {
  console.error(e)
  process.exit(1)
})
