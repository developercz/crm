import { randomUUID } from 'node:crypto'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { signedHeaders } from '@crm/standard-webhooks'
import { listUnsubscribeHeaders, TransportUnavailable } from '../src/modules/delivery/transport.js'
import { ALLOWED_ORIGIN, createTestEnv, OTHER_TENANT, seedForm, solvePow, TENANT, type TestEnv } from './helpers.js'

// Brána odesílání (ADR-276 až ADR-278), potlačovací seznam, události poskytovatele a blokace odesílání (ADR-226, ADR-243)
// nad náhradním transportem v paměti. Adaptér SES a SNS testuje ses.test.ts, celou cestu přes SES delivery-ses.test.ts.
describe('doručení', () => {
  let env: TestEnv
  let pub: FastifyInstance
  let api: FastifyInstance
  let inbound: FastifyInstance
  let form: Awaited<ReturnType<typeof seedForm>>
  const envs: TestEnv[] = []

  beforeEach(async () => {
    env = await createTestEnv()
    envs.push(env)
    pub = await env.app('public')
    api = await env.app('api')
    inbound = await env.app('inbound')
    form = await seedForm(env, { exemption: true })
    await env.tx((tx) => tx.insertInto('settings.policies').values([{ tenant_id: TENANT, key: 'form_min_fill_seconds', value: '0', changed_by: null }, { tenant_id: TENANT, key: 'form_pow_difficulty', value: '8', changed_by: null }]).execute())
    // Testovací kampaň: obsah skládá test, doručení dělá všechny kontroly.
    env.registry.ports.delivery.registerComposer('test.campaign', {
      compose: async (_tx, entry) => ({ subject: `Kampaň ${String(entry.params.n ?? '')}`, text: 'Text', html: '<p>Text</p>', ...(typeof entry.params.reply_to === 'string' ? { replyTo: entry.params.reply_to } : {}) }),
    })
  })
  afterAll(async () => {
    for (const e of envs) await e.dispose()
  })

  const policy = (key: string, value: unknown) => env.tx((tx) => tx.insertInto('settings.policies').values({ tenant_id: TENANT, key, value: JSON.stringify(value), changed_by: null }).onConflict((oc) => oc.columns(['tenant_id', 'key']).doUpdateSet({ value: JSON.stringify(value) })).execute())
  const submitForm = async (email: string) => {
    const c = (await pub.inject({ method: 'GET', url: `/v1/public/forms/${form.formKey}/challenge`, headers: { origin: ALLOWED_ORIGIN } })).json()
    await pub.inject({ method: 'POST', url: `/v1/public/forms/${form.formKey}/submissions`, headers: { origin: ALLOWED_ORIGIN, 'content-type': 'application/json' }, payload: { email, purposes: ['newsletter'], token: c.token, pow: solvePow(c.token, c.pow_difficulty) } })
  }
  const auth = async (roles = ['admin']) => ({ authorization: `Bearer ${await env.token({ roles })}` })
  const providerEvent = (events: unknown[], secret = env.providerSecret) => {
    const payload = JSON.stringify({ events })
    return inbound.inject({ method: 'POST', url: `/v1/inbound/provider/${TENANT}/events`, headers: { 'content-type': 'application/json', ...signedHeaders([secret], `evt_${randomUUID()}`, Math.floor(Date.now() / 1000), payload) }, payload })
  }
  const outgoing = () => env.tx((tx) => tx.selectFrom('delivery.outgoing').select(['id', 'kind', 'stream', 'status', 'skip_reason', 'attempts', 'last_error_code', 'provider_message_id', 'available_at', 'outcome']).orderBy('created_at').execute())
  // Odběratel se stavem souhlasu s účelem newsletter (souhlas) nebo offers (výjimka pro vlastní zákazníky).
  const subscriber = async (email: string, states: Record<string, string> = { newsletter: 'granted' }) =>
    env.tx(async (tx) => {
      const sub = await tx.insertInto('audience.subscribers').values({ tenant_id: TENANT, email, email_hash: env.keys.emailHash(TENANT, email), first_name: null, last_name: null, locale: 'cs-CZ', source: 'api', crm_contact_id: null, crm_lead_id: null, confirmed_at: new Date(), erased_at: null }).returning('id').executeTakeFirstOrThrow()
      for (const [key, state] of Object.entries(states)) {
        const p = await tx.selectFrom('consent.purposes').select('id').where('key', '=', key).executeTakeFirstOrThrow()
        await tx.insertInto('consent.states').values({ tenant_id: TENANT, subscriber_id: sub.id, purpose_id: p.id, state, purpose_version: 1, changed_at: new Date() }).execute()
      }
      return sub.id
    })
  const campaign = (subscriberId: string, n: number, o: { purpose?: string; replyTo?: string } = {}) =>
    env.tx((tx) => env.registry.ports.delivery.submit(tx, { dedupeKey: `test.campaign:${subscriberId}:${n}`, stream: 'bulk', kind: 'test.campaign', subscriberId, purposeKey: o.purpose ?? 'newsletter', params: { n, ...(o.replyTo ? { reply_to: o.replyTo } : {}) } }))
  const past = () => env.tx((tx) => tx.updateTable('delivery.outgoing').set({ available_at: new Date(Date.now() - 1000) }).where('status', '=', 'queued').execute())

  it('potvrzovací zpráva odejde transakčním proudem jednou a stejný klíč deduplikace nic nezařadí podruhé', async () => {
    await submitForm('jedna@example.com')
    await env.drain()
    await env.drain()
    expect(env.transport.sent).toHaveLength(1)
    expect(env.transport.sent[0]).toMatchObject({ stream: 'transactional', kind: 'delivery.doi_confirmation', from: 'Novinky <potvrzeni@info.example.cz>', headers: {} })
    const [m] = await outgoing()
    expect(m).toMatchObject({ status: 'sent', stream: 'transactional', attempts: 1 })
    const sub = await subscriber('dva@example.com')
    expect((await campaign(sub, 1)).created).toBe(true)
    expect((await campaign(sub, 1)).created).toBe(false)
    expect(await env.metrics.render()).toMatch(/marketing_delivery_deduplicated_total\{kind="test.campaign"\} 1/)
    await env.drain()
    expect(env.transport.sent.filter((s) => s.kind === 'test.campaign')).toHaveLength(1)
  })

  it('nedostupný poskytovatel zprávu zopakuje s odstupem a po vyčerpání pokusů skončí ve stavu failed, omezení pokus nepočítá', async () => {
    await policy('delivery_max_attempts', 2)
    await submitForm('vypadek@example.com')
    env.transport.failNext = new TransportUnavailable('provider_down')
    await env.drain()
    const [first] = await outgoing()
    expect(first).toMatchObject({ status: 'queued', attempts: 1, last_error_code: 'provider_down' })
    expect(first!.available_at.getTime()).toBeGreaterThan(Date.now())
    await past()
    env.transport.failNext = new TransportUnavailable('ses_throttled', 'throttled', 1)
    await env.drain()
    expect((await outgoing())[0]).toMatchObject({ status: 'queued', attempts: 1, last_error_code: 'ses_throttled' })
    await past()
    env.transport.failNext = new TransportUnavailable('provider_down')
    await env.drain()
    expect((await outgoing())[0]).toMatchObject({ status: 'failed', attempts: 2 })
    expect(await env.metrics.render()).toMatch(/marketing_messages_total\{kind="delivery.doi_confirmation",outcome="dead",stream="transactional"\} 1/)
  })

  it('nejistá zpráva se nepošle znovu, událost send ji potvrdí a bez události se po lhůtě vrátí do fronty', async () => {
    const a = await subscriber('nejista@example.com')
    const b = await subscriber('nejista2@example.com')
    await campaign(a, 1)
    env.transport.failNext = new TransportUnavailable('ses_timeout', 'uncertain')
    await env.drain()
    expect((await outgoing())[0]).toMatchObject({ status: 'uncertain', last_error_code: 'ses_timeout' })
    await env.drain()
    expect(env.transport.sent).toHaveLength(0)
    const [m] = await outgoing()
    expect((await providerEvent([{ id: 'send-1', type: 'send', message_id: 'ses-1', mk_message_id: m!.id, occurred_at: new Date().toISOString() }])).statusCode).toBe(202)
    await env.drain()
    expect((await outgoing())[0]).toMatchObject({ status: 'sent', provider_message_id: 'ses-1' })
    await campaign(b, 1)
    env.transport.failNext = new TransportUnavailable('ses_connection_reset', 'uncertain')
    await env.drain()
    await env.tx((tx) => tx.updateTable('delivery.outgoing').set({ lease_until: new Date(Date.now() - 1000) }).where('status', '=', 'uncertain').execute())
    await env.drain()
    expect(env.transport.sent).toHaveLength(1)
    expect((await outgoing())[1]).toMatchObject({ status: 'sent', attempts: 2 })
    expect(await env.metrics.render()).toMatch(/marketing_delivery_uncertain_resent_total 1/)
  })

  it('pod spadlý během odeslání nechá zprávu nejistou, ne k odeslání', async () => {
    const a = await subscriber('pad@example.com')
    await campaign(a, 1)
    await env.tx((tx) => tx.updateTable('delivery.outgoing').set({ status: 'sending', lease_until: new Date(Date.now() - 1000), attempts: 1 }).execute())
    await env.drain()
    expect(env.transport.sent).toHaveLength(0)
    expect((await outgoing())[0]).toMatchObject({ status: 'uncertain', last_error_code: 'lease_expired' })
  })

  it('blokované odesílání po obnově zprávu odloží a zamčený, potlačený nebo vymazaný odběratel ji nedostane', async () => {
    await env.tx((tx) => env.registry.ports.delivery.blockSending(tx, new Date()))
    await submitForm('blok@example.com')
    await env.drain()
    expect(env.transport.sent).toHaveLength(0)
    expect((await outgoing())[0]).toMatchObject({ status: 'queued', attempts: 0 })
    await env.tx((tx) => env.registry.ports.delivery.openSending(tx))
    await api.inject({ method: 'POST', url: '/v1/suppressions', headers: await auth(), payload: { email: 'blok@example.com' } })
    const locked = await subscriber('zamceny@example.com')
    await env.tx((tx) => env.registry.ports.audience.lock(tx, [locked], randomUUID(), 'marketing'))
    await campaign(locked, 1)
    await env.drain()
    expect(env.transport.sent).toHaveLength(0)
    expect((await outgoing()).map((o) => [o.kind, o.status, o.skip_reason])).toEqual([
      ['delivery.doi_confirmation', 'skipped', 'suppressed'],
      ['test.campaign', 'skipped', 'locked'],
    ])
  })

  it('obchodní sdělení jen se souhlasem v okamžiku odeslání, s hlavičkami RFC 8058, Reply-To a odhlášením jedním kliknutím', async () => {
    const granted = await subscriber('souhlas@example.com')
    const none = await subscriber('bez@example.com', {})
    const objected = await subscriber('namitka@example.com', { offers: 'objected' })
    const customer = await subscriber('zakaznik@example.com', {})
    await campaign(granted, 1, { replyTo: 'Obchodník <obchodnik@example.cz>' })
    await campaign(none, 1)
    await campaign(objected, 1, { purpose: 'offers' })
    await campaign(customer, 1, { purpose: 'offers' })
    await campaign(granted, 2, { purpose: 'tracking' })
    await campaign(granted, 3, { replyTo: 'neplatna adresa\r\nBcc: x@example.com' })
    await env.drain()
    const sent = env.transport.sent
    expect(sent.map((s) => s.to).sort()).toEqual(['souhlas@example.com', 'zakaznik@example.com'])
    const m = sent.find((s) => s.to === 'souhlas@example.com')!
    expect(m).toMatchObject({ stream: 'bulk', from: 'Novinky <novinky@news.example.cz>', replyTo: 'Obchodník <obchodnik@example.cz>' })
    expect(m.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click')
    expect(m.headers['List-Unsubscribe']).toMatch(/^<https:\/\/forms\.test\/v1\/public\/unsubscribe\?token=v1\.[^>]+>$/)
    expect((await outgoing()).filter((o) => o.status === 'skipped').map((o) => o.skip_reason).sort()).toEqual(['invalid_reply_to', 'no_consent', 'no_consent', 'no_consent'])
    // Odhlášení jedním kliknutím z hlavičky a další zpráva už neodejde.
    const url = new URL(m.headers['List-Unsubscribe']!.slice(1, -1))
    const r = await pub.inject({ method: 'POST', url: `${url.pathname}${url.search}`, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'List-Unsubscribe=One-Click' })
    expect(r.statusCode).toBe(200)
    await campaign(granted, 4)
    await env.drain()
    expect(env.transport.sent).toHaveLength(2)
    expect((await outgoing()).at(-1)).toMatchObject({ status: 'skipped', skip_reason: 'no_consent' })
  })

  it('nahřívání: denní strop po dnech s odesláním, zbytek kampaně čeká na další den, stav v API', async () => {
    await policy('warmup_daily_limits', [2, 3])
    for (let i = 0; i < 6; i++) await campaign(await subscriber(`nahrivani${i}@example.com`), 1)
    await env.drain()
    expect(env.transport.sent).toHaveLength(2)
    const status = (await api.inject({ method: 'GET', url: '/v1/delivery/status', headers: await auth(['analyst']) })).json()
    expect(status.bulk).toMatchObject({ state: 'active', warmup_day: 0, daily_limit: 2, sent_today: 2, queued: 4 })
    // Další den: posun dat dnešních čítačů a dne nahřívání o den zpět.
    await env.tx(async (tx) => {
      await tx.updateTable('delivery.daily_usage').set({ day: '2000-01-01' }).execute()
      await tx.updateTable('delivery.warmup').set({ current_day: '2000-01-01' }).execute()
    })
    await env.drain()
    expect(env.transport.sent).toHaveLength(5)
    expect((await api.inject({ method: 'GET', url: '/v1/delivery/status', headers: await auth() })).json().bulk).toMatchObject({ warmup_day: 1, daily_limit: 3, sent_today: 3, queued: 1 })
    // Transakční zprávy strop nahřívání nemají.
    await submitForm('transakcni@example.com')
    await env.drain()
    expect(env.transport.sent.at(-1)!.stream).toBe('transactional')
  })

  it('stížnosti nad prahem hromadné odesílání zastaví, transakční jde dál, obnovení jen s mk:delivery:manage a If-Match', async () => {
    await policy('reputation_min_sample', 4)
    const subs = []
    for (let i = 0; i < 4; i++) subs.push(await subscriber(`rep${i}@example.com`))
    for (const s of subs) await campaign(s, 1)
    await env.drain()
    expect(env.transport.sent).toHaveLength(4)
    const rep0 = env.transport.sent.find((s) => s.to === 'rep0@example.com')!
    expect((await providerEvent([{ id: 'c1', type: 'complaint', message_id: rep0.providerMessageId, occurred_at: new Date().toISOString(), subtype: 'abuse' }])).statusCode).toBe(202)
    await env.drain()
    let status = (await api.inject({ method: 'GET', url: '/v1/delivery/status', headers: await auth() })).json()
    expect(status.bulk).toMatchObject({ state: 'paused', reason: 'complaint_rate', reputation: { sample: 4, complaint_rate: 25 } })
    await campaign(subs[1]!, 2)
    await submitForm('stale-jde@example.com')
    await env.drain()
    expect(env.transport.sent.slice(4).map((s) => s.stream)).toEqual(['transactional'])
    const audit = await env.tx((tx) => tx.selectFrom('audit.log').select(['action', 'actor_type']).where('action', 'like', 'delivery.%').execute())
    expect(audit).toEqual([{ action: 'delivery.bulk_paused', actor_type: 'system' }])
    expect(await env.metrics.render()).toMatch(/marketing_delivery_warmup_transitions_total\{reason="complaint_rate",to="paused"\} 1/)
    const resumeBody = { reason_code: 'cause_resolved', note: 'Seznam vyčištěn po kontrole zdroje' }
    expect((await api.inject({ method: 'POST', url: '/v1/delivery/bulk-sending/resume', headers: { ...(await auth(['marketer'])), 'if-match': `"${status.version}"` }, payload: resumeBody })).statusCode).toBe(403)
    expect((await api.inject({ method: 'POST', url: '/v1/delivery/bulk-sending/resume', headers: { ...(await auth()), 'if-match': '"999"' }, payload: resumeBody })).statusCode).toBe(412)
    const resumed = await api.inject({ method: 'POST', url: '/v1/delivery/bulk-sending/resume', headers: { ...(await auth()), 'if-match': `"${status.version}"` }, payload: resumeBody })
    expect(resumed.statusCode).toBe(200)
    expect(resumed.json().bulk).toMatchObject({ state: 'slowed', reason: null })
    expect((await api.inject({ method: 'POST', url: '/v1/delivery/bulk-sending/resume', headers: { ...(await auth()), 'if-match': resumed.headers.etag as string }, payload: resumeBody })).statusCode).toBe(409)
    await env.drain()
    expect(env.transport.sent.at(-1)!.stream).toBe('bulk')
    status = (await api.inject({ method: 'GET', url: '/v1/delivery/status', headers: await auth() })).json()
    const paused = await api.inject({ method: 'POST', url: '/v1/delivery/bulk-sending/pause', headers: { ...(await auth()), 'if-match': `"${status.version}"` }, payload: { reason_code: 'planned_maintenance' } })
    expect(paused.json().bulk).toMatchObject({ state: 'paused', reason: 'manual' })
  })

  it('zastavení a obnovení vyžaduje kód důvodu, poznámka bez osobních údajů a důvod jde do auditu (ADR-298)', async () => {
    const statusOf = async () => (await api.inject({ method: 'GET', url: '/v1/delivery/status', headers: await auth() })).json()
    const act = async (action: 'pause' | 'resume', payload: unknown) => {
      const s = await statusOf()
      const opts: InjectOptions = { method: 'POST', url: `/v1/delivery/bulk-sending/${action}`, headers: { ...(await auth()), 'if-match': `"${s.version}"` } }
      if (payload !== undefined) Object.assign(opts, { payload })
      return api.inject(opts)
    }
    if ((await statusOf()).bulk.state === 'paused') expect((await act('resume', { reason_code: 'false_alarm' })).statusCode).toBe(200)
    // Bez těla, s neznámým kódem nebo s kódem jiné operace je to 422 a stav se nemění.
    expect((await act('pause', undefined)).statusCode).toBe(422)
    const unknown = await act('pause', { reason_code: 'nevim' })
    expect(unknown.statusCode).toBe(422)
    expect(unknown.json().errors[0].field).toBe('reason_code')
    expect((await act('pause', { reason_code: 'cause_resolved' })).statusCode).toBe(422)
    expect((await act('pause', { reason_code: 'content_review', extra: 1 })).statusCode).toBe(422)
    const other = await act('pause', { reason_code: 'other', note: '   ' })
    expect(other.json().errors).toEqual([{ field: 'note', message: 'U důvodu Jiný důvod napište krátkou poznámku.' }])
    for (const note of ['Stížnost od jan.novak@example.com', 'Volal +420 777 123 456']) {
      const r = await act('pause', { reason_code: 'list_quality', note })
      expect(r.statusCode).toBe(422)
      expect(r.json().errors).toEqual([{ field: 'note', message: 'Poznámka nesmí obsahovat e-mailovou adresu ani telefonní číslo. Audit osobní údaje neukládá.' }])
    }
    expect((await statusOf()).bulk.state).not.toBe('paused')
    const p = await act('pause', { reason_code: 'other', note: '  Kontrola obsahu kampaně Prosinec  ' })
    expect(p.statusCode).toBe(200)
    const r = await act('resume', { reason_code: 'maintenance_finished', note: null })
    expect(r.statusCode).toBe(200)
    const rows = await env.tx((tx) => tx.selectFrom('audit.log').select(['action', 'actor_type', 'reason_code', 'note']).where('action', 'in', ['delivery.bulk_paused', 'delivery.bulk_resumed']).where('actor_type', '=', 'user').orderBy('created_at', 'desc').limit(2).execute())
    expect(rows).toEqual([
      { action: 'delivery.bulk_resumed', actor_type: 'user', reason_code: 'maintenance_finished', note: null },
      { action: 'delivery.bulk_paused', actor_type: 'user', reason_code: 'other', note: 'Kontrola obsahu kampaně Prosinec' },
    ])
    // Audit API vrací důvod i poznámku, záznamy bez důvodu mají null.
    const list = (await api.inject({ method: 'GET', url: '/v1/audit?limit=50', headers: await auth() })).json().items as { action: string; reason_code: string | null; note: string | null }[]
    expect(list.find((x) => x.action === 'delivery.bulk_paused' && x.reason_code === 'other')).toMatchObject({ note: 'Kontrola obsahu kampaně Prosinec' })
    expect(list.find((x) => x.action === 'delivery.bulk_resumed' && x.reason_code === 'maintenance_finished')).toMatchObject({ note: null })
    expect(list.every((x) => 'reason_code' in x && 'note' in x)).toBe(true)
  })

  it('trvalé odrazy nad prahem zpomalení sníží denní strop na politiku warmup_slowdown_percent', async () => {
    await policy('reputation_min_sample', 4)
    await policy('warmup_daily_limits', [10])
    const subs = []
    for (let i = 0; i < 4; i++) subs.push(await subscriber(`odraz${i}@example.com`))
    for (const s of subs) await campaign(s, 1)
    await env.drain()
    await providerEvent([{ id: 'b1', type: 'hard_bounce', message_id: env.transport.sent[0]!.providerMessageId, occurred_at: new Date().toISOString(), subtype: 'Permanent/General' }])
    await policy('bulk_bounce_rate_pause_percent', 50)
    await env.drain()
    const status = (await api.inject({ method: 'GET', url: '/v1/delivery/status', headers: await auth() })).json()
    expect(status.bulk).toMatchObject({ state: 'slowed', reason: 'bounce_rate', daily_limit: 5 })
  })

  it('stížnost potlačí adresu a odvolá souhlas, not-spam ne, trvalý odraz potlačí, opakovaná událost nic nezdvojí a podpis se ověřuje', async () => {
    const a = await subscriber('stiznost@example.com')
    const b = await subscriber('odraz@example.com')
    const c = await subscriber('nespam@example.com')
    for (const s of [a, b, c]) await campaign(s, 1)
    await env.drain()
    const pid = (to: string) => env.transport.sent.find((s) => s.to === to)!.providerMessageId
    expect((await providerEvent([{ id: 'e1', type: 'complaint', message_id: pid('stiznost@example.com'), occurred_at: new Date().toISOString() }], 'whsec_' + Buffer.alloc(32, 9).toString('base64'))).statusCode).toBe(401)
    for (let i = 0; i < 2; i++) expect((await providerEvent([{ id: 'e1', type: 'complaint', message_id: pid('stiznost@example.com'), occurred_at: new Date().toISOString(), subtype: 'abuse' }])).statusCode).toBe(202)
    await providerEvent([{ id: 'e2', type: 'hard_bounce', message_id: pid('odraz@example.com'), occurred_at: new Date().toISOString() }])
    await providerEvent([{ id: 'e3', type: 'complaint', message_id: pid('nespam@example.com'), occurred_at: new Date().toISOString(), subtype: 'not-spam' }])
    expect((await providerEvent([{ bad: true }])).statusCode).toBe(422)
    await env.drain()
    const list = (await api.inject({ method: 'GET', url: '/v1/suppressions', headers: await auth() })).json()
    expect(list.items.map((s: { reason: string; email: string }) => [s.reason, s.email]).sort()).toEqual([
      ['complaint', 'stiznost@example.com'],
      ['hard_bounce', 'odraz@example.com'],
    ])
    // Stížnost odvolá souhlas s newsletterem a u výjimky pro vlastní zákazníky ji zapíše jako námitku (P4).
    const evidence = await env.tx((tx) => tx.selectFrom('consent.evidence').select(['action', 'channel', 'purpose_key']).where('channel', '=', 'complaint').orderBy('purpose_key').execute())
    expect(evidence).toEqual([
      { action: 'withdraw', channel: 'complaint', purpose_key: 'newsletter' },
      { action: 'object', channel: 'complaint', purpose_key: 'offers' },
    ])
    const events = await env.tx((tx) => tx.selectFrom('delivery.events').select(['type']).orderBy('type').execute())
    expect(events.map((e) => e.type)).toEqual(['complaint', 'complaint_not_spam', 'hard_bounce'])
    expect((await outgoing()).map((o) => o.outcome).sort()).toEqual(['bounced', 'complained', null])
  })

  it('dočasné odrazy potlačí adresu až po politice soft_bounce_suppress_after v okně soft_bounce_window_days', async () => {
    await policy('soft_bounce_suppress_after', 2)
    await policy('soft_bounce_window_days', 1)
    const a = await subscriber('mekky@example.com')
    await campaign(a, 1)
    await env.drain()
    const m = env.transport.sent[0]!
    await providerEvent([{ id: 's0', type: 'soft_bounce', message_id: m.providerMessageId, occurred_at: new Date(Date.now() - 3 * 86_400_000).toISOString() }])
    await providerEvent([{ id: 's1', type: 'soft_bounce', message_id: m.providerMessageId, occurred_at: new Date().toISOString() }])
    await env.drain()
    expect((await api.inject({ method: 'GET', url: '/v1/suppressions', headers: await auth() })).json().items).toEqual([])
    await providerEvent([{ id: 's2', type: 'soft_bounce', message_id: m.providerMessageId, occurred_at: new Date().toISOString() }])
    await env.drain()
    expect((await api.inject({ method: 'GET', url: '/v1/suppressions', headers: await auth() })).json().items[0].reason).toBe('soft_bounce')
  })

  it('ruční potlačení přidá a odebere jen oprávněný, odraz ani stížnost odebrat nejde', async () => {
    const add = await api.inject({ method: 'POST', url: '/v1/suppressions', headers: await auth(['marketer']), payload: { email: 'Rucne@Example.com' } })
    expect(add.statusCode).toBe(201)
    expect(add.json()).toMatchObject({ reason: 'manual', email: null, subscriber_id: null })
    expect((await api.inject({ method: 'POST', url: '/v1/suppressions', headers: await auth(['marketer']), payload: { email: 'rucne@example.com' } })).statusCode).toBe(200)
    expect((await api.inject({ method: 'DELETE', url: `/v1/suppressions/${add.json().id}`, headers: await auth(['marketer']) })).statusCode).toBe(403)
    expect((await api.inject({ method: 'DELETE', url: `/v1/suppressions/${add.json().id}`, headers: await auth() })).statusCode).toBe(204)
    const hash = env.keys.emailHash(TENANT, 'jina@example.com')
    const s = await env.tx((tx) => env.registry.ports.delivery.suppress(tx, hash, 'complaint', null))
    expect((await api.inject({ method: 'DELETE', url: `/v1/suppressions/${s.id}`, headers: await auth() })).statusCode).toBe(409)
    expect(JSON.stringify((await env.admin.query('SELECT * FROM delivery.suppressions')).rows)).not.toMatch(/rucne|jina/)
  })

  it('fronta a události nenesou adresy ani obsah a jiný tenant je nevidí', async () => {
    const a = await subscriber('soukromi@example.com')
    await campaign(a, 1)
    await env.drain()
    await providerEvent([{ id: 'd1', type: 'delivered', message_id: env.transport.sent[0]!.providerMessageId, occurred_at: new Date().toISOString() }])
    await env.drain()
    for (const table of ['delivery.outgoing', 'delivery.events', 'delivery.daily_usage', 'delivery.warmup', 'platform.inbox']) expect(JSON.stringify((await env.admin.query(`SELECT * FROM ${table}`)).rows)).not.toMatch(/soukromi|Kampaň|<p>/)
    for (const table of ['delivery.outgoing', 'delivery.events', 'delivery.daily_usage', 'delivery.warmup', 'delivery.sender_domains'] as const) expect(await env.tx((tx) => tx.selectFrom(table).selectAll().execute(), OTHER_TENANT)).toEqual([])
    await expect(env.tx((tx) => tx.insertInto('delivery.outgoing').values({ tenant_id: TENANT, id: randomUUID(), dedupe_key: 'x', stream: 'bulk', kind: 'test.campaign', params: '{}', available_at: new Date(), subscriber_id: null, purpose_key: null, ref_id: null, lease_until: null, email_hash: null, provider_message_id: null, last_error_code: null, skip_reason: null, outcome: null, sending_at: null, sent_at: null }).execute(), OTHER_TENANT)).rejects.toThrow(/row-level security/)
  })

  it('stav odesílacích domén z úlohy a metriky brány bez adres', async () => {
    await env.scheduler().runDue()
    const status = (await api.inject({ method: 'GET', url: '/v1/delivery/status', headers: await auth() })).json()
    expect(status.sender_domains).toEqual([
      { stream: 'bulk', domain: 'news.example.cz', verified: true, dkim: 'verified', mail_from: 'verified', error_code: null, checked_at: expect.any(String) },
      { stream: 'transactional', domain: 'info.example.cz', verified: true, dkim: 'verified', mail_from: 'verified', error_code: null, checked_at: expect.any(String) },
    ])
    expect(status).toMatchObject({ sending_gate: 'open', provider: 'memory', version: 1 })
    const metrics = await env.metrics.render()
    expect(metrics).toMatch(/marketing_sender_domain_ok\{check="dkim",stream="bulk"\} 1/)
    expect(metrics).toMatch(/marketing_delivery_bulk_state\{state="paused"\} 0/)
    expect(metrics).toMatch(/marketing_delivery_queue_messages\{status="queued",stream="bulk"\} 0/)
    expect(metrics).not.toMatch(/@/)
  })

  it('hlavičky RFC 8058 mají jednu HTTPS URI a List-Unsubscribe=One-Click', () => {
    expect(listUnsubscribeHeaders('https://forms.test/v1/public/unsubscribe?token=x', 'unsub@info.example.cz')).toEqual({ 'List-Unsubscribe': '<https://forms.test/v1/public/unsubscribe?token=x>, <mailto:unsub@info.example.cz>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' })
    expect(() => listUnsubscribeHeaders('http://forms.test/x')).toThrow(/HTTPS/)
  })
})
