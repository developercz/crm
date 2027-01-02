import { runRetention } from '../src/platform/retention.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { DEFAULT_THEME, type TemplateContent } from '@crm/email-templates'
import { TransportUnavailable } from '../src/modules/delivery/transport.js'
import { createTestEnv, OTHER_TENANT, PUBLIC_BASE, TENANT, type TestEnv } from './helpers.js'

// Kampaně (ADR-283, ADR-285 až ADR-287): koncept s připnutou verzí šablony, účel souhlasu, plánování v pásmu tenanta,
// snímek příjemců v okamžiku odeslání, odeslání jen bránou odesílání M6 (kontrola souhlasu a potlačení těsně před
// odesláním, deduplikace), proměnné a podmíněné bloky z atributů s účelem personalizace, zrušení, přehled jen s počty
// včetně výsledků doručení a izolace tenantů.

const content = (): TemplateContent => ({
  locales: ['cs-CZ', 'en-GB'],
  default_locale: 'cs-CZ',
  subject: { 'cs-CZ': [{ type: 'text', text: 'Novinky pro ' }, { type: 'var', name: 'attr.osloveni', fallback: 'vás' }], 'en-GB': [{ type: 'text', text: 'News' }] },
  preheader: { 'cs-CZ': 'Prosinec', 'en-GB': 'December' },
  theme: { ...DEFAULT_THEME },
  blocks: [
    { id: 'h1', type: 'heading', level: 1, align: 'left', text: { 'cs-CZ': [{ type: 'text', text: 'Dobrý den, ' }, { type: 'var', name: 'attr.osloveni', fallback: 'příteli' }], 'en-GB': [{ type: 'text', text: 'Hello' }] } },
    { id: 'v1', type: 'text', align: 'left', visible_if: { field: 'attr.vip', op: 'eq', value: true }, content: { 'cs-CZ': [{ type: 'paragraph', children: [{ type: 'text', text: 'Sleva pro VIP' }] }], 'en-GB': [{ type: 'paragraph', children: [{ type: 'text', text: 'VIP discount' }] }] } },
    { id: 'f1', type: 'footer' },
  ],
})

describe('kampaně', () => {
  let env: TestEnv
  let api: FastifyInstance
  const auth = async (roles = ['marketer']) => ({ authorization: `Bearer ${await env.token({ roles })}` })
  const ids: Record<string, string> = {}
  let templateId = ''
  let segmentId = ''
  const dispatch = async () => env.registry.modules.find((m) => m.id === 'campaigns')!.jobs![0]!.run(TENANT)
  const get = async (id: string) => (await api.inject({ method: 'GET', url: `/v1/campaigns/${id}`, headers: await auth(['analyst']) })).json()
  const post = async (path: string, payload: Record<string, unknown> | undefined, version: number, roles = ['marketer']) => {
    const opts: InjectOptions = { method: 'POST', url: path, headers: { ...(await auth(roles)), 'if-match': `"${version}"` } }
    if (payload !== undefined) opts.payload = payload
    return api.inject(opts)
  }
  const create = async (over: Record<string, unknown> = {}) => api.inject({ method: 'POST', url: '/v1/campaigns', headers: await auth(), payload: { name: 'Prosincový newsletter', template_id: templateId, segment_id: segmentId, purpose_key: 'newsletter', ...over } })
  const policy = (key: string, value: unknown) => env.tx((tx) => tx.insertInto('settings.policies').values({ tenant_id: TENANT, key, value: JSON.stringify(value), changed_by: null, changed_at: new Date() }).onConflict((oc) => oc.columns(['tenant_id', 'key']).doUpdateSet({ value: JSON.stringify(value) })).execute())

  beforeAll(async () => {
    env = await createTestEnv()
    api = await env.app('api')
    const r = await api.inject({ method: 'PUT', url: '/v1/settings/sender-identity', headers: { ...(await auth(['admin'])), 'if-match': '"0"' }, payload: { legal_name: 'Example s.r.o.', address: 'Ukázková 1, Praha', registration: null } })
    expect(r.statusCode).toBe(200)
    await env.tx(async (tx) => {
      for (const [key, type, basis] of [['newsletter', 'marketing', 'consent'], ['mereni', 'tracking', 'consent'], ['nabidky', 'marketing', 'customer_exemption']] as const) {
        const p = await tx.insertInto('consent.purposes').values({ tenant_id: TENANT, key, type, legal_basis: basis }).returning('id').executeTakeFirstOrThrow()
        await tx.insertInto('consent.purpose_versions').values({ tenant_id: TENANT, purpose_id: p.id, version: 1, texts: JSON.stringify({ 'cs-CZ': { label: key, description: key } }), created_by: null }).execute()
        ids[`purpose:${key}`] = p.id
      }
      for (const [key, type, purposes] of [['osloveni', 'string', ['personalization']], ['vip', 'boolean', ['segmentation', 'personalization']], ['mesto', 'string', ['segmentation']]] as const) {
        await tx.insertInto('crm_connector.field_mappings').values({ tenant_id: TENANT, crm_type: 'contact', crm_field: `custom.${key}`, crm_field_type: 'string', attribute_key: key, attribute_type: type, currency: null, label: key, purposes: [...purposes], personal: false, created_by: null, updated_by: null }).execute()
        const a = await tx.insertInto('audience.attributes').values({ tenant_id: TENANT, key, type, source: 'crm' }).returning('id').executeTakeFirstOrThrow()
        ids[`attr:${key}`] = a.id
      }
      // Odběratelé: Jana (souhlas, VIP), Petr (souhlas), Eva (souhlas, potlačená), Karel (bez souhlasu), Olga (souhlas, zámek výmazu).
      for (const [name, state, extra] of [['jana', 'granted', 'vip'], ['petr', 'granted', ''], ['eva', 'granted', 'suppressed'], ['karel', 'withdrawn', ''], ['olga', 'granted', 'locked'], ['ivo', 'granted', '']] as const) {
        const hash = Buffer.alloc(32, name.charCodeAt(0) + name.length)
        const s = await tx.insertInto('audience.subscribers').values({ tenant_id: TENANT, email: `${name}@example.com`, email_hash: hash, first_name: null, last_name: null, locale: name === 'ivo' ? 'en-GB' : 'cs-CZ', source: 'crm', crm_contact_id: null, crm_lead_id: null, confirmed_at: null, erased_at: null }).returning('id').executeTakeFirstOrThrow()
        ids[name] = s.id
        await tx.insertInto('consent.states').values({ tenant_id: TENANT, subscriber_id: s.id, purpose_id: ids['purpose:newsletter']!, state, purpose_version: 1, changed_at: new Date() }).execute()
        const attr = (key: string, value: unknown) => tx.insertInto('audience.subscriber_attributes').values({ tenant_id: TENANT, subscriber_id: s.id, attribute_id: ids[`attr:${key}`]!, crm_type: 'contact', crm_id: s.id, value: JSON.stringify(value), updated_at: new Date() }).execute()
        await attr('mesto', 'Brno')
        await attr('osloveni', name === 'jana' ? 'paní Jano' : 'pane')
        await attr('vip', extra === 'vip')
        if (extra === 'suppressed') await tx.insertInto('delivery.suppressions').values({ tenant_id: TENANT, email_hash: hash, reason: 'complaint', created_by: null, removed_at: null, removed_by: null }).execute()
        if (extra === 'locked') await tx.insertInto('audience.erasure_locks').values({ tenant_id: TENANT, subscriber_id: s.id, request_id: s.id, acquired_at: new Date() }).execute()
      }
    })
    const t = await api.inject({ method: 'POST', url: '/v1/templates', headers: await auth(), payload: { name: 'Newsletter', content: content() } })
    expect(t.statusCode, t.body).toBe(201)
    templateId = t.json().id
    const s = await api.inject({ method: 'POST', url: '/v1/segments', headers: await auth(), payload: { name: 'Brno', condition: { field: 'attr.mesto', op: 'eq', value: 'Brno' } } })
    expect(s.statusCode).toBe(201)
    segmentId = s.json().id
  })
  afterAll(() => env.dispose())

  it('šablona: proměnná z atributu jen s účelem personalizace, podmínka bloku jen nad atributem s personalizací', async () => {
    const bad = content()
    ;(bad.blocks[0] as { text: Record<string, unknown[]> }).text['cs-CZ']!.push({ type: 'var', name: 'attr.mesto' })
    const r = await api.inject({ method: 'POST', url: '/v1/template-previews', headers: await auth(), payload: { content: bad } })
    expect(r.statusCode).toBe(422)
    expect(r.json().errors).toEqual([{ field: 'content.blocks.0.text.cs-CZ.2.name', message: 'Atribut attr.mesto nemá účel personalizace, do šablony ho nejde vložit.' }])
    const cond = content()
    ;(cond.blocks[1] as { visible_if: unknown }).visible_if = { field: 'attr.mesto', op: 'eq', value: 'Brno' }
    const r2 = await api.inject({ method: 'POST', url: '/v1/template-previews', headers: await auth(), payload: { content: cond } })
    expect(r2.json().errors).toEqual([{ field: 'content.blocks.1.visible_if.field', message: 'Pole attr.mesto neexistuje nebo nemá účel, pro který ho podmínka používá.' }])
    const attrs = await api.inject({ method: 'GET', url: '/v1/template-attributes', headers: await auth(['analyst']) })
    expect(attrs.json().items).toEqual([{ key: 'osloveni', type: 'string', label: 'osloveni', personal: false }, { key: 'vip', type: 'boolean', label: 'vip', personal: false }])
    // Náhled s ukázkovými daty ukáže podmíněný blok s upozorněním, náhled s daty odběratele ho vyhodnotí.
    const sample = await api.inject({ method: 'POST', url: '/v1/template-previews', headers: await auth(), payload: { content: content() } })
    expect(sample.json().warnings).toEqual(expect.arrayContaining([{ path: 'content.blocks.1', code: 'conditional_block', message: 'Blok se zobrazí jen příjemcům, kteří splní jeho podmínku.' }]))
    expect(sample.json().html).toContain('Sleva pro VIP')
    const petr = await api.inject({ method: 'POST', url: '/v1/template-previews/subscriber', headers: await auth(), payload: { content: content(), subscriber_id: ids.petr } })
    expect(petr.json().hidden_blocks).toEqual(['content.blocks.1'])
    expect(petr.json().html).not.toContain('Sleva pro VIP')
    expect(petr.json().subject).toBe('Novinky pro pane')
  })

  it('koncept: účel jen obchodní sdělení se souhlasem, existující šablona a segment, připnutá verze', async () => {
    const tracking = await create({ purpose_key: 'mereni' })
    expect(tracking.statusCode).toBe(422)
    expect(tracking.json().errors).toEqual([{ field: 'purpose_key', message: 'Kampaň potřebuje aktivní účel obchodního sdělení se základem souhlas.' }])
    expect((await create({ purpose_key: 'nabidky' })).statusCode).toBe(422)
    expect((await create({ segment_id: TENANT })).json().errors).toEqual([{ field: 'segment_id', message: 'Segment neexistuje.' }])
    expect((await create({ template_version: 9 })).json().errors).toEqual([{ field: 'template_version', message: 'Šablona nebo její verze neexistuje nebo je archivovaná.' }])
    expect((await api.inject({ method: 'POST', url: '/v1/campaigns', headers: await auth(['analyst']), payload: { name: 'X', template_id: templateId, segment_id: segmentId, purpose_key: 'newsletter' } })).statusCode).toBe(403)
    const c = await create()
    expect(c.statusCode).toBe(201)
    expect(c.json()).toMatchObject({ status: 'draft', template_version: 1, scheduled_at: null, time_zone: 'Europe/Prague', stats: { recipients: 0 } })
    ids.c1 = c.json().id
    const pins = await env.tx((tx) => tx.selectFrom('templates.version_pins').select(['version', 'kind', 'ref_id']).where('template_id', '=', templateId).execute())
    expect(pins).toContainEqual({ version: 1, kind: 'campaign', ref_id: ids.c1! })
  })

  it('plánování v pásmu tenanta: neexistující a minulý čas 422, převod na UTC, vrácení do konceptu', async () => {
    const bad = await post(`/v1/campaigns/${ids.c1!}/schedule`, { send_at_local: '2027-02-30T10:00' }, 1)
    expect(bad.statusCode).toBe(422)
    expect(bad.json().errors[0]).toEqual({ field: 'send_at_local', message: 'Zadejte platné datum a čas.' })
    expect((await post(`/v1/campaigns/${ids.c1!}/schedule`, { send_at_local: '2020-01-01T10:00' }, 1)).statusCode).toBe(422)
    expect((await post(`/v1/campaigns/${ids.c1!}/schedule`, { send_at_local: '2027-01-15T09:00' }, 1, ['analyst'])).statusCode).toBe(403)
    const ok = await post(`/v1/campaigns/${ids.c1!}/schedule`, { send_at_local: '2027-01-15T09:00' }, 1)
    expect(ok.statusCode).toBe(200)
    expect(ok.json()).toMatchObject({ status: 'scheduled', scheduled_at: '2027-01-15T08:00:00.000Z', scheduled_local: '2027-01-15T09:00', time_zone: 'Europe/Prague', version: 2 })
    expect((await api.inject({ method: 'PATCH', url: `/v1/campaigns/${ids.c1!}`, headers: { ...(await auth()), 'if-match': '"2"' }, payload: { name: 'Jiný' } })).statusCode).toBe(409)
    // Snímek ještě nevznikl, čas odeslání nenastal.
    await dispatch()
    expect((await get(ids.c1!)).status).toBe('scheduled')
    const back = await post(`/v1/campaigns/${ids.c1!}/unschedule`, undefined, 2)
    expect(back.json()).toMatchObject({ status: 'draft', scheduled_at: null })
    // Přechod na letní čas: neexistující 02:30 se posune na 03:30 a dvojznačný čas při návratu je první výskyt (ADR-180).
    const spring = await post(`/v1/campaigns/${ids.c1!}/schedule`, { send_at_local: '2027-03-28T02:30' }, 3)
    expect(spring.json()).toMatchObject({ scheduled_at: '2027-03-28T01:30:00.000Z', scheduled_local: '2027-03-28T02:30' })
    await post(`/v1/campaigns/${ids.c1!}/unschedule`, undefined, 4)
    const autumn = await post(`/v1/campaigns/${ids.c1!}/schedule`, { send_at_local: '2027-10-31T02:30' }, 5)
    expect(autumn.json().scheduled_at).toBe('2027-10-31T00:30:00.000Z')
    await post(`/v1/campaigns/${ids.c1!}/unschedule`, undefined, 6)
  })

  it('naplánování bez identifikace odesílatele nebo s neplatným segmentem vrátí 409', async () => {
    await env.tx((tx) => tx.deleteFrom('settings.sender_identity').execute())
    const r = await post(`/v1/campaigns/${ids.c1!}/schedule`, {}, 7)
    expect(r.statusCode).toBe(409)
    expect(r.json().detail).toBe('Správce ještě nevyplnil identifikaci odesílatele pro patičku.')
    const i = await api.inject({ method: 'PUT', url: '/v1/settings/sender-identity', headers: { ...(await auth(['admin'])), 'if-match': '"0"' }, payload: { legal_name: 'Example s.r.o.', address: 'Ukázková 1, Praha', registration: null } })
    expect(i.statusCode, i.body).toBe(200)
  })

  it('odeslání: snímek jen se souhlasem bez potlačení a zámku, kontrola znovu při zařazení, personalizace a odhlášení jedním kliknutím', async () => {
    const s = await post(`/v1/campaigns/${ids.c1!}/schedule`, {}, 7)
    expect(s.statusCode, s.body).toBe(200)
    // Úprava šablony po naplánování kampaň nezmění, vykreslí se připnutá verze.
    const tpl = await api.inject({ method: 'GET', url: `/v1/templates/${templateId}`, headers: await auth() })
    const changed = content()
    ;(changed.blocks[0] as { text: Record<string, unknown[]> }).text['cs-CZ'] = [{ type: 'text', text: 'ZMĚNĚNO' }]
    expect((await api.inject({ method: 'PATCH', url: `/v1/templates/${templateId}`, headers: { ...(await auth()), 'if-match': `"${tpl.json().version}"` }, payload: { content: changed } })).statusCode).toBe(200)
    await dispatch()
    const snap = await get(ids.c1!)
    expect(snap.status).toBe('sending')
    expect(snap.stats).toMatchObject({ recipients: 3, queued: 3, excluded_at_snapshot: { no_consent: 1, suppressed: 1, locked: 1 } })
    // Mezi snímkem a odesláním: Petr odvolá souhlas, Ivo bude potlačen.
    await env.tx(async (tx) => {
      await tx.updateTable('consent.states').set({ state: 'withdrawn' }).where('subscriber_id', '=', ids.petr!).execute()
      const ivo = await tx.selectFrom('audience.subscribers').select('email_hash').where('id', '=', ids.ivo!).executeTakeFirstOrThrow()
      await tx.insertInto('delivery.suppressions').values({ tenant_id: TENANT, email_hash: ivo.email_hash!, reason: 'hard_bounce', created_by: null, removed_at: null, removed_by: null }).execute()
    })
    await env.drain()
    const done = await get(ids.c1!)
    expect(done.status).toBe('sent')
    expect(done.stats).toEqual({ recipients: 3, queued: 0, sent: 1, failed: 0, cancelled: 0, skipped: { no_consent: 1, suppressed: 1, locked: 0, erased: 0 }, excluded_at_snapshot: { no_consent: 1, suppressed: 1, locked: 1 }, outcomes: { delivered: 0, bounced: 0, complained: 0, rejected: 0 }, engagement: { measured: 0, opens: { unique: 0, total: 0, machine: 0 }, clicks: { unique: 0, total: 0, suspected_bot: 0 } } })
    const sent = env.transport.sent.filter((m) => m.stream === 'bulk')
    expect(sent.map((m) => m.to)).toEqual(['jana@example.com'])
    const m = sent[0]!
    expect(m.from).toBe('Novinky <novinky@news.example.cz>')
    expect(m.subject).toBe('Novinky pro paní Jano')
    expect(m.html).toContain('Sleva pro VIP')
    expect(m.html).not.toContain('ZMĚNĚNO')
    expect(m.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click')
    expect(m.headers['List-Unsubscribe']).toMatch(new RegExp(`^<${PUBLIC_BASE}/v1/public/unsubscribe\\?token=v1\\.`))
    expect(m.html).toContain(`${PUBLIC_BASE}/v1/public/preferences?token=v1.`)
    // Token odhlášení jedním kliknutím odhlásí odběratele z účelu kampaně.
    const pub = await env.app('public')
    const token = decodeURIComponent(m.headers['List-Unsubscribe']!.slice(1, -1).split('token=')[1]!)
    const unsub = await pub.inject({ method: 'POST', url: `/v1/public/unsubscribe?token=${encodeURIComponent(token)}`, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'List-Unsubscribe=One-Click' })
    expect(unsub.statusCode).toBe(200)
    const state = await env.tx((tx) => tx.selectFrom('consent.states').select('state').where('subscriber_id', '=', ids.jana!).where('purpose_id', '=', ids['purpose:newsletter']!).executeTakeFirstOrThrow())
    expect(state.state).toBe('withdrawn')
    // Každý příjemce snímku je jedna zpráva brány odesílání s id příjemce, fronta nenese adresu ani obsah.
    const queue = await env.tx((tx) => tx.selectFrom('delivery.outgoing').selectAll().where('kind', '=', 'campaigns.message').where('ref_id', '=', ids.c1!).execute())
    const recipients = await env.tx((tx) => tx.selectFrom('campaigns.recipients').select('id').where('campaign_id', '=', ids.c1!).execute())
    expect(queue.map((q) => q.id).sort()).toEqual(recipients.map((r) => r.id).sort())
    expect(queue.every((q) => q.stream === 'bulk' && q.dedupe_key === `campaigns.message:${q.id}`)).toBe(true)
    expect(JSON.stringify(queue)).not.toMatch(/@example\.com|Sleva/)
    const audit = await env.tx((tx) => tx.selectFrom('audit.log').select(['action', 'changed_fields']).where('entity_id', '=', ids.c1!).orderBy('created_at').execute())
    expect(audit.map((a) => a.action)).toEqual(['campaigns.created', 'campaigns.scheduled', 'campaigns.unscheduled', 'campaigns.scheduled', 'campaigns.unscheduled', 'campaigns.scheduled', 'campaigns.unscheduled', 'campaigns.scheduled', 'campaigns.snapshot_taken'])
    expect(JSON.stringify(audit)).not.toMatch(/@example\.com/)
    expect(await env.metrics.render()).toMatch(/marketing_messages_total\{kind="campaigns.message",outcome="sent",stream="bulk"\} 1/)
  })

  it('počítané pole zapojení v segmentu vychází z odeslaných kampaní', async () => {
    const r = await api.inject({ method: 'POST', url: '/v1/segment-previews', headers: await auth(['analyst']), payload: { condition: { field: 'campaigns_received_30d', op: 'gte', value: '1' } } })
    expect(r.json().matching).toBe(1)
  })

  it('zrušení odesílané kampaně: neodeslaní příjemci cancelled, brána jim nic neodešle, odeslanou zrušit nejde', async () => {
    await env.tx((tx) => tx.updateTable('consent.states').set({ state: 'granted' }).where('purpose_id', '=', ids['purpose:newsletter']!).where('subscriber_id', 'in', [ids.jana!, ids.petr!]).execute())
    expect((await post(`/v1/campaigns/${ids.c1!}/cancel`, undefined, (await get(ids.c1!)).version)).statusCode).toBe(409)
    const c = await create({ name: 'Druhá' })
    const id = c.json().id
    await post(`/v1/campaigns/${id}/schedule`, {}, 1)
    await dispatch()
    expect((await get(id)).stats.queued).toBe(2)
    const before = env.transport.sent.length
    const x = await post(`/v1/campaigns/${id}/cancel`, undefined, (await get(id)).version)
    expect(x.json()).toMatchObject({ status: 'cancelled', stats: { queued: 0, cancelled: 2 } })
    await env.drain()
    expect(env.transport.sent.length).toBe(before)
    // Zrušený koncept odepne verzi šablony, uchování ji pak smí smazat.
    const draft = (await create({ name: 'Koncept' })).json()
    await post(`/v1/campaigns/${draft.id}/cancel`, undefined, 1)
    const pins = await env.tx((tx) => tx.selectFrom('templates.version_pins').select('ref_id').where('ref_id', '=', draft.id).execute())
    expect(pins).toEqual([])
  })

  it('výpadek poskytovatele a blokace odesílání: brána zprávy zopakuje a nikomu nepošle zprávu dvakrát', async () => {
    const past = () => env.tx((tx) => tx.updateTable('delivery.outgoing').set({ available_at: new Date(Date.now() - 1000) }).where('status', '=', 'queued').execute())
    const c = (await create({ name: 'Třetí' })).json()
    await post(`/v1/campaigns/${c.id}/schedule`, {}, 1)
    await dispatch()
    await env.tx((tx) => env.registry.ports.delivery.blockSending(tx, new Date()))
    await env.drain()
    expect((await get(c.id)).stats.queued).toBe(2)
    await env.tx((tx) => env.registry.ports.delivery.openSending(tx))
    env.transport.failNext = new TransportUnavailable('provider_down')
    const before = env.transport.sent.length
    await env.drain()
    expect((await get(c.id)).stats).toMatchObject({ sent: 1, queued: 1 })
    await past()
    await env.drain()
    const after = await get(c.id)
    expect(after).toMatchObject({ status: 'sent', stats: { sent: 2, queued: 0 } })
    expect(env.transport.sent.length - before).toBe(2)
    // Opakované zařazení téhož příjemce brána odmítne klíčem deduplikace.
    const r = await env.tx((tx) => tx.selectFrom('campaigns.recipients').select(['id', 'subscriber_id']).where('campaign_id', '=', c.id).executeTakeFirstOrThrow())
    await env.tx((tx) => env.registry.ports.delivery.submit(tx, { dedupeKey: `campaigns.message:${r.id}`, stream: 'bulk', kind: 'campaigns.message', subscriberId: r.subscriber_id, purposeKey: 'newsletter', refId: c.id, params: { recipient_id: r.id } }))
    await env.drain()
    expect(env.transport.sent.length - before).toBe(2)
  })

  it('přehled kampaně počítá doručení, odrazy a stížnosti z událostí poskytovatele', async () => {
    const c = (await env.tx((tx) => tx.selectFrom('campaigns.campaigns').select('id').where('name', '=', 'Třetí').executeTakeFirstOrThrow()))
    const rows = await env.tx((tx) => tx.selectFrom('delivery.outgoing').select('id').where('kind', '=', 'campaigns.message').where('ref_id', '=', c.id).orderBy('id').execute())
    await env.tx((tx) => tx.updateTable('delivery.outgoing').set({ outcome: 'delivered' }).where('id', '=', rows[0]!.id).execute())
    await env.tx((tx) => tx.updateTable('delivery.outgoing').set({ outcome: 'bounced' }).where('id', '=', rows[1]!.id).execute())
    expect((await get(c.id)).stats.outcomes).toEqual({ delivered: 1, bounced: 1, complained: 0, rejected: 0 })
    // Po lhůtě delivery_retention_days úklid zprávy smaže a výsledky převede do souhrnu, přehled se nezmění (ADR-328).
    const before = (await get(c.id)).stats
    await env.tx((tx) => tx.updateTable('delivery.outgoing').set({ available_at: new Date(Date.now() - 91 * 86_400_000), sending_at: null, sent_at: new Date(Date.now() - 91 * 86_400_000) }).where('id', '=', rows[0]!.id).execute())
    await runRetention({ db: env.db, targets: env.registry.retention, metrics: env.metrics }, TENANT)
    expect(await env.tx((tx) => tx.selectFrom('delivery.outgoing').select('id').where('id', '=', rows[0]!.id).execute())).toEqual([])
    expect((await get(c.id)).stats).toEqual(before)
  })

  it('snímek ověří segment, účel a strop příjemců a kampaň skončí stavem failed s kódem', async () => {
    const c = (await create({ name: 'Čtvrtá' })).json()
    await post(`/v1/campaigns/${c.id}/schedule`, {}, 1)
    // Atribut v podmínce segmentu ztratil účel segmentace: segment by se vyhodnotil jinak, než jak byl uložen.
    await env.tx((tx) => tx.updateTable('crm_connector.field_mappings').set({ purposes: ['personalization'] }).where('attribute_key', '=', 'mesto').execute())
    await dispatch()
    expect(await get(c.id)).toMatchObject({ status: 'failed', failure_code: 'segment_invalid' })
    await env.tx((tx) => tx.updateTable('crm_connector.field_mappings').set({ purposes: ['segmentation'] }).where('attribute_key', '=', 'mesto').execute())
    const d = (await create({ name: 'Pátá' })).json()
    await post(`/v1/campaigns/${d.id}/schedule`, {}, 1)
    await policy('campaign_max_recipients', 1)
    await dispatch()
    expect(await get(d.id)).toMatchObject({ status: 'failed', failure_code: 'too_many_recipients', stats: { recipients: 0 } })
    await env.tx((tx) => tx.deleteFrom('settings.policies').where('key', '=', 'campaign_max_recipients').execute())
  })

  it('izolace tenantů: druhý tenant kampaně ani příjemce nevidí', async () => {
    expect((await env.tx((tx) => tx.selectFrom('campaigns.campaigns').select('id').execute())).length).toBeGreaterThan(0)
    expect(await env.tx((tx) => tx.selectFrom('campaigns.campaigns').select('id').execute(), OTHER_TENANT)).toEqual([])
    expect(await env.tx((tx) => tx.selectFrom('campaigns.recipients').select('id').execute(), OTHER_TENANT)).toEqual([])
    const list = await api.inject({ method: 'GET', url: '/v1/campaigns?status=sent', headers: await auth(['analyst']) })
    expect(list.json().items.every((c: { status: string }) => c.status === 'sent')).toBe(true)
  })
})
