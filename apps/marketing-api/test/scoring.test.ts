import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { DEFAULT_THEME, type TemplateContent } from '@crm/email-templates'
import type { RuleDefinition } from '@crm/scoring'
import type { Definition, Step } from '@crm/sequences'
import { hostMatches, valueFromHistory } from '../src/modules/scoring/index.js'
import { createTestEnv, OTHER_TENANT, TENANT, type TestEnv } from './helpers.js'

// Skórování a předání do CRM (ADR-310 až ADR-315): pravidla bodů jako data s kontrolou se stejnými cestami chyb jako
// web, body z lidských kliků po ustálení rozpoznání skenerů a za cílové stránky, signály z CRM, krok řady zápisu skóre,
// rozpad, předání novým leadem se zdrojem marketing i zápisem polí spravovaných integrací, zpětná vazba z CRM,
// pole segmentů, odebrání bodů z měření po odvolání souhlasu, výmaz, přehled jen s počty, detail s auditem a přepočet.

const BROWSER = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36'
const CONTACT = 'c1000000-0000-4000-8000-000000000001'
const LEAD = 'c2000000-0000-4000-8000-000000000001'
const DEAL = 'c3000000-0000-4000-8000-000000000001'
const OWNER = 'c4000000-0000-4000-8000-000000000001'
const CLIENT = 'c5000000-0000-4000-8000-000000000001'

const content = (): TemplateContent => ({
  locales: ['cs-CZ'],
  default_locale: 'cs-CZ',
  subject: { 'cs-CZ': [{ type: 'text', text: 'Skóre' }] },
  preheader: { 'cs-CZ': 'Skóre' },
  theme: { ...DEFAULT_THEME },
  blocks: [
    { id: 'h1', type: 'heading', level: 1, align: 'left', text: { 'cs-CZ': [{ type: 'text', text: 'Skóre' }] } },
    { id: 'f1', type: 'footer' },
  ],
})

describe('skórování a předání do CRM', () => {
  let env: TestEnv
  let api: FastifyInstance
  let inbound: FastifyInstance
  let pub: FastifyInstance
  const purposes: Record<string, string> = {}
  let n = 0
  const auth = async (roles = ['marketer']) => ({ authorization: `Bearer ${await env.token({ roles })}` })
  const policy = (key: string, value: unknown) =>
    env.tx((tx) => tx.insertInto('settings.policies').values({ tenant_id: TENANT, key, value: JSON.stringify(value), changed_by: null, changed_at: new Date() }).onConflict((oc) => oc.columns(['tenant_id', 'key']).doUpdateSet({ value: JSON.stringify(value) })).execute())
  const rule = (over: Partial<RuleDefinition> = {}): RuleDefinition => ({ event: 'email_click', filter: {}, condition: null, points: 5, cap: null, ...over })
  const createRule = async (definition: RuleDefinition, roles = ['marketer']) => api.inject({ method: 'POST', url: '/v1/scoring/rules', headers: await auth(roles), payload: { name: `Pravidlo ${++n}`, definition } })
  const okRule = async (definition: RuleDefinition) => {
    const r = await createRule(definition)
    expect(r.statusCode, r.body).toBe(201)
    return r.json() as { id: string; version: number }
  }
  const archive = async (r: { id: string; version: number }) => {
    const res = await api.inject({ method: 'PATCH', url: `/v1/scoring/rules/${r.id}`, headers: { ...(await auth()), 'if-match': `"${r.version}"` }, payload: { status: 'archived' } })
    expect(res.statusCode, res.body).toBe(200)
  }
  const subscriber = async (name: string, opts: { lastName?: string | null; tracking?: boolean; lead?: string; contact?: string } = {}) =>
    env.tx(async (tx) => {
      const email = `${name}@example.com`
      const s = await tx
        .insertInto('audience.subscribers')
        .values({ tenant_id: TENANT, email, email_hash: env.keys.emailHash(TENANT, email), first_name: 'Eva', last_name: opts.lastName === undefined ? 'Nová' : opts.lastName, locale: 'cs-CZ', source: 'form', crm_contact_id: opts.contact ?? null, crm_lead_id: opts.lead ?? null, confirmed_at: new Date(), erased_at: null })
        .returning('id')
        .executeTakeFirstOrThrow()
      await tx.insertInto('consent.states').values({ tenant_id: TENANT, subscriber_id: s.id, purpose_id: purposes.newsletter!, state: 'granted', purpose_version: 1, changed_at: new Date() }).execute()
      if (opts.tracking !== false) await tx.insertInto('consent.states').values({ tenant_id: TENANT, subscriber_id: s.id, purpose_id: purposes.mereni!, state: 'granted', purpose_version: 1, changed_at: new Date() }).execute()
      return s.id
    })
  const scoreOf = (id: string) => env.tx(async (tx) => (await tx.selectFrom('scoring.scores').selectAll().where('subscriber_id', '=', id).executeTakeFirst()) ?? null)
  const history = (id: string) => env.tx(async (tx) => (await tx.selectFrom('scoring.history').select(['source', 'points', 'capped']).where('subscriber_id', '=', id).orderBy('occurred_at').execute()).map((h) => `${h.source}:${h.points}${h.capped ? ':capped' : ''}`))
  // Zpráva outboxu lidské události čeká na ustálení rozpoznání, v testu se uvolní hned.
  const drainNow = async () => {
    await env.admin.query(`UPDATE platform.outbox SET available_at = now() WHERE status = 'pending'`)
    return env.drain()
  }
  // Měřená zpráva s odkazem a klik z prohlížeče přes veřejný host jako v M9.
  const measured = async (subscriberId: string, url: string) => {
    const messageId = randomUUID()
    await env.tx(async (tx) => {
      await tx.insertInto('tracking.messages').values({ tenant_id: TENANT, message_id: messageId, subscriber_id: subscriberId, kind: 'campaigns.message', ref_id: randomUUID(), composed_at: new Date(Date.now() - 3_600_000), summarized_at: null }).execute()
      await tx.insertInto('tracking.links').values({ tenant_id: TENANT, message_id: messageId, idx: 1, link_id: 'l1', url }).execute()
    })
    return messageId
  }
  const click = (messageId: string, ip = '198.51.100.7') => pub.inject({ method: 'GET', url: `/v1/public/t/c/${env.keys.trackingToken(TENANT, 'click', messageId, 1)}`, remoteAddress: ip, headers: { 'user-agent': BROWSER } })
  const deliver = (type: string, data: Record<string, unknown>) => {
    const w = env.crmWebhook({ id: `d_${Math.random()}`, type, version: 1, timestamp: new Date().toISOString(), data: { event_id: 'x', ...data } })
    return inbound.inject({ method: 'POST', url: `/v1/inbound/crm/${TENANT}/webhooks`, headers: w.headers, payload: w.payload })
  }
  const linked = async (type: 'contact' | 'lead', id: string, emailName: string, extra: Record<string, unknown> = {}) => {
    env.crm.put({ type, id, version: 1, email: `${emailName}@example.com`, ownerId: OWNER, ...(type === 'lead' ? { status: 'new' } : {}), ...extra })
    expect((await deliver(`${type}.created`, { record_type: type, record_id: id })).statusCode).toBe(202)
    await env.drain()
    return env.tx(async (tx) => (await tx.selectFrom('audience.subscribers').select('id').where(type === 'contact' ? 'crm_contact_id' : 'crm_lead_id', '=', id).executeTakeFirstOrThrow()).id)
  }
  const segmentCount = async (condition: unknown) => {
    const r = await api.inject({ method: 'POST', url: '/v1/segment-previews', headers: await auth(), payload: { condition } })
    expect(r.statusCode, r.body).toBe(200)
    return r.json().matching as number
  }
  const publishWait = async () => {
    const draft: Definition = { purpose_key: 'newsletter', trigger: { type: 'manual' }, goal: null, exit: { on_reply: false, on_lead_statuses: [] }, reentry: 'after_exit', steps: [{ id: 'pauza', kind: 'wait', duration: { days: 5, hours: 0, minutes: 0 } }] }
    const c = await api.inject({ method: 'POST', url: '/v1/sequences', headers: await auth(), payload: { name: `Čekání ${++n}`, draft } })
    expect(c.statusCode, c.body).toBe(201)
    const p = await api.inject({ method: 'POST', url: `/v1/sequences/${c.json().id}/publish`, headers: { ...(await auth()), 'if-match': `"${c.json().version}"` } })
    expect(p.statusCode, p.body).toBe(200)
    return c.json().id as string
  }
  const job = (name: string) => env.registry.modules.find((m) => m.id === 'scoring')!.jobs!.find((j) => j.name === name)!.run(TENANT)

  beforeAll(async () => {
    env = await createTestEnv()
    api = await env.app('api')
    inbound = await env.app('inbound')
    pub = await env.app('public')
    await env.tx(async (tx) => {
      for (const [key, type] of [['newsletter', 'marketing'], ['mereni', 'tracking']] as const) {
        const p = await tx.insertInto('consent.purposes').values({ tenant_id: TENANT, key, type, legal_basis: 'consent' }).returning('id').executeTakeFirstOrThrow()
        await tx.insertInto('consent.purpose_versions').values({ tenant_id: TENANT, purpose_id: p.id, version: 1, texts: JSON.stringify({ 'cs-CZ': { label: key, description: key } }), created_by: null }).execute()
        purposes[key] = p.id
      }
    })
    const r = await api.inject({ method: 'PUT', url: '/v1/settings/sender-identity', headers: { ...(await auth(['admin'])), 'if-match': '"0"' }, payload: { legal_name: 'Example s.r.o.', address: 'Ukázková 1, Praha', registration: null } })
    expect(r.statusCode).toBe(200)
    await policy('sequence_send_window', { weekdays: [1, 2, 3, 4, 5, 6, 7], start: '00:00', end: '24:00' })
    await policy('mql_threshold', 20)
    await policy('scoring_landing_domains', ['example.com'])
    // Pole skóre a stavu předání v CRM spravuje klient Marketingu (ADR-235), katalog je načte.
    for (const entity of ['contact', 'lead'] as const) {
      env.crm.recordFields[entity] = [
        { key: 'custom.marketing_score', source: 'custom', type: 'number', archived: false, personal: false },
        { key: 'custom.marketing_status', source: 'custom', type: 'enum', archived: false, personal: false },
      ]
      env.crm.customFields[entity] = [
        { key: 'marketing_score', type: 'number', label: 'Skóre', labelTranslations: {}, personal: false, archived: false, ownerClientId: CLIENT, writable: true },
        { key: 'marketing_status', type: 'picklist', label: 'Stav předání', labelTranslations: {}, personal: false, archived: false, ownerClientId: CLIENT, writable: true },
      ]
      expect((await api.inject({ method: 'POST', url: `/v1/crm-fields/${entity}/refresh`, headers: await auth(['admin']) })).statusCode).toBe(202)
    }
    await env.drain()
  })
  afterAll(() => env.dispose())

  describe('pravidla bodů', () => {
    it('kontrola má stejné cesty chyb jako web, otevření omezuje politika a archivace nepůsobí zpětně', async () => {
      const bad = await createRule(rule({ event: 'email_open', points: 3, cap: { points: 1, days: 7 } }))
      expect(bad.statusCode).toBe(422)
      expect(bad.json().errors.map((e: { field: string }) => e.field)).toEqual(['definition.points', 'definition.cap.points'])
      expect(bad.json().errors[0].message).toBe('Otevření je jen orientační signál. Za otevření jde dát nejvýš 0 bodů podle nastavení.')
      const filter = await createRule(rule({ event: 'crm_lead_status', filter: { lead_statuses: [] } }))
      expect(filter.json().errors[0]).toMatchObject({ field: 'definition.filter.lead_statuses' })
      const personal = await createRule(rule({ condition: { field: 'score', op: 'gte', value: 10 } }))
      expect(personal.statusCode, personal.body).toBe(201)
      expect((await createRule(rule(), ['analyst'])).statusCode).toBe(403)
      const list = await api.inject({ method: 'GET', url: '/v1/scoring/rules?status=active', headers: await auth(['analyst']) })
      expect(list.json().items.map((x: { id: string }) => x.id)).toContain(personal.json().id)
      await archive(personal.json())
      const audit = await env.tx((tx) => tx.selectFrom('audit.log').select('action').where('entity_id', '=', personal.json().id).orderBy('created_at').execute())
      expect(audit.map((a) => a.action)).toEqual(['scoring.rule_created', 'scoring.rule_archived'])
    })

    it('strop aktivních pravidel je politika', async () => {
      await policy('scoring_rules_max_active', 1)
      const first = await okRule(rule({ event: 'crm_deal_created', points: 1 }))
      const second = await createRule(rule({ event: 'crm_deal_created', points: 2 }))
      expect(second.statusCode).toBe(409)
      await archive(first)
      await policy('scoring_rules_max_active', 50)
    })
  })

  describe('body z měření', () => {
    it('lidský klik dá body po ustálení a cílová stránka i landing_visit, strop pravidla body omezí', async () => {
      const clickRule = await okRule(rule({ points: 6, cap: { points: 10, days: 30 } }))
      const landing = await okRule(rule({ event: 'landing_visit', points: 3 }))
      const sub = await subscriber('klik')
      const m1 = await measured(sub, 'https://www.example.com/nabidka')
      expect((await click(m1)).statusCode).toBe(302)
      // Před ustálením se body nepřidělí, zpráva outboxu čeká.
      await env.drain()
      expect(await history(sub)).toEqual([])
      await drainNow()
      expect(await history(sub)).toEqual(['email_click:6', 'landing_visit:3'])
      const m2 = await measured(sub, 'https://jinde.cz/clanek')
      await click(m2)
      await drainNow()
      expect(await history(sub)).toEqual(['email_click:6', 'landing_visit:3', 'email_click:4:capped'])
      expect((await scoreOf(sub))!.score).toBe(13)
      // Opakované zpracování téže události body nepřičte znovu.
      const event = await env.tx((tx) => tx.selectFrom('tracking.events').select('id').where('message_id', '=', m2).executeTakeFirstOrThrow())
      await env.tx((tx) => tx.insertInto('platform.outbox').values({ tenant_id: TENANT, type: 'scoring.engagement', payload: JSON.stringify({ event_id: event.id, subscriber_id: sub }), available_at: new Date(), correlation_id: null, last_error_code: null, lease_until: null, done_at: null }).execute())
      await drainNow()
      expect((await scoreOf(sub))!.score).toBe(13)
      await archive(clickRule)
      await archive(landing)
    })

    it('klik označený jako skener body nedostane', async () => {
      const r = await okRule(rule({ points: 5 }))
      const sub = await subscriber('skener')
      const m = await measured(sub, 'https://www.example.com/a')
      await click(m)
      await env.tx((tx) => tx.updateTable('tracking.events').set({ classification: 'suspected_bot' }).where('message_id', '=', m).execute())
      await drainNow()
      expect(await history(sub)).toEqual([])
      await archive(r)
    })

    it('odvolání souhlasu s měřením odebere body z měření a skóre spočítá z ostatních', async () => {
      const r = await okRule(rule({ points: 8 }))
      const sub = await subscriber('odvolani')
      await click(await measured(sub, 'https://www.example.com/a'))
      await drainNow()
      await env.tx((tx) => tx.insertInto('scoring.history').values({ tenant_id: TENANT, subscriber_id: sub, source: 'crm_deal_created', rule_id: null, sequence_id: null, points: 4, source_ref: null, occurred_at: new Date() }).execute())
      expect((await scoreOf(sub))!.score).toBe(8)
      const res = await api.inject({ method: 'POST', url: `/v1/subscribers/${sub}/consents/mereni/withdraw`, headers: await auth(), payload: { reason: 'Žádost po telefonu' } })
      expect(res.statusCode, res.body).toBe(200)
      expect(await history(sub)).toEqual(['crm_deal_created:4'])
      expect((await scoreOf(sub))!.score).toBe(4)
      await archive(r)
    })
  })

  describe('předání do CRM', () => {
    it('krok řady zápisu skóre dosáhne prahu, odběratel bez vazby dostane nový lead se zdrojem marketing a běhy se zastaví', async () => {
      const t = await api.inject({ method: 'POST', url: '/v1/templates', headers: await auth(), payload: { name: 'Skóre', content: content() } })
      expect(t.statusCode, t.body).toBe(201)
      const steps: Step[] = [
        { id: 'body', kind: 'score', points: 25 },
        { id: 'pauza', kind: 'wait', duration: { days: 1, hours: 0, minutes: 0 } },
      ]
      const draft: Definition = { purpose_key: 'newsletter', trigger: { type: 'manual' }, goal: null, exit: { on_reply: true, on_lead_statuses: [] }, reentry: 'never', steps }
      const c = await api.inject({ method: 'POST', url: '/v1/sequences', headers: await auth(), payload: { name: 'Body', draft } })
      expect(c.statusCode, c.body).toBe(201)
      const p = await api.inject({ method: 'POST', url: `/v1/sequences/${c.json().id}/publish`, headers: { ...(await auth()), 'if-match': `"${c.json().version}"` } })
      expect(p.statusCode, p.body).toBe(200)
      const sub = await subscriber('predani')
      const e = await api.inject({ method: 'POST', url: `/v1/sequences/${c.json().id}/enrollments`, headers: await auth(), payload: { subscriber_id: sub } })
      expect(e.statusCode, e.body).toBe(201)
      const tick = () => env.registry.modules.find((m) => m.id === 'sequences')!.workers![0]!.runOnce()
      for (let i = 0; i < 5; i++) await tick()
      expect(await history(sub)).toEqual(['sequence_step:25'])
      expect((await scoreOf(sub))!.handover_state).toBe('pending')
      await env.drain()
      const lead = [...env.crm.createdLeads.entries()].find(([key]) => key === `marketing-handover-${sub}-1`)
      expect(lead?.[1].input).toEqual({ firstName: 'Eva', lastName: 'Nová', email: 'predani@example.com', locale: 'cs-CZ', custom: { marketing_score: '25', marketing_status: 'mql' } })
      const s = await scoreOf(sub)
      expect(s).toMatchObject({ handover_state: 'done', crm_type: 'lead', crm_id: lead![1].id, crm_synced_score: 25 })
      expect((await env.tx((tx) => tx.selectFrom('audience.subscribers').select('crm_lead_id').where('id', '=', sub).executeTakeFirstOrThrow())).crm_lead_id).toBe(lead![1].id)
      const run = await env.tx((tx) => tx.selectFrom('sequences.runs').select(['status', 'exit_reason']).where('subscriber_id', '=', sub).executeTakeFirstOrThrow())
      expect(run).toEqual({ status: 'stopped', exit_reason: 'handed_over' })
      expect(await segmentCount({ all: [{ field: 'score', op: 'gte', value: 25 }, { field: 'score_handover', op: 'eq', value: 'done' }] })).toBe(1)
    })

    it('bez příjmení se předání zablokuje a úloha ho zkusí znovu po doplnění', async () => {
      const r = await okRule(rule({ event: 'landing_visit', points: 30 }))
      const sub = await subscriber('bezjmena', { lastName: null })
      await click(await measured(sub, 'https://example.com/'))
      await drainNow()
      expect(await scoreOf(sub)).toMatchObject({ handover_state: 'blocked', handover_code: 'name_missing' })
      await env.tx((tx) => tx.updateTable('audience.subscribers').set({ last_name: 'Doplněná' }).where('id', '=', sub).execute())
      await env.admin.query(`UPDATE scoring.scores SET blocked_at = now() - interval '2 days' WHERE subscriber_id = $1`, [sub])
      await job('scoring.handover_retry')
      await env.drain()
      expect(await scoreOf(sub)).toMatchObject({ handover_state: 'done', crm_type: 'lead' })
      await archive(r)
    })

    it('propojený kontakt dostane skóre a stav mql do polí spravovaných integrací a další zápis po min_delta', async () => {
      const r = await okRule(rule({ event: 'crm_activity', filter: { direction: 'inbound' }, points: 30 }))
      const sub = await linked('contact', CONTACT, 'kontakt')
      const activity = (id: string) => {
        env.crm.activities.set(id, { id, contactId: CONTACT, leadId: null, direction: 'inbound' })
        return deliver('activity.created', { record_type: 'activity', record_id: id })
      }
      const a1 = randomUUID()
      await activity(a1)
      await env.drain()
      expect(await scoreOf(sub)).toMatchObject({ score: 30, handover_state: 'done', crm_type: 'contact', crm_id: CONTACT })
      expect(env.crm.customWrites.filter((w) => w.id === CONTACT)).toEqual([{ type: 'contact', id: CONTACT, custom: { marketing_score: '30', marketing_status: 'mql' } }])
      // Stejná aktivita podruhé body nepřidá (idempotence podle id aktivity).
      await activity(a1)
      await env.drain()
      expect((await scoreOf(sub))!.score).toBe(30)
      await activity(randomUUID())
      await env.drain()
      expect(env.crm.customWrites.filter((w) => w.id === CONTACT).at(-1)).toEqual({ type: 'contact', id: CONTACT, custom: { marketing_score: '60', marketing_status: 'mql' } })
      await archive(r)
    })

    it('diskvalifikace leadu vynuluje skóre, zastaví řady a zapíše nulu do CRM', async () => {
      const r = await okRule(rule({ event: 'crm_lead_status', filter: { lead_statuses: ['qualified'] }, points: 40 }))
      const sub = await linked('lead', LEAD, 'lead')
      env.crm.put({ type: 'lead', id: LEAD, version: 2, email: 'lead@example.com', ownerId: OWNER, status: 'qualified' })
      await deliver('lead.status_changed', { record_type: 'lead', record_id: LEAD })
      await env.drain()
      expect(await scoreOf(sub)).toMatchObject({ score: 40, handover_state: 'done', crm_type: 'lead' })
      // Běh řady, která stav leadu sama neukončuje. Zastaví ho vynulování skóre (ADR-314).
      await env.tx((tx) => tx.insertInto('consent.states').values({ tenant_id: TENANT, subscriber_id: sub, purpose_id: purposes.newsletter!, state: 'granted', purpose_version: 1, changed_at: new Date() }).execute())
      const seqId = await publishWait()
      const e = await api.inject({ method: 'POST', url: `/v1/sequences/${seqId}/enrollments`, headers: await auth(), payload: { subscriber_id: sub } })
      expect(e.statusCode, e.body).toBe(201)
      env.crm.put({ type: 'lead', id: LEAD, version: 3, email: 'lead@example.com', ownerId: OWNER, status: 'disqualified' })
      await deliver('lead.status_changed', { record_type: 'lead', record_id: LEAD })
      await env.drain()
      expect(await scoreOf(sub)).toMatchObject({ score: 0, handover_state: 'none' })
      expect(await history(sub)).toEqual(['crm_lead_status:40', 'crm_disqualified:-40'])
      expect(env.crm.customWrites.filter((w) => w.id === LEAD).at(-1)).toEqual({ type: 'lead', id: LEAD, custom: { marketing_score: '0', marketing_status: null } })
      const run = await env.tx((tx) => tx.selectFrom('sequences.runs').select(['status', 'exit_reason']).where('subscriber_id', '=', sub).executeTakeFirstOrThrow())
      expect(run).toEqual({ status: 'stopped', exit_reason: 'lead_status' })
      await archive(r)
    })

    it('výhra obchodu vyplní pole crm_won_at pro segment zákazníků a pravidlo dá body', async () => {
      const r = await okRule(rule({ event: 'crm_deal_won', points: 5 }))
      const C2 = 'c1000000-0000-4000-8000-000000000002'
      const sub = await linked('contact', C2, 'zakaznik')
      env.crm.deals.set(DEAL, { id: DEAL, version: 4, status: 'won', primaryContactId: C2 })
      await deliver('deal.stage_changed', { record_type: 'deal', record_id: DEAL })
      await env.drain()
      expect((await scoreOf(sub))!.won_at).not.toBeNull()
      expect(await history(sub)).toEqual(['crm_deal_won:5'])
      expect(await segmentCount({ field: 'crm_won_at', op: 'is_not_empty' })).toBe(1)
      await archive(r)
    })

    it('chybějící pole v CRM zablokuje předání s kódem a přehled ukáže stav polí', async () => {
      await policy('crm_score_fields', { contact: { score: 'neexistuje', status: 'marketing_status' }, lead: { score: 'neexistuje', status: 'marketing_status' } })
      const r = await okRule(rule({ event: 'landing_visit', points: 30 }))
      const sub = await subscriber('bezpoli')
      await click(await measured(sub, 'https://www.example.com/x'))
      await drainNow()
      expect(await scoreOf(sub)).toMatchObject({ handover_state: 'blocked', handover_code: 'fields_missing' })
      const o = await api.inject({ method: 'GET', url: '/v1/scoring/overview', headers: await auth(['analyst']) })
      expect(o.statusCode).toBe(200)
      expect(o.json()).toMatchObject({ crm_connected: true, crm_fields: { contact: { score: 'missing', status: 'ok' }, lead: { score: 'missing', status: 'ok' } } })
      expect(o.json().blocked_codes.fields_missing).toBeGreaterThanOrEqual(1)
      await policy('crm_score_fields', { contact: { score: 'marketing_score', status: 'marketing_status' }, lead: { score: 'marketing_score', status: 'marketing_status' } })
      await archive(r)
    })
  })

  describe('rozpad, přepočet, detail a výmaz', () => {
    it('denní úloha rozpadu sníží skóre podle poločasu', async () => {
      const sub = await subscriber('rozpad')
      await env.tx((tx) => tx.insertInto('scoring.scores').values({ tenant_id: TENANT, subscriber_id: sub, value: 40, score: 40, value_at: new Date(Date.now() - 90 * 86_400_000), won_at: null, handover_code: null, crm_type: null, crm_id: null, handover_requested_at: null, handover_completed_at: null, blocked_at: null, crm_synced_score: null, updated_at: new Date() }).execute())
      await job('scoring.decay')
      expect((await scoreOf(sub))!.score).toBe(20)
    })

    it('detail odběratele se audituje, přepočet má denní strop a běží po stránkách', async () => {
      const sub = await subscriber('detail')
      await env.tx((tx) => tx.insertInto('scoring.history').values({ tenant_id: TENANT, subscriber_id: sub, source: 'crm_deal_created', rule_id: null, sequence_id: null, points: 30, source_ref: null, occurred_at: new Date() }).execute())
      expect((await api.inject({ method: 'GET', url: `/v1/subscribers/${sub}/score`, headers: await auth(['analyst']) })).statusCode).toBe(403)
      const before = await api.inject({ method: 'GET', url: `/v1/subscribers/${sub}/score`, headers: await auth() })
      expect(before.statusCode).toBe(200)
      expect(before.json()).toMatchObject({ score: 0, mql_threshold: 20, handover: { state: 'none' }, history: [{ source: 'crm_deal_created', points: 30 }] })
      expect((await env.tx((tx) => tx.selectFrom('audit.log').select('action').where('entity_id', '=', sub).execute())).map((a) => a.action)).toContain('scoring.viewed')
      await env.tx((tx) => tx.insertInto('scoring.scores').values({ tenant_id: TENANT, subscriber_id: sub, value: 0, score: 0, value_at: new Date(), won_at: null, handover_code: null, crm_type: null, crm_id: null, handover_requested_at: null, handover_completed_at: null, blocked_at: null, crm_synced_score: null, updated_at: new Date() }).execute())
      const rc = await api.inject({ method: 'POST', url: '/v1/scoring/recalculations', headers: await auth() })
      expect(rc.statusCode, rc.body).toBe(202)
      expect((await api.inject({ method: 'POST', url: '/v1/scoring/recalculations', headers: await auth() })).statusCode).toBe(409)
      await env.drain()
      const list = (await api.inject({ method: 'GET', url: '/v1/scoring/recalculations', headers: await auth(['analyst']) })).json().items
      expect(list[0]).toMatchObject({ status: 'completed' })
      expect(list[0].counts.changed).toBeGreaterThanOrEqual(1)
      expect(await scoreOf(sub)).toMatchObject({ score: 30, handover_state: 'done' })
      // Denní strop: druhý přepočet týž den vrací 409.
      expect((await api.inject({ method: 'POST', url: '/v1/scoring/recalculations', headers: await auth() })).statusCode).toBe(409)
    })

    it('výmaz smaže skóre a historii, jiný tenant data nevidí', async () => {
      const sub = await subscriber('vymaz')
      await env.tx((tx) => tx.insertInto('scoring.history').values({ tenant_id: TENANT, subscriber_id: sub, source: 'crm_deal_created', rule_id: null, sequence_id: null, points: 3, source_ref: null, occurred_at: new Date() }).execute())
      await env.tx((tx) => tx.insertInto('scoring.scores').values({ tenant_id: TENANT, subscriber_id: sub, value: 3, score: 3, value_at: new Date(), won_at: null, handover_code: null, crm_type: null, crm_id: null, handover_requested_at: null, handover_completed_at: null, blocked_at: null, crm_synced_score: null, updated_at: new Date() }).execute())
      expect(await env.tx((tx) => tx.selectFrom('scoring.history').select('id').execute(), OTHER_TENANT)).toEqual([])
      await env.tx((tx) => env.registry.ports.privacy.erase(tx, { requestId: randomUUID(), subscriberIds: [sub], extraHashes: [], crmRecords: [], crmRecordsDeleted: 0 }))
      expect(await scoreOf(sub)).toBeNull()
      expect(await history(sub)).toEqual([])
    })
  })

  describe('výpočty', () => {
    it('skóre z historie s rozpadem a spodní mezí nula a shoda domény cílové stránky', () => {
      const t0 = new Date('2027-01-01T00:00:00Z')
      const t90 = new Date('2027-04-01T00:00:00Z')
      expect(valueFromHistory([{ points: 40, occurredAt: t0 }], t90, 90)).toBeCloseTo(20, 8)
      expect(valueFromHistory([{ points: 10, occurredAt: t0 }, { points: -30, occurredAt: t0 }, { points: 5, occurredAt: t90 }], t90, 90)).toBeCloseTo(5, 8)
      expect(valueFromHistory([], t90, 90)).toBe(0)
      expect(hostMatches('www.example.com', ['example.com'])).toBe(true)
      expect(hostMatches('example.com.evil.cz', ['example.com'])).toBe(false)
      expect(hostMatches(null, ['example.com'])).toBe(false)
    })
  })
})
