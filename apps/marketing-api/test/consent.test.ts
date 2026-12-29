import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { ALLOWED_ORIGIN, createTestEnv, PUBLIC_BASE, seedForm, solvePow, TENANT, type TestEnv } from './helpers.js'

// Souhlasy, důkazy, deník souhlasů, double opt-in, centrum preferencí a odhlášení jedním kliknutím (ADR-227, RFC 8058).
describe('souhlasy', () => {
  let env: TestEnv
  let pub: FastifyInstance
  let api: FastifyInstance
  let form: Awaited<ReturnType<typeof seedForm>>
  const envs: TestEnv[] = []

  beforeEach(async () => {
    env = await createTestEnv()
    envs.push(env)
    pub = await env.app('public')
    api = await env.app('api')
    form = await seedForm(env, { exemption: true })
    await env.tx((tx) => tx.insertInto('settings.policies').values([{ tenant_id: TENANT, key: 'form_min_fill_seconds', value: '0', changed_by: null }, { tenant_id: TENANT, key: 'form_pow_difficulty', value: '8', changed_by: null }]).execute())
  })
  afterAll(async () => {
    for (const e of envs) await e.dispose()
  })

  const subscribe = async (email: string, purposes = ['newsletter', 'tracking']) => {
    const c = (await pub.inject({ method: 'GET', url: `/v1/public/forms/${form.formKey}/challenge`, headers: { origin: ALLOWED_ORIGIN } })).json()
    const r = await pub.inject({ method: 'POST', url: `/v1/public/forms/${form.formKey}/submissions`, headers: { origin: ALLOWED_ORIGIN, 'content-type': 'application/json' }, payload: { email, purposes, token: c.token, pow: solvePow(c.token, c.pow_difficulty) } })
    expect(r.statusCode).toBe(202)
    await env.drain()
    const mail = env.transport.sent.at(-1)!
    const link = /https:\/\/forms\.test\/v1\/public\/confirm\?token=([^\s"]+)/.exec(mail.text)!
    return { mail, token: decodeURIComponent(link[1]!) }
  }
  const subscriberId = async () => (await env.tx((tx) => tx.selectFrom('audience.subscribers').select('id').executeTakeFirstOrThrow())).id
  const states = () => env.tx((tx) => tx.selectFrom('consent.states as s').innerJoin('consent.purposes as p', 'p.id', 's.purpose_id').select(['p.key', 's.state']).orderBy('p.key').execute())
  const confirm = (token: string) => pub.inject({ method: 'POST', url: '/v1/public/confirm', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: `token=${encodeURIComponent(token)}` })

  it('potvrzovací zpráva je transakční bez měření a bez hlaviček odhlášení, potvrzení až tlačítkem', async () => {
    const { mail, token } = await subscribe('eva@example.com')
    expect(mail).toMatchObject({ stream: 'transactional', to: 'eva@example.com', from: 'Novinky <potvrzeni@info.example.cz>', subject: 'Potvrďte prosím odběr' })
    expect(mail.headers).toEqual({})
    expect(mail.html).not.toMatch(/<img/)
    expect(mail.html).toContain(`href="${PUBLIC_BASE}/v1/public/confirm?token=`)
    // Otevření odkazu (například skenerem pošty) nic nezmění, ukáže jen stránku s tlačítkem.
    const page = await pub.inject({ method: 'GET', url: `/v1/public/confirm?token=${encodeURIComponent(token)}` })
    expect(page.statusCode).toBe(200)
    expect(page.body).toContain('<form method="post" action="/v1/public/confirm">')
    expect(await states()).toEqual([{ key: 'newsletter', state: 'pending' }, { key: 'tracking', state: 'pending' }])
    const done = await confirm(token)
    expect(done.statusCode).toBe(200)
    expect(done.body).toContain('Odběr je potvrzený')
    expect(await states()).toEqual([{ key: 'newsletter', state: 'granted' }, { key: 'tracking', state: 'granted' }])
    const again = await confirm(token)
    expect(again.body).toContain('už byl potvrzený')
  })

  it('udělení má neměnný důkaz s verzí textu a potvrzením a zapíše se do deníku bez adresy', async () => {
    const { token } = await subscribe('petr@example.com', ['newsletter'])
    await confirm(token)
    const evidence = await env.tx((tx) => tx.selectFrom('consent.evidence').select(['action', 'state_after', 'channel', 'purpose_version', 'form_id', 'doi_confirmed_at', 'journal_entry_id']).orderBy('occurred_at').execute())
    expect(evidence.map((e) => [e.action, e.state_after, e.channel])).toEqual([
      ['request', 'pending', 'form'],
      ['grant', 'granted', 'double_opt_in'],
    ])
    expect(evidence[1]!.doi_confirmed_at).not.toBeNull()
    expect(evidence[1]!.form_id).toBe(form.formId)
    const journal = env.journals.consent.entries<Record<string, unknown>>()
    expect(journal).toHaveLength(1)
    expect(journal[0]).toMatchObject({ action: 'grant', channel: 'double_opt_in', purpose_key: 'newsletter', purpose_version: 1, entry_id: evidence[1]!.journal_entry_id })
    expect(JSON.stringify(journal)).not.toContain('petr@example.com')
  })

  it('vypršelý odkaz potvrzení nic nezmění, padělaný odkaz je neplatný', async () => {
    const { token } = await subscribe('stary@example.com')
    await env.tx((tx) => tx.updateTable('consent.doi_requests').set({ expires_at: new Date(Date.now() - 1000) }).execute())
    expect((await confirm(token)).body).toContain('Odkaz vypršel')
    expect((await confirm(token.slice(0, -3) + 'abc')).statusCode).toBe(400)
    expect(await states()).toEqual([{ key: 'newsletter', state: 'pending' }, { key: 'tracking', state: 'pending' }])
  })

  it('odhlášení jedním kliknutím podle RFC 8058 jako urlencoded i multipart, synchronně a bez přesměrování', async () => {
    const { token } = await subscribe('rfc@example.com')
    await confirm(token)
    const sub = await subscriberId()
    const unsub = env.keys.sign(TENANT, { k: 'unsub', s: sub, p: 'newsletter', m: 'msg-1' })
    const r = await pub.inject({ method: 'POST', url: `/v1/public/unsubscribe?token=${encodeURIComponent(unsub)}`, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'List-Unsubscribe=One-Click' })
    expect(r.statusCode).toBe(200)
    expect(r.headers.location).toBeUndefined()
    expect(r.headers['set-cookie']).toBeUndefined()
    expect(r.body).toBe('Odhlášení proběhlo.')
    expect(await states()).toEqual([{ key: 'newsletter', state: 'withdrawn' }, { key: 'tracking', state: 'granted' }])
    const all = env.keys.sign(TENANT, { k: 'unsub', s: sub })
    const boundary = 'xYz123'
    const multipart = `--${boundary}\r\nContent-Disposition: form-data; name="List-Unsubscribe"\r\n\r\nOne-Click\r\n--${boundary}--\r\n`
    const m = await pub.inject({ method: 'POST', url: `/v1/public/unsubscribe?token=${encodeURIComponent(all)}`, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, payload: multipart })
    expect(m.statusCode).toBe(200)
    expect(await states()).toEqual([
      { key: 'newsletter', state: 'withdrawn' },
      { key: 'offers', state: 'objected' },
      { key: 'tracking', state: 'withdrawn' },
    ])
    const actions = env.journals.consent.entries<{ action: string; channel: string }>().filter((e) => e.channel === 'one_click')
    expect(actions.map((a) => a.action).sort()).toEqual(['unsubscribe', 'unsubscribe', 'unsubscribe'])
  })

  it('odhlášení s jiným tělem, neplatným tokenem nebo tokenem jiného druhu se odmítne', async () => {
    const { token } = await subscribe('zly@example.com')
    const sub = await subscriberId()
    const unsub = env.keys.sign(TENANT, { k: 'unsub', s: sub })
    expect((await pub.inject({ method: 'POST', url: `/v1/public/unsubscribe?token=${encodeURIComponent(unsub)}`, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'List-Unsubscribe=Yes' })).statusCode).toBe(422)
    expect((await pub.inject({ method: 'POST', url: `/v1/public/unsubscribe?token=${encodeURIComponent(token)}`, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'List-Unsubscribe=One-Click' })).statusCode).toBe(400)
    expect((await pub.inject({ method: 'POST', url: '/v1/public/unsubscribe?token=v1.neplatny.token.xx', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'List-Unsubscribe=One-Click' })).statusCode).toBe(400)
  })

  it('nedostupný deník souhlasů odhlášení nepotvrdí a nic nezmění, opakování projde', async () => {
    const { token } = await subscribe('denik@example.com', ['newsletter'])
    await confirm(token)
    const unsub = env.keys.sign(TENANT, { k: 'unsub', s: await subscriberId() })
    env.journals.consent.failNext = true
    const r = await pub.inject({ method: 'POST', url: `/v1/public/unsubscribe?token=${encodeURIComponent(unsub)}`, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'List-Unsubscribe=One-Click' })
    expect(r.statusCode).toBe(503)
    expect(r.headers['retry-after']).toBe('5')
    expect((await states()).find((s) => s.key === 'newsletter')!.state).toBe('granted')
    const again = await pub.inject({ method: 'POST', url: `/v1/public/unsubscribe?token=${encodeURIComponent(unsub)}`, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'List-Unsubscribe=One-Click' })
    expect(again.statusCode).toBe(200)
    expect((await states()).find((s) => s.key === 'newsletter')!.state).toBe('withdrawn')
  })

  it('centrum preferencí bez přihlášení: uložení výběru, námitka u výjimky a odhlásit vše', async () => {
    const { token } = await subscribe('pref@example.com', ['newsletter'])
    await confirm(token)
    const pref = env.keys.sign(TENANT, { k: 'pref', s: await subscriberId() })
    const page = await pub.inject({ method: 'GET', url: `/v1/public/preferences?token=${encodeURIComponent(pref)}` })
    expect(page.statusCode).toBe(200)
    expect(page.body).toMatch(/value="newsletter" checked/)
    expect(page.body).toMatch(/value="offers" checked/)
    const save = await pub.inject({ method: 'POST', url: '/v1/public/preferences', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: `token=${encodeURIComponent(pref)}&action=save&purposes=newsletter&purposes=tracking` })
    expect(save.body).toContain('Nastavení je uložené.')
    expect(await states()).toEqual([
      { key: 'newsletter', state: 'granted' },
      { key: 'offers', state: 'objected' },
      { key: 'tracking', state: 'granted' },
    ])
    await pub.inject({ method: 'POST', url: '/v1/public/preferences', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: `token=${encodeURIComponent(pref)}&action=unsubscribe_all` })
    expect((await states()).map((s) => s.state)).toEqual(['withdrawn', 'objected', 'withdrawn'])
  })

  it('správce odvolá souhlas za odběratele s auditem a detail ukáže stav a důkazy', async () => {
    const { token } = await subscribe('admin@example.com', ['newsletter'])
    await confirm(token)
    const id = await subscriberId()
    const auth = { authorization: `Bearer ${await env.token({ roles: ['marketer'] })}` }
    const r = await api.inject({ method: 'POST', url: `/v1/subscribers/${id}/consents/newsletter/withdraw`, headers: auth, payload: { reason: 'Telefonická žádost' } })
    expect(r.statusCode).toBe(200)
    const body = r.json()
    expect(body.consents.find((c: { purpose_key: string }) => c.purpose_key === 'newsletter').state).toBe('withdrawn')
    expect(body.evidence[0]).toMatchObject({ action: 'withdraw', channel: 'admin' })
    const audit = await env.tx((tx) => tx.selectFrom('audit.log').select(['action', 'changed_fields']).where('action', '=', 'consent.withdrawn_by_user').execute())
    expect(audit).toEqual([{ action: 'consent.withdrawn_by_user', changed_fields: ['newsletter'] }])
    expect(JSON.stringify(await env.admin.query('SELECT * FROM audit.log'))).not.toContain('Telefonická')
    const list = await api.inject({ method: 'GET', url: '/v1/subscribers?email=ADMIN%40example.com', headers: auth })
    expect(list.json().items.map((s: { id: string }) => s.id)).toEqual([id])
  })

  it('stav souhlasu pro CRM má tvar podle docs/integrace/marketing-souhlas.md bez adresy a důkazů', async () => {
    const { token } = await subscribe('crm.souhlas@example.com', ['newsletter'])
    await confirm(token)
    const id = await subscriberId()
    const contact = 'c2000000-0000-4000-8000-000000000001'
    await env.tx((tx) => env.registry.ports.audience.linkCrm(tx, id, 'contact', contact))
    const r = await api.inject({ method: 'GET', url: `/v1/subscribers/by-crm-ref/contact/${contact}/consents`, headers: { authorization: `Bearer ${await env.token({ roles: ['crm_integration'] })}` } })
    expect(r.statusCode).toBe(200)
    const body = r.json()
    expect(body.suppressed).toBe(false)
    expect(body.consents.find((c: { purpose: string }) => c.purpose === 'newsletter')).toMatchObject({ purpose: 'newsletter', purpose_type: 'marketing', label: 'Newsletter', status: 'granted' })
    expect(body.consents.find((c: { purpose: string }) => c.purpose === 'offers')).toMatchObject({ purpose_type: 'marketing', status: 'none', changed_at: null })
    expect(JSON.stringify(body)).not.toContain('crm.souhlas@example.com')
    for (const c of body.consents) expect(Object.keys(c).sort()).toEqual(['changed_at', 'label', 'purpose', 'purpose_type', 'status'])
  })

  it('účel: nová verze při změně textu, měření nesmí stát na výjimce', async () => {
    const auth = { authorization: `Bearer ${await env.token()}` }
    const created = await api.inject({ method: 'POST', url: '/v1/consent-purposes', headers: auth, payload: { key: 'akce', type: 'marketing', legal_basis: 'consent', texts: { 'cs-CZ': { label: 'Akce', description: 'Pozvánky na akce' } } } })
    expect(created.statusCode).toBe(201)
    const p = created.json()
    const upd = await api.inject({ method: 'PATCH', url: `/v1/consent-purposes/${p.id}`, headers: { ...auth, 'if-match': `"${p.version}"` }, payload: { texts: { 'cs-CZ': { label: 'Akce a webináře', description: 'Pozvánky' } } } })
    expect(upd.json()).toMatchObject({ current_version: 2, version: 2 })
    expect((await api.inject({ method: 'PATCH', url: `/v1/consent-purposes/${p.id}`, headers: { ...auth, 'if-match': '"1"' }, payload: { status: 'archived' } })).statusCode).toBe(412)
    expect((await api.inject({ method: 'POST', url: '/v1/consent-purposes', headers: auth, payload: { key: 'mereni2', type: 'tracking', legal_basis: 'customer_exemption', texts: { 'cs-CZ': { label: 'M', description: 'M' } } } })).statusCode).toBe(422)
    expect((await api.inject({ method: 'POST', url: '/v1/consent-purposes', headers: auth, payload: { key: 'en_only', type: 'marketing', legal_basis: 'consent', texts: { en: { label: 'M', description: 'M' } } } })).statusCode).toBe(422)
    expect((await api.inject({ method: 'POST', url: '/v1/consent-purposes', headers: { authorization: `Bearer ${await env.token({ roles: ['marketer'] })}` }, payload: { key: 'x1', type: 'marketing', legal_basis: 'consent', texts: { 'cs-CZ': { label: 'M', description: 'M' } } } })).statusCode).toBe(403)
  })

  it('úklid smaže nepotvrzené přihlášení po politice a potvrzené ponechá', async () => {
    await subscribe('nepotvrzeny@example.com', ['newsletter'])
    const kept = await subscribe('potvrzeny@example.com', ['newsletter'])
    await confirm(kept.token)
    await env.tx((tx) => tx.updateTable('consent.doi_requests').set({ created_at: new Date(Date.now() - 8 * 86_400_000) }).execute())
    const ran = await env.scheduler().runDue()
    expect(ran).toContain('consent.pending_cleanup')
    const emails = (await env.tx((tx) => tx.selectFrom('audience.subscribers').select('email').execute())).map((s) => s.email)
    expect(emails).toEqual(['potvrzeny@example.com'])
  })
})
