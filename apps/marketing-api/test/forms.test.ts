import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { powValid } from '../src/platform/crypto.js'
import { ALLOWED_ORIGIN, createTestEnv, PUBLIC_BASE, seedForm, solvePow, TENANT, type TestEnv } from './helpers.js'

// Formuláře pro cizí weby: CORS podle povolených původů, Origin nebo Referer, ochrana proti botům a stejná odpověď (ADR-231).
describe('formuláře', () => {
  let env: TestEnv
  let pub: FastifyInstance
  let form: Awaited<ReturnType<typeof seedForm>>
  const envs: TestEnv[] = []

  beforeEach(async () => {
    env = await createTestEnv()
    envs.push(env)
    pub = await env.app('public')
    form = await seedForm(env)
    // Nejkratší doba vyplnění 0 a lehká výzva, aby testy nečekaly. Chování s dobou vyplnění ověřuje samostatný test.
    await env.tx((tx) => tx.insertInto('settings.policies').values([{ tenant_id: TENANT, key: 'form_min_fill_seconds', value: '0', changed_by: null }, { tenant_id: TENANT, key: 'form_pow_difficulty', value: '8', changed_by: null }]).execute())
  })
  afterAll(async () => {
    for (const e of envs) await e.dispose()
  })

  const challenge = async (origin = ALLOWED_ORIGIN) => {
    const r = await pub.inject({ method: 'GET', url: `/v1/public/forms/${form.formKey}/challenge`, headers: { origin } })
    expect(r.statusCode).toBe(200)
    expect(r.headers['access-control-allow-origin']).toBe(origin)
    return r.json() as { token: string; pow_difficulty: number; min_fill_seconds: number }
  }
  const submitJson = async (body: Record<string, unknown>, origin = ALLOWED_ORIGIN) =>
    pub.inject({ method: 'POST', url: `/v1/public/forms/${form.formKey}/submissions`, headers: { origin, 'content-type': 'application/json' }, payload: JSON.stringify(body) })
  const validSubmission = async (email: string, extra: Record<string, unknown> = {}) => {
    const c = await challenge()
    return submitJson({ email, purposes: ['newsletter'], website: '', token: c.token, pow: solvePow(c.token, c.pow_difficulty), ...extra })
  }
  // Potvrzovací zprávy čekají ve frontě brány odesílání (ADR-276).
  const outgoing = () => env.tx((tx) => tx.selectFrom('delivery.outgoing').select(['kind', 'stream', 'params']).execute())

  it('předběžný dotaz CORS projde jen pro povolený původ, bez credentials a bez hvězdičky', async () => {
    const ok = await pub.inject({ method: 'OPTIONS', url: `/v1/public/forms/${form.formKey}/submissions`, headers: { origin: ALLOWED_ORIGIN, 'access-control-request-method': 'POST' } })
    expect(ok.statusCode).toBe(204)
    expect(ok.headers['access-control-allow-origin']).toBe(ALLOWED_ORIGIN)
    expect(ok.headers['access-control-allow-methods']).toBe('POST, OPTIONS')
    expect(ok.headers['access-control-allow-credentials']).toBeUndefined()
    expect(ok.headers.vary).toBe('Origin')
    const bad = await pub.inject({ method: 'OPTIONS', url: `/v1/public/forms/${form.formKey}/submissions`, headers: { origin: 'https://zlo.example.net' } })
    expect(bad.statusCode).toBe(403)
    expect(bad.headers['access-control-allow-origin']).toBeUndefined()
    const forged = await pub.inject({ method: 'OPTIONS', url: `/v1/public/forms/${form.formKey.slice(0, -2)}xx/submissions`, headers: { origin: ALLOWED_ORIGIN } })
    expect(forged.statusCode).toBe(404)
  })

  it('platné odeslání ze skriptu založí odběratele, žádost o souhlas a potvrzovací zprávu ve frontě odesílání', async () => {
    const res = await validSubmission('Jana.Novakova@Example.com ', { first_name: 'Jana' })
    expect(res.statusCode).toBe(202)
    expect(res.json()).toEqual({ status: 'check_email' })
    expect(res.headers['access-control-allow-origin']).toBe(ALLOWED_ORIGIN)
    const subs = await env.tx((tx) => tx.selectFrom('audience.subscribers').select(['email', 'first_name', 'source', 'confirmed_at']).execute())
    expect(subs).toEqual([{ email: 'jana.novakova@example.com', first_name: 'Jana', source: 'form', confirmed_at: null }])
    const states = await env.tx((tx) => tx.selectFrom('consent.states').select(['state']).execute())
    expect(states).toEqual([{ state: 'pending' }])
    expect((await outgoing()).map((o) => [o.kind, o.stream])).toEqual([['delivery.doi_confirmation', 'transactional']])
    // Žádost o souhlas se do deníku nezapisuje, jen udělení, odvolání a odhlášení.
    expect(env.journals.consent.entries()).toEqual([])
  })

  it('existující adresa dostane stejnou odpověď a potvrzení na adresu je omezené denním stropem', async () => {
    await env.tx((tx) => tx.insertInto('settings.policies').values({ tenant_id: TENANT, key: 'double_opt_in_max_per_address_per_day', value: '2', changed_by: null }).execute())
    const bodies = []
    for (let i = 0; i < 3; i++) {
      const r = await validSubmission('opakovane@example.com')
      bodies.push([r.statusCode, r.body])
    }
    expect(new Set(bodies.map((b) => JSON.stringify(b))).size).toBe(1)
    expect((await outgoing()).filter((o) => o.kind === 'delivery.doi_confirmation')).toHaveLength(2)
  })

  it('skryté pole a příliš rychlé odeslání se tiše zahodí se stejnou odpovědí', async () => {
    const trap = await validSubmission('bot@example.com', { website: 'https://spam.example' })
    expect(trap.statusCode).toBe(202)
    await env.tx((tx) => tx.updateTable('settings.policies').set({ value: '30' }).where('key', '=', 'form_min_fill_seconds').execute())
    const fast = await validSubmission('rychly@example.com')
    expect(fast.statusCode).toBe(202)
    expect(await env.tx((tx) => tx.selectFrom('audience.subscribers').select('id').execute())).toEqual([])
    expect(await env.metrics.render()).toMatch(/marketing_form_submissions_total\{outcome="honeypot"\} 1/)
    expect(await env.metrics.render()).toMatch(/marketing_form_submissions_total\{outcome="too_fast"\} 1/)
  })

  it('JSON bez výzvy nebo s neplatným řešením a cizí nebo vypršelý token vrací 422', async () => {
    const c = await challenge()
    expect((await submitJson({ email: 'a@example.com', purposes: ['newsletter'] })).statusCode).toBe(422)
    expect((await submitJson({ email: 'a@example.com', purposes: ['newsletter'], token: c.token })).statusCode).toBe(422)
    let wrong = 0
    while (powValid(c.token, String(wrong), c.pow_difficulty)) wrong++
    const bad = await submitJson({ email: 'a@example.com', purposes: ['newsletter'], token: c.token, pow: String(wrong) })
    expect(bad.statusCode).toBe(422)
    expect(bad.json().errors[0].field).toBe('pow')
    const foreign = env.keys.sign(TENANT, { k: 'form', f: '00000000-0000-4000-8000-000000000000', t: Date.now(), d: 8, n: 'x' })
    expect((await submitJson({ email: 'a@example.com', purposes: ['newsletter'], token: foreign, pow: solvePow(foreign, 8) })).statusCode).toBe(422)
    const old = env.keys.sign(TENANT, { k: 'form', f: form.formId, t: Date.now() - 10 * 3600_000, d: 8, n: 'x' })
    expect((await submitJson({ email: 'a@example.com', purposes: ['newsletter'], token: old, pow: solvePow(old, 8) })).json().errors[0].field).toBe('token')
  })

  it('HTML formulář bez JavaScriptu projde s Origin nebo Referer z povoleného původu a vrátí stránku', async () => {
    const payload = 'email=bez.skriptu%40example.com&purposes=newsletter&website='
    const viaOrigin = await pub.inject({ method: 'POST', url: `/v1/public/forms/${form.formKey}/submissions`, headers: { origin: ALLOWED_ORIGIN, 'content-type': 'application/x-www-form-urlencoded' }, payload })
    expect(viaOrigin.statusCode).toBe(200)
    expect(viaOrigin.headers['content-type']).toMatch(/text\/html/)
    expect(viaOrigin.headers['content-security-policy']).toMatch(/default-src 'none'/)
    expect(viaOrigin.body).toContain('Zkontrolujte e-mail')
    const viaReferer = await pub.inject({ method: 'POST', url: `/v1/public/forms/${form.formKey}/submissions`, headers: { referer: `${ALLOWED_ORIGIN}/kontakt?x=1`, 'content-type': 'application/x-www-form-urlencoded' }, payload: payload.replace('bez.skriptu', 'referer') })
    expect(viaReferer.statusCode).toBe(200)
    const none = await pub.inject({ method: 'POST', url: `/v1/public/forms/${form.formKey}/submissions`, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload })
    expect(none.statusCode).toBe(403)
    expect(none.headers['content-type']).toMatch(/text\/html/)
    const foreign = await pub.inject({ method: 'POST', url: `/v1/public/forms/${form.formKey}/submissions`, headers: { origin: 'https://zlo.example.net', 'content-type': 'application/x-www-form-urlencoded' }, payload })
    expect(foreign.statusCode).toBe(403)
  })

  it('formulář bez allow_without_script odmítne odeslání bez výzvy', async () => {
    await env.tx((tx) => tx.updateTable('forms.forms').set({ allow_without_script: false }).execute())
    const r = await pub.inject({ method: 'POST', url: `/v1/public/forms/${form.formKey}/submissions`, headers: { origin: ALLOWED_ORIGIN, 'content-type': 'application/x-www-form-urlencoded' }, payload: 'email=a%40example.com&purposes=newsletter' })
    expect(r.statusCode).toBe(422)
  })

  it('odebraný původ v nastavení přestane platit pro formulář', async () => {
    await env.tx((tx) => tx.updateTable('settings.allowed_origins').set({ removed_at: new Date() }).execute())
    const r = await pub.inject({ method: 'OPTIONS', url: `/v1/public/forms/${form.formKey}/submissions`, headers: { origin: ALLOWED_ORIGIN } })
    expect(r.statusCode).toBe(403)
  })

  it('kvóta na IP adresu vrátí 429 s Retry-After a CORS hlavičkami, IP se nikde neukládá', async () => {
    await env.tx((tx) => tx.insertInto('settings.policies').values({ tenant_id: TENANT, key: 'form_quota_per_ip_per_minute', value: '2', changed_by: null }).execute())
    await validSubmission('k1@example.com')
    await validSubmission('k2@example.com')
    const r = await validSubmission('k3@example.com')
    expect(r.statusCode).toBe(429)
    expect(Number(r.headers['retry-after'])).toBeGreaterThan(0)
    expect(r.headers['access-control-allow-origin']).toBe(ALLOWED_ORIGIN)
    const dump = JSON.stringify(await env.admin.query("SELECT * FROM platform.outbox UNION ALL SELECT tenant_id, id, 'x', payload, status, attempts, available_at, lease_until, last_error_code, null, received_at, processed_at, null FROM platform.inbox"))
    expect(dump).not.toContain('127.0.0.1')
  })

  it('potlačená adresa nic nedostane a odběratel se nezaloží, odpověď je stejná', async () => {
    const api = await env.app('api')
    await api.inject({ method: 'POST', url: '/v1/suppressions', headers: { authorization: `Bearer ${await env.token()}` }, payload: { email: 'potlacena@example.com' } })
    const r = await validSubmission('potlacena@example.com')
    expect(r.statusCode).toBe(202)
    expect(await env.tx((tx) => tx.selectFrom('audience.subscribers').select('id').execute())).toEqual([])
  })

  it('bez zvoleného účelu obchodního sdělení 422, neznámý účel 422', async () => {
    const c = await challenge()
    const pow = solvePow(c.token, c.pow_difficulty)
    expect((await submitJson({ email: 'a@example.com', purposes: ['tracking'], token: c.token, pow })).json().errors[0].field).toBe('purposes')
    expect((await submitJson({ email: 'a@example.com', purposes: ['jiny'], token: c.token, pow })).json().errors[0].field).toBe('purposes')
  })

  it('hostovaná stránka a skript pro vložení bez cookies', async () => {
    const page = await pub.inject({ method: 'GET', url: `/v1/public/forms/${form.formKey}` })
    expect(page.statusCode).toBe(200)
    expect(page.body).toContain('name="website"')
    expect(page.body).toContain('name="token"')
    expect(page.body).toContain('<script src="/v1/public/embed.js" defer></script>')
    expect(page.headers['set-cookie']).toBeUndefined()
    const script = await pub.inject({ method: 'GET', url: '/v1/public/embed.js' })
    expect(script.headers['content-type']).toMatch(/text\/javascript/)
    expect(script.body).toContain("credentials: 'omit'")
    expect(script.body).not.toMatch(/cookie|localStorage/i)
    const api = await env.app('api')
    const embed = await api.inject({ method: 'GET', url: `/v1/forms/${form.formId}/embed`, headers: { authorization: `Bearer ${await env.token()}` } })
    expect(embed.json().html).toContain(`action="${PUBLIC_BASE}/v1/public/forms/${form.formKey}/submissions"`)
    expect(embed.json().html).toContain('Newsletter')
  })
})
