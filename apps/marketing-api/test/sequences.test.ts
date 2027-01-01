import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import type { FastifyInstance } from 'fastify'
import { DEFAULT_THEME, type TemplateContent } from '@crm/email-templates'
import type { Definition, Step } from '@crm/sequences'
import { nextWindowStart } from '../src/modules/sequences/window.js'
import { ALLOWED_ORIGIN, createTestEnv, OTHER_TENANT, seedForm, solvePow, TENANT, type TestEnv } from './helpers.js'

// Automatické řady (ADR-300 až ADR-306): definice a kontrola stromu kroků, publikace verzí a snímek verze v běhu,
// spouštěče, e-mail bránou odesílání s idempotencí, čekání a lhůty, větvení, cíl, okno odesílání a stropy zpráv,
// zastavení každým důvodem, pozastavení, úkol a poznámka do CRM přes port s náhradním CRM, historie a izolace tenantů.

const content = (heading: string): TemplateContent => ({
  locales: ['cs-CZ'],
  default_locale: 'cs-CZ',
  subject: { 'cs-CZ': [{ type: 'text', text: heading }] },
  preheader: { 'cs-CZ': 'Řada' },
  theme: { ...DEFAULT_THEME },
  blocks: [
    { id: 'h1', type: 'heading', level: 1, align: 'left', text: { 'cs-CZ': [{ type: 'text', text: heading }] } },
    { id: 'f1', type: 'footer' },
  ],
})

const LEAD = 'a1000000-0000-4000-8000-000000000001'
const LEAD2 = 'a1000000-0000-4000-8000-000000000002'
const CONTACT = 'a2000000-0000-4000-8000-000000000001'
const OWNER = 'a3000000-0000-4000-8000-000000000001'
const ACTIVITY = 'a4000000-0000-4000-8000-000000000001'
const day = { days: 1, hours: 0, minutes: 0 }

describe('automatické řady', () => {
  let env: TestEnv
  let api: FastifyInstance
  let inbound: FastifyInstance
  let pub: FastifyInstance
  let templateId = ''
  let segmentId = ''
  let form: Awaited<ReturnType<typeof seedForm>>
  let n = 0
  const auth = async (roles = ['marketer']) => ({ authorization: `Bearer ${await env.token({ roles })}` })
  const module = () => env.registry.modules.find((m) => m.id === 'sequences')!
  const tick = () => module().workers![0]!.runOnce()
  // Plánovač kroků, fronta a brána odesílání, dokud je co dělat.
  const settle = async () => {
    for (let i = 0; i < 20; i++) {
      const k = (await tick()) + (await env.drain())
      if (!k) return
    }
  }
  const policy = (key: string, value: unknown) =>
    env.tx((tx) => tx.insertInto('settings.policies').values({ tenant_id: TENANT, key, value: JSON.stringify(value), changed_by: null, changed_at: new Date() }).onConflict((oc) => oc.columns(['tenant_id', 'key']).doUpdateSet({ value: JSON.stringify(value) })).execute())
  const email = (id: string, over: Partial<Extract<Step, { kind: 'email' }>> = {}): Step => ({ id, kind: 'email', template_id: templateId, template_version: null, reply_to: 'none', ...over })
  const definition = (steps: Step[], over: Partial<Definition> = {}): Definition => ({ purpose_key: 'newsletter', trigger: { type: 'manual' }, goal: null, exit: { on_reply: true, on_lead_statuses: ['disqualified'] }, reentry: 'after_exit', steps, ...over })
  const create = async (draft: Definition, name = `Řada ${++n}`) => api.inject({ method: 'POST', url: '/v1/sequences', headers: await auth(), payload: { name, draft } })
  const post = async (path: string, version: number, payload?: Record<string, unknown>, roles = ['marketer']) => api.inject({ method: 'POST', url: path, headers: { ...(await auth(roles)), 'if-match': `"${version}"` }, ...(payload ? { payload } : {}) })
  const published = async (draft: Definition) => {
    const c = await create(draft)
    expect(c.statusCode, c.body).toBe(201)
    const p = await post(`/v1/sequences/${c.json().id}/publish`, c.json().version)
    expect(p.statusCode, p.body).toBe(200)
    return p.json() as { id: string; version: number; published_version: number; draft: Definition }
  }
  const enroll = async (sequenceId: string, subscriberId: string) => api.inject({ method: 'POST', url: `/v1/sequences/${sequenceId}/enrollments`, headers: await auth(), payload: { subscriber_id: subscriberId } })
  const run = (id: string) => env.tx(async (tx) => tx.selectFrom('sequences.runs').selectAll().where('id', '=', id).executeTakeFirstOrThrow())
  const runOf = (sequenceId: string, subscriberId: string) => env.tx(async (tx) => tx.selectFrom('sequences.runs').selectAll().where('sequence_id', '=', sequenceId).where('subscriber_id', '=', subscriberId).orderBy('entered_at', 'desc').executeTakeFirstOrThrow())
  // Historie kroků jde od M11 do sequences.step_log (ADR-315).
  const steps = (runId: string) => env.tx(async (tx) => (await tx.selectFrom('sequences.step_log').select(['step_id', 'outcome', 'detail_code']).where('run_id', '=', runId).orderBy('at').orderBy('outcome').execute()).map((r) => `${r.step_id}:${r.outcome}${r.detail_code ? `:${r.detail_code}` : ''}`))
  const due = (runId: string) => env.admin.query(`UPDATE sequences.runs SET due_at = now() - interval '1 second' WHERE id = $1 AND due_at IS NOT NULL`, [runId])
  const sentTo = (address: string) => env.transport.sent.filter((m) => m.to === address)
  const subscriber = async (name: string, opts: { consent?: string; locale?: string; lead?: string; contact?: string } = {}) =>
    env.tx(async (tx) => {
      const s = await tx
        .insertInto('audience.subscribers')
        .values({ tenant_id: TENANT, email: `${name}@example.com`, email_hash: env.keys.emailHash(TENANT, `${name}@example.com`), first_name: null, last_name: null, locale: opts.locale ?? 'cs-CZ', source: 'crm', crm_contact_id: opts.contact ?? null, crm_lead_id: opts.lead ?? null, confirmed_at: null, erased_at: null })
        .returning('id')
        .executeTakeFirstOrThrow()
      const purpose = await tx.selectFrom('consent.purposes').select('id').where('key', '=', 'newsletter').executeTakeFirstOrThrow()
      await tx.insertInto('consent.states').values({ tenant_id: TENANT, subscriber_id: s.id, purpose_id: purpose.id, state: opts.consent ?? 'granted', purpose_version: 1, changed_at: new Date() }).execute()
      return s.id
    })
  const deliver = (type: string, data: Record<string, unknown>) => {
    const w = env.crmWebhook({ id: `d_${Math.random()}`, type, version: 1, timestamp: new Date().toISOString(), data: { event_id: 'x', ...data } })
    return inbound.inject({ method: 'POST', url: `/v1/inbound/crm/${TENANT}/webhooks`, headers: w.headers, payload: w.payload })
  }

  beforeAll(async () => {
    env = await createTestEnv()
    api = await env.app('api')
    inbound = await env.app('inbound')
    pub = await env.app('public')
    form = await seedForm(env)
    const r = await api.inject({ method: 'PUT', url: '/v1/settings/sender-identity', headers: { ...(await auth(['admin'])), 'if-match': '"0"' }, payload: { legal_name: 'Example s.r.o.', address: 'Ukázková 1, Praha', registration: null } })
    expect(r.statusCode).toBe(200)
    // Testy běží kdykoli, okno odesílání je celý týden. Okno samo ověřuje vlastní test. Stropy vypne výchozí null.
    await policy('sequence_send_window', { weekdays: [1, 2, 3, 4, 5, 6, 7], start: '00:00', end: '24:00' })
    await policy('subscriber_max_messages_per_day', null)
    await policy('subscriber_max_messages_per_week', null)
    await policy('form_min_fill_seconds', 0)
    await policy('form_pow_difficulty', 8)
    const t = await api.inject({ method: 'POST', url: '/v1/templates', headers: await auth(), payload: { name: 'Uvítání', content: content('Vítejte') } })
    expect(t.statusCode, t.body).toBe(201)
    templateId = t.json().id
    const s = await api.inject({ method: 'POST', url: '/v1/segments', headers: await auth(), payload: { name: 'Angličtina', condition: { field: 'locale', op: 'eq', value: 'en-GB' } } })
    expect(s.statusCode, s.body).toBe(201)
    segmentId = s.json().id
  })
  afterAll(() => env.dispose())

  describe('definice a kontrola stromu kroků', () => {
    it('koncept ověří statická kontrola se stejnými cestami chyb jako web', async () => {
      const bad = definition([
        { id: 'uvod', kind: 'email', template_id: templateId, template_version: null, reply_to: 'none' },
        { id: 'uvod', kind: 'wait', duration: { days: 0, hours: 0, minutes: 0 } },
        { id: 'vetev', kind: 'branch', condition: { field: 'neexistuje', op: 'eq', value: 'x' }, then: [{ id: 'konec', kind: 'exit' }, { id: 'za', kind: 'crm_activity', subject: 'x' }], else: [] },
      ])
      const r = await create(bad)
      expect(r.statusCode).toBe(422)
      expect(r.json().errors.map((e: { field: string }) => e.field)).toEqual(['draft.steps.1.id', 'draft.steps.1.duration', 'draft.steps.2.condition.field', 'draft.steps.2.then.1'])
      expect(r.json().errors[1].message).toBe('Doba musí být aspoň jedna minuta a nejvýš 365 dní.')
    })

    it('odkazy ověří API: účel, šablona, segment a formulář', async () => {
      const r = await create(definition([email('a', { template_id: '9a000000-0000-4000-8000-000000000999' })], { purpose_key: 'tracking', trigger: { type: 'form_submitted', form_id: '9a000000-0000-4000-8000-000000000998' } }))
      expect(r.statusCode).toBe(422)
      expect(r.json().errors.map((e: { field: string }) => e.field)).toEqual(['draft.purpose_key', 'draft.trigger.form_id', 'draft.steps.0.template_id'])
      expect((await create(definition([email('a')], { trigger: { type: 'segment_entry', segment_id: '9a000000-0000-4000-8000-000000000997', include_existing: false } }))).json().errors[0].field).toBe('draft.trigger.segment_id')
    })

    it('řady jiného tenanta nejsou vidět ani v transakci jeho tenanta', async () => {
      const mine = await published(definition([email('a')]))
      expect(await env.tx((tx) => tx.selectFrom('sequences.sequences').select('id').execute(), OTHER_TENANT)).toEqual([])
      expect(await env.tx((tx) => tx.selectFrom('sequences.versions').select('id').where('sequence_id', '=', mine.id).execute(), OTHER_TENANT)).toEqual([])
    })

    it('analytik řady jen čte, koncept a publikace potřebují oprávnění', async () => {
      const c = await create(definition([email('a')]))
      expect((await api.inject({ method: 'GET', url: `/v1/sequences/${c.json().id}`, headers: await auth(['analyst']) })).statusCode).toBe(200)
      expect((await post(`/v1/sequences/${c.json().id}/publish`, c.json().version, undefined, ['analyst'])).statusCode).toBe(403)
      expect((await api.inject({ method: 'POST', url: '/v1/sequences', headers: await auth(['analyst']), payload: { name: 'x', draft: definition([email('a')]) } })).statusCode).toBe(403)
    })
  })

  describe('publikace, verze a snímek verze v běhu', () => {
    it('publikace připne verzi šablony, běh drží verzi, ve které začal, a nová verze platí jen pro nové běhy', async () => {
      const seq = await published(definition([email('uvod'), { id: 'pauza', kind: 'wait', duration: day }, email('druhy')]))
      expect(seq.published_version).toBe(1)
      expect((seq.draft.steps[0] as { template_version: number }).template_version).toBe(1)
      const versions = (await api.inject({ method: 'GET', url: `/v1/templates/${templateId}/versions`, headers: await auth() })).json()
      expect(versions.items.find((v: { version: number }) => v.version === 1).pinned).toBe(true)
      const jana = await subscriber('jana.verze')
      expect((await enroll(seq.id, jana)).statusCode).toBe(201)
      // Nová verze šablony a nová verze řady: běžící běh dál posílá verzi 1 šablony a kroky verze 1 řady.
      const t = await api.inject({ method: 'PATCH', url: `/v1/templates/${templateId}`, headers: { ...(await auth()), 'if-match': '"1"' }, payload: { content: content('Nová verze') } })
      expect(t.statusCode, t.body).toBe(200)
      const draft = { ...seq.draft, steps: [email('jiny', { template_version: 2 })] }
      const u = await api.inject({ method: 'PATCH', url: `/v1/sequences/${seq.id}`, headers: { ...(await auth()), 'if-match': `"${seq.version}"` }, payload: { draft } })
      expect(u.statusCode, u.body).toBe(200)
      expect(u.json().draft_changed).toBe(true)
      const p2 = await post(`/v1/sequences/${seq.id}/publish`, u.json().version)
      expect(p2.json().published_version).toBe(2)
      const petr = await subscriber('petr.verze')
      await enroll(seq.id, petr)
      await settle()
      expect((await runOf(seq.id, jana)).version).toBe(1)
      expect(sentTo('jana.verze@example.com').map((m) => m.subject)).toEqual(['Vítejte'])
      expect(await steps((await runOf(seq.id, jana)).id)).toEqual(['uvod:queued', 'uvod:sent'])
      expect((await runOf(seq.id, petr)).version).toBe(2)
      expect(sentTo('petr.verze@example.com').map((m) => m.subject)).toEqual(['Nová verze'])
      const list = (await api.inject({ method: 'GET', url: `/v1/sequences/${seq.id}/versions`, headers: await auth(['analyst']) })).json()
      expect(list.items.map((v: { version: number; runs: { active: number; completed: number } }) => [v.version, v.runs.active + v.runs.completed])).toEqual([
        [2, 1],
        [1, 1],
      ])
      const v1 = (await api.inject({ method: 'GET', url: `/v1/sequences/${seq.id}/versions/1`, headers: await auth(['analyst']) })).json()
      expect(v1.definition.steps.map((s: Step) => s.id)).toEqual(['uvod', 'pauza', 'druhy'])
    })

    it('publikace bez identifikace odesílatele vrátí 409 a strop aktivních řad platí', async () => {
      await policy('sequences_max_active', 1)
      const c = await create(definition([email('a')]))
      const r = await post(`/v1/sequences/${c.json().id}/publish`, c.json().version)
      expect(r.statusCode).toBe(409)
      expect(r.json().detail).toContain('nejvýš 1')
      await policy('sequences_max_active', 100)
    })
  })

  describe('e-mail bránou odesílání, čekání a idempotence', () => {
    it('e-mail po restartu podu neodejde podruhé a čekání proběhne po lhůtě', async () => {
      const seq = await published(definition([email('uvod'), { id: 'pauza', kind: 'wait', duration: { days: 2, hours: 0, minutes: 0 } }, email('pripominka')]))
      const eva = await subscriber('eva.idem')
      const runId = (await enroll(seq.id, eva)).json().id
      await tick()
      // Pád podu po zařazení zprávy: běh se vrátí do stavu ready, další průchod zprávu znovu nezařadí.
      await env.admin.query(`UPDATE sequences.runs SET step_state = 'ready', due_at = now() WHERE id = $1`, [runId])
      await tick()
      expect(await env.tx((tx) => tx.selectFrom('delivery.outgoing').select('dedupe_key').where('ref_id', '=', runId).execute())).toEqual([{ dedupe_key: `sequences.email:${runId}:uvod` }])
      await settle()
      expect(sentTo('eva.idem@example.com')).toHaveLength(1)
      const waiting = await run(runId)
      expect(waiting).toMatchObject({ step_id: 'pauza', step_state: 'waiting_time' })
      expect(waiting.due_at!.getTime() - Date.now()).toBeGreaterThan(47 * 3_600_000)
      await due(runId)
      await settle()
      expect(sentTo('eva.idem@example.com')).toHaveLength(2)
      expect(await run(runId)).toMatchObject({ status: 'completed', exit_reason: 'completed' })
      expect(await steps(runId)).toEqual(['uvod:queued', 'uvod:sent', 'pauza:done', 'pripominka:queued', 'pripominka:sent'])
    })

    it('měření doplní composer řady jen se souhlasem s měřením a neodeslaná zpráva se mezi měřené nepočítá', async () => {
      const seq = await published(definition([email('mereny')]))
      const [mira, nela, olga] = [await subscriber('mereni.mira'), await subscriber('mereni.nela'), await subscriber('mereni.olga')]
      // Míra a Olga mají souhlas s měřením, Nela ne.
      await env.tx(async (tx) => {
        const tracking = await tx.selectFrom('consent.purposes').select('id').where('key', '=', 'tracking').executeTakeFirstOrThrow()
        for (const id of [mira, olga]) await tx.insertInto('consent.states').values({ tenant_id: TENANT, subscriber_id: id, purpose_id: tracking.id, state: 'granted', purpose_version: 1, changed_at: new Date() }).execute()
      })
      for (const id of [mira, nela, olga]) await enroll(seq.id, id)
      await tick()
      // Olžina adresa se potlačí po zařazení zprávy: složená zpráva neodejde.
      await env.tx((tx) => tx.insertInto('delivery.suppressions').values({ tenant_id: TENANT, email_hash: env.keys.emailHash(TENANT, 'mereni.olga@example.com'), reason: 'hard_bounce', created_by: null, removed_at: null, removed_by: null }).execute())
      await settle()
      const pixel = /\/v1\/public\/t\/o\/[A-Za-z0-9_.-]+/
      expect(sentTo('mereni.mira@example.com')[0]!.html).toMatch(pixel)
      expect(sentTo('mereni.nela@example.com')[0]!.html).not.toMatch(pixel)
      expect(sentTo('mereni.olga@example.com')).toHaveLength(0)
      const measured = await env.tx((tx) => tx.selectFrom('tracking.messages').select(['subscriber_id', 'kind', 'ref_id']).where('ref_id', '=', seq.id).execute())
      expect(measured).toEqual([{ subscriber_id: mira, kind: 'sequences.email', ref_id: seq.id }])
    })

    it('souběžné průchody plánovače běh zpracují jednou', async () => {
      const seq = await published(definition([email('jen')]))
      const ids = [await subscriber('soubeh.a'), await subscriber('soubeh.b'), await subscriber('soubeh.c')]
      for (const id of ids) await enroll(seq.id, id)
      await Promise.all([tick(), tick(), tick()])
      expect(Number((await env.tx((tx) => tx.selectFrom('delivery.outgoing').select((eb) => eb.fn.countAll<string>().as('n')).where('kind', '=', 'sequences.email').where('ref_id', 'in', (eb) => eb.selectFrom('sequences.runs').select('id').where('sequence_id', '=', seq.id)).executeTakeFirstOrThrow())).n)).toBe(3)
    })
  })

  describe('okno odesílání a stropy zpráv', () => {
    it('krok e-mailu mimo okno čeká na jeho začátek v pásmu tenanta a brána okno ověří znovu', async () => {
      const seq = await published(definition([email('okno')]))
      const ota = await subscriber('ota.okno')
      const runId = (await enroll(seq.id, ota)).json().id
      const today = new Date().getUTCDay() || 7
      const other = (today % 7) + 1
      const w = { weekdays: [other], start: '09:00', end: '17:00' }
      await policy('sequence_send_window', w)
      await tick()
      const r = await run(runId)
      expect(r.step_state).toBe('ready')
      expect(r.due_at!.toISOString()).toBe(nextWindowStart(new Date(), w, 'Europe/Prague')!.toISOString())
      // Zpráva zařazená v okně, které se mezitím zavřelo, v bráně počká.
      await policy('sequence_send_window', { weekdays: [1, 2, 3, 4, 5, 6, 7], start: '00:00', end: '24:00' })
      await due(runId)
      await tick()
      await policy('sequence_send_window', w)
      await env.drain()
      expect(await env.tx((tx) => tx.selectFrom('delivery.outgoing').select(['status', 'last_error_code']).where('ref_id', '=', runId).executeTakeFirstOrThrow())).toEqual({ status: 'queued', last_error_code: 'send_window' })
      expect(sentTo('ota.okno@example.com')).toHaveLength(0)
      await policy('sequence_send_window', { weekdays: [1, 2, 3, 4, 5, 6, 7], start: '00:00', end: '24:00' })
    })

    it('okno s koncem před začátkem nastavení odmítne', async () => {
      const cur = (await api.inject({ method: 'GET', url: '/v1/settings/policies', headers: await auth(['admin']) })).json()
      const r = await api.inject({ method: 'PATCH', url: '/v1/settings/policies', headers: { ...(await auth(['admin'])), 'if-match': `"${cur.version}"` }, payload: { values: { sequence_send_window: { weekdays: [1], start: '18:00', end: '08:00' } }, reason: 'test' } })
      expect(r.statusCode).toBe(422)
      expect(r.json().errors[0].field).toBe('values.sequence_send_window.end')
    })

    it('okno přeskočí víkend a začátek při přechodu na letní čas posune', () => {
      const w = { weekdays: [1, 2, 3, 4, 5], start: '08:00', end: '18:00' }
      // Pátek 19:00 v Praze: další okno je pondělí 8:00.
      expect(nextWindowStart(new Date('2027-01-08T18:00:00Z'), w, 'Europe/Prague')!.toISOString()).toBe('2027-01-11T07:00:00.000Z')
      expect(nextWindowStart(new Date('2027-01-11T09:00:00Z'), w, 'Europe/Prague')).toBeNull()
      // Neděle 28. 3. 2027 2:30 neexistuje, posune se o hodinu.
      expect(nextWindowStart(new Date('2027-03-28T00:00:00Z'), { weekdays: [7], start: '02:30', end: '05:00' }, 'Europe/Prague')!.toISOString()).toBe('2027-03-28T01:30:00.000Z')
    })

    it('strop zpráv na odběratele za den platí napříč řadami a zprávu jen odloží', async () => {
      await policy('subscriber_max_messages_per_day', 1)
      const a = await published(definition([email('a')]))
      const b = await published(definition([email('b')]))
      const iva = await subscriber('iva.strop')
      await enroll(a.id, iva)
      await settle()
      await enroll(b.id, iva)
      await settle()
      expect(sentTo('iva.strop@example.com')).toHaveLength(1)
      const waiting = await env.tx((tx) => tx.selectFrom('delivery.outgoing').select(['status', 'last_error_code', 'available_at', 'attempts']).where('subscriber_id', '=', iva).where('status', '=', 'queued').executeTakeFirstOrThrow())
      expect(waiting).toMatchObject({ status: 'queued', last_error_code: 'frequency_cap', attempts: 0 })
      expect(waiting.available_at.getTime() - Date.now()).toBeGreaterThan(23 * 3_600_000)
      expect((await runOf(b.id, iva)).step_state).toBe('waiting_delivery')
      await policy('subscriber_max_messages_per_day', null)
    })
  })

  describe('větvení, cíl a čekání na událost', () => {
    it('větev podle pole segmentu a cíl ukončí běh jako splněný', async () => {
      const seq = await published(
        definition([{ id: 'jazyk', kind: 'branch', condition: { field: 'locale', op: 'eq', value: 'en-GB' }, then: [email('anglicky')], else: [email('cesky')] }, { id: 'pauza', kind: 'wait', duration: day }, email('posledni')], {
          goal: { field: 'consent.tracking', op: 'eq', value: 'granted' },
        }),
      )
      const en = await subscriber('john.vetev', { locale: 'en-GB' })
      const cs = await subscriber('jan.vetev')
      const enRun = (await enroll(seq.id, en)).json().id
      const csRun = (await enroll(seq.id, cs)).json().id
      await settle()
      expect(await steps(enRun)).toEqual(['jazyk:then', 'anglicky:queued', 'anglicky:sent'])
      expect(await steps(csRun)).toEqual(['jazyk:else', 'cesky:queued', 'cesky:sent'])
      await env.tx(async (tx) => {
        const p = await tx.selectFrom('consent.purposes').select('id').where('key', '=', 'tracking').executeTakeFirstOrThrow()
        await tx.insertInto('consent.states').values({ tenant_id: TENANT, subscriber_id: cs, purpose_id: p.id, state: 'granted', purpose_version: 1, changed_at: new Date() }).execute()
      })
      await due(csRun)
      await due(enRun)
      await settle()
      expect(await run(csRun)).toMatchObject({ status: 'completed', exit_reason: 'goal_met' })
      expect(await run(enRun)).toMatchObject({ status: 'completed', exit_reason: 'completed' })
    })

    it('čekání na změnu stavu leadu pokračuje po události a po lhůtě skončí', async () => {
      const seq = await published(definition([{ id: 'kvalifikace', kind: 'wait_event', event: 'lead_status', lead_statuses: ['qualified'], timeout: { days: 3, hours: 0, minutes: 0 }, on_timeout: 'exit' }, email('po_kvalifikaci')]))
      env.crm.put({ type: 'lead', id: LEAD2, version: 1, email: 'lead.cekani@example.com', status: 'new' })
      await deliver('lead.created', { record_type: 'lead', record_id: LEAD2, record_version: 1 })
      await env.drain()
      const subId = (await env.tx((tx) => tx.selectFrom('audience.subscribers').select('id').where('crm_lead_id', '=', LEAD2).executeTakeFirstOrThrow())).id
      await env.tx(async (tx) => {
        const p = await tx.selectFrom('consent.purposes').select('id').where('key', '=', 'newsletter').executeTakeFirstOrThrow()
        await tx.insertInto('consent.states').values({ tenant_id: TENANT, subscriber_id: subId, purpose_id: p.id, state: 'granted', purpose_version: 1, changed_at: new Date() }).execute()
      })
      const other = await subscriber('timeout.cekani')
      const runId = (await enroll(seq.id, subId)).json().id
      const timeoutRun = (await enroll(seq.id, other)).json().id
      await settle()
      expect(await run(runId)).toMatchObject({ step_state: 'waiting_event' })
      env.crm.put({ type: 'lead', id: LEAD2, version: 2, email: 'lead.cekani@example.com', status: 'qualified' })
      await deliver('lead.status_changed', { record_type: 'lead', record_id: LEAD2, record_version: 2 })
      await settle()
      expect(await steps(runId)).toEqual(['kvalifikace:event', 'po_kvalifikaci:queued', 'po_kvalifikaci:sent'])
      await due(timeoutRun)
      await settle()
      expect(await run(timeoutRun)).toMatchObject({ status: 'completed', exit_reason: 'wait_timeout' })
      expect(await steps(timeoutRun)).toEqual(['kvalifikace:timeout'])
    })
  })

  describe('zastavení', () => {
    let seq: { id: string }
    beforeAll(async () => {
      seq = await published(definition([email('prvni'), { id: 'pauza', kind: 'wait', duration: { days: 5, hours: 0, minutes: 0 } }, email('druhy')], { exit: { on_reply: true, on_lead_statuses: ['disqualified'] } }))
    })
    const started = async (name: string, opts: Parameters<typeof subscriber>[1] = {}) => {
      const id = await subscriber(name, opts)
      const runId = (await enroll(seq.id, id)).json().id as string
      await settle()
      expect((await run(runId)).step_state).toBe('waiting_time')
      return { id, runId }
    }

    it('odhlášení jedním kliknutím, odvolání souhlasu a potlačení zastaví běh okamžitě', async () => {
      const a = await started('odhlaseni.stop')
      const url = new URL(env.registry.ports.delivery.unsubscribeUrl(TENANT, a.id, 'newsletter'))
      const r = await pub.inject({ method: 'POST', url: `${url.pathname}${url.search}`, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'List-Unsubscribe=One-Click' })
      expect(r.statusCode).toBe(200)
      expect(await run(a.runId)).toMatchObject({ status: 'stopped', exit_reason: 'unsubscribed', due_at: null })
      const b = await started('odvolani.stop')
      expect((await api.inject({ method: 'POST', url: `/v1/subscribers/${b.id}/consents/newsletter/withdraw`, headers: await auth(), payload: { reason: 'Telefonická žádost' } })).statusCode).toBe(200)
      expect(await run(b.runId)).toMatchObject({ status: 'stopped', exit_reason: 'consent_withdrawn' })
      const c = await started('potlaceni.stop')
      expect((await api.inject({ method: 'POST', url: '/v1/suppressions', headers: await auth(), payload: { email: 'potlaceni.stop@example.com' } })).statusCode).toBe(201)
      expect(await run(c.runId)).toMatchObject({ status: 'stopped', exit_reason: 'suppressed' })
    })

    it('zámek výmazu, výmaz a předání obchodníkovi zastaví běh okamžitě', async () => {
      const a = await started('zamek.stop')
      const r = await api.inject({ method: 'POST', url: '/v1/privacy/erasure-requests', headers: await auth(['admin']), payload: { subscriber_id: a.id, reason_code: 'subject_request' } })
      expect(r.statusCode, r.body).toBe(201)
      expect(await run(a.runId)).toMatchObject({ status: 'stopped', exit_reason: 'locked' })
      const b = await started('vymaz.stop')
      await env.tx((tx) => env.registry.ports.audience.erase(tx, [b.id]))
      expect(await run(b.runId)).toMatchObject({ status: 'stopped', exit_reason: 'erased' })
      const c = await started('predani.stop')
      await env.tx((tx) => env.registry.ports.sequences.handOver(tx, [c.id]))
      expect(await run(c.runId)).toMatchObject({ status: 'stopped', exit_reason: 'handed_over' })
    })

    it('odpověď v CRM, převedený lead a stav leadu ze seznamu ukončení zastaví běh', async () => {
      env.crm.put({ type: 'lead', id: LEAD, version: 1, email: 'lead.stop@example.com', status: 'new', ownerId: OWNER })
      env.crm.put({ type: 'contact', id: CONTACT, version: 1, email: 'kontakt.stop@example.com' })
      await deliver('lead.created', { record_type: 'lead', record_id: LEAD, record_version: 1 })
      await deliver('contact.created', { record_type: 'contact', record_id: CONTACT, record_version: 1 })
      await env.drain()
      const lead = (await env.tx((tx) => tx.selectFrom('audience.subscribers').select('id').where('crm_lead_id', '=', LEAD).executeTakeFirstOrThrow())).id
      const contact = (await env.tx((tx) => tx.selectFrom('audience.subscribers').select('id').where('crm_contact_id', '=', CONTACT).executeTakeFirstOrThrow())).id
      await env.tx(async (tx) => {
        const p = await tx.selectFrom('consent.purposes').select('id').where('key', '=', 'newsletter').executeTakeFirstOrThrow()
        for (const id of [lead, contact]) await tx.insertInto('consent.states').values({ tenant_id: TENANT, subscriber_id: id, purpose_id: p.id, state: 'granted', purpose_version: 1, changed_at: new Date() }).execute()
      })
      const contactRun = (await enroll(seq.id, contact)).json().id
      const leadRun = (await enroll(seq.id, lead)).json().id
      await settle()
      env.crm.activities.set(ACTIVITY, { id: ACTIVITY, contactId: CONTACT, leadId: null, direction: 'inbound' })
      await deliver('activity.created', { record_type: 'activity', record_id: ACTIVITY })
      await env.drain()
      expect(await run(contactRun)).toMatchObject({ status: 'stopped', exit_reason: 'replied' })
      env.crm.put({ type: 'lead', id: LEAD, version: 2, email: 'lead.stop@example.com', status: 'disqualified', ownerId: OWNER })
      await deliver('lead.status_changed', { record_type: 'lead', record_id: LEAD, record_version: 2 })
      await env.drain()
      expect(await run(leadRun)).toMatchObject({ status: 'stopped', exit_reason: 'lead_status' })
      const again = (await enroll(seq.id, lead)).json().id
      env.crm.put({ type: 'lead', id: LEAD, version: 3, email: 'lead.stop@example.com', status: 'converted', ownerId: OWNER })
      await deliver('lead.converted', { record_type: 'lead', record_id: LEAD, record_version: 3 })
      await env.drain()
      expect(await run(again)).toMatchObject({ status: 'stopped', exit_reason: 'handed_over' })
    })

    it('ruční zastavení běhu s auditem a kontrola před krokem zastaví běh bez signálu', async () => {
      const a = await started('rucne.stop')
      const detail = await api.inject({ method: 'GET', url: `/v1/sequence-runs/${a.runId}`, headers: await auth() })
      const r = await post(`/v1/sequence-runs/${a.runId}/stop`, Number(detail.headers.etag!.replaceAll('"', '')), { reason_code: 'business' })
      expect(r.statusCode, r.body).toBe(200)
      expect(r.json()).toMatchObject({ status: 'stopped', exit_reason: 'manual' })
      expect((await post(`/v1/sequence-runs/${a.runId}/stop`, Number(r.headers.etag!.replaceAll('"', '')), {})).statusCode).toBe(409)
      expect(await env.tx((tx) => tx.selectFrom('audit.log').select('changed_fields').where('action', '=', 'sequences.run_stopped').execute())).toEqual([{ changed_fields: ['reason:business'] }])
      // Souhlas odebraný mimo port (například obnova ze zálohy) zachytí kontrola před dalším krokem.
      const b = await started('kontrola.stop')
      await env.admin.query(`UPDATE consent.states SET state = 'withdrawn' WHERE subscriber_id = $1`, [b.id])
      await due(b.runId)
      await tick()
      expect(await run(b.runId)).toMatchObject({ status: 'stopped', exit_reason: 'no_consent' })
    })
  })

  describe('pozastavení a archivace', () => {
    it('pozastavená řada drží běhy i e-maily v bráně, obnovení pokračuje a archivace běhy zastaví', async () => {
      const seq = await published(definition([email('prvni'), { id: 'pauza', kind: 'wait', duration: day }, email('druhy')]))
      const a = await subscriber('pauza.a')
      const b = await subscriber('pauza.b')
      const aRun = (await enroll(seq.id, a)).json().id
      await settle()
      const bRun = (await enroll(seq.id, b)).json().id
      await tick()
      const cur = (await api.inject({ method: 'GET', url: `/v1/sequences/${seq.id}`, headers: await auth() })).json()
      const p = await post(`/v1/sequences/${seq.id}/pause`, cur.version, { reason_code: 'content_error' })
      expect(p.statusCode, p.body).toBe(200)
      expect(p.json().status).toBe('paused')
      await due(aRun)
      expect((await run(aRun)).due_at).toBeNull()
      await env.admin.query(`UPDATE sequences.runs SET paused_due_at = now() - interval '1 second' WHERE id = $1`, [aRun])
      await settle()
      expect(sentTo('pauza.a@example.com')).toHaveLength(1)
      expect(sentTo('pauza.b@example.com')).toHaveLength(0)
      expect(await env.tx((tx) => tx.selectFrom('delivery.outgoing').select('last_error_code').where('ref_id', '=', bRun).executeTakeFirstOrThrow())).toEqual({ last_error_code: 'sequence_paused' })
      const r = await post(`/v1/sequences/${seq.id}/resume`, p.json().version, { reason_code: 'content_error' })
      expect(r.statusCode).toBe(200)
      expect((await run(aRun)).due_at).not.toBeNull()
      await env.admin.query(`UPDATE delivery.outgoing SET available_at = now() WHERE ref_id = $1`, [bRun])
      await settle()
      expect(sentTo('pauza.a@example.com')).toHaveLength(2)
      expect(sentTo('pauza.b@example.com')).toHaveLength(1)
      const x = await post(`/v1/sequences/${seq.id}/archive`, r.json().version, { reason_code: 'business' })
      expect(x.json().status).toBe('archived')
      expect(await run(bRun)).toMatchObject({ status: 'stopped', exit_reason: 'sequence_archived' })
      expect((await enroll(seq.id, await subscriber('pauza.c'))).statusCode).toBe(409)
      const audits = await env.tx((tx) => tx.selectFrom('audit.log').select(['action', 'changed_fields']).where('entity_id', '=', seq.id).where('action', 'in', ['sequences.paused', 'sequences.resumed', 'sequences.archived']).orderBy('created_at').execute())
      expect(audits).toEqual([
        { action: 'sequences.paused', changed_fields: ['reason:content_error'] },
        { action: 'sequences.resumed', changed_fields: ['reason:content_error'] },
        { action: 'sequences.archived', changed_fields: ['reason:business', 'runs:1'] },
      ])
    })
  })

  describe('úkol a poznámka do CRM přes port', () => {
    it('úkol pro vlastníka leadu a Reply-To na obchodníka, opakování se stejným klíčem a lhůta při výpadku CRM', async () => {
      env.crm.users = [{ id: OWNER, email: 'Obchodnik@Example.cz' }]
      await env.registry.modules.find((m) => m.id === 'crm_connector')!.jobs!.find((j) => j.name === 'crm_connector.users')!.run(TENANT)
      const L3 = 'a1000000-0000-4000-8000-000000000003'
      env.crm.put({ type: 'lead', id: L3, version: 1, email: 'lead.ukol@example.com', status: 'new', ownerId: OWNER })
      await deliver('lead.created', { record_type: 'lead', record_id: L3, record_version: 1 })
      await env.drain()
      const sub = (await env.tx((tx) => tx.selectFrom('audience.subscribers').select('id').where('crm_lead_id', '=', L3).executeTakeFirstOrThrow())).id
      await env.tx(async (tx) => {
        const p = await tx.selectFrom('consent.purposes').select('id').where('key', '=', 'newsletter').executeTakeFirstOrThrow()
        await tx.insertInto('consent.states').values({ tenant_id: TENANT, subscriber_id: sub, purpose_id: p.id, state: 'granted', purpose_version: 1, changed_at: new Date() }).execute()
      })
      const seq = await published(definition([email('osobni', { reply_to: 'owner' }), { id: 'ukol', kind: 'crm_task', title: 'Zavolat zájemci', due_in: { days: 2, hours: 0, minutes: 0 } }, { id: 'poznamka', kind: 'crm_activity', subject: 'Řada odeslala nabídku' }]))
      const runId = (await enroll(seq.id, sub)).json().id
      await settle()
      expect(sentTo('lead.ukol@example.com')[0]!.replyTo).toBe('obchodnik@example.cz')
      expect([...env.crm.tasks.entries()]).toEqual([[`marketing-sequence-${runId}-ukol`, { title: 'Zavolat zájemci', dueAt: expect.any(String), assigneeId: OWNER, leadId: L3, contactId: null }]])
      expect([...env.crm.notes.values()]).toEqual([{ subject: 'Řada odeslala nabídku', occurredAt: expect.any(String), contactId: null, leadId: L3 }])
      expect(await run(runId)).toMatchObject({ status: 'completed' })
      // Pád po zápisu: krok se zopakuje se stejným klíčem a CRM druhý úkol nezaloží.
      const writes = env.crm.writeCalls
      await env.admin.query(`UPDATE sequences.runs SET status = 'active', exit_reason = NULL, finished_at = NULL, step_id = 'ukol', step_state = 'crm_pending', due_at = now() WHERE id = $1`, [runId])
      await settle()
      expect(env.crm.writeCalls).toBe(writes + 2)
      expect(env.crm.tasks.size).toBe(1)
      // Výpadek CRM: krok čeká s odstupem, po lhůtě skončí neúspěchem a řada pokračuje.
      const down = await published(definition([{ id: 'ukol2', kind: 'crm_task', title: 'Zavolat', due_in: day }, email('potom')]))
      const sub2 = await subscriber('vypadek.crm', { lead: L3 })
      const r2 = (await enroll(down.id, sub2)).json().id
      env.crm.down = true
      await tick()
      expect(await run(r2)).toMatchObject({ step_id: 'ukol2', step_state: 'crm_pending' })
      expect((await run(r2)).due_at!.getTime()).toBeGreaterThan(Date.now())
      await env.admin.query(`UPDATE sequences.runs SET step_started_at = now() - interval '4 days', due_at = now() WHERE id = $1`, [r2])
      await settle()
      env.crm.down = false
      expect(await steps(r2)).toEqual(['ukol2:failed:crm_timeout', 'potom:queued', 'potom:sent'])
    })

    it('krok CRM bez propojeného záznamu se vynechá s kódem', async () => {
      const seq = await published(definition([{ id: 'ukol', kind: 'crm_task', title: 'Zavolat', due_in: day }]))
      const sub = await subscriber('bez.leadu')
      const runId = (await enroll(seq.id, sub)).json().id
      await settle()
      expect(await steps(runId)).toEqual(['ukol:skipped:crm_record_missing'])
    })

    it('úkol ke kontaktu bez leadu jde vlastníkovi kontaktu s vazbou na kontakt (kontrakt CRM v1.57, ADR-315)', async () => {
      const C2 = 'a2000000-0000-4000-8000-000000000009'
      env.crm.users = [{ id: OWNER, email: 'obchodnik@example.cz' }]
      env.crm.put({ type: 'contact', id: C2, version: 1, email: 'kontakt.ukol@example.com', ownerId: OWNER })
      const w = await deliver('contact.created', { record_type: 'contact', record_id: C2 })
      expect(w.statusCode).toBe(202)
      await env.drain()
      const sub = await env.tx(async (tx) => (await tx.selectFrom('audience.subscribers').select('id').where('crm_contact_id', '=', C2).executeTakeFirstOrThrow()).id)
      await env.tx(async (tx) => {
        const purpose = await tx.selectFrom('consent.purposes').select('id').where('key', '=', 'newsletter').executeTakeFirstOrThrow()
        await tx.insertInto('consent.states').values({ tenant_id: TENANT, subscriber_id: sub, purpose_id: purpose.id, state: 'granted', purpose_version: 1, changed_at: new Date() }).execute()
      })
      const seq = await published(definition([{ id: 'ukol', kind: 'crm_task', title: 'Zavolat kontaktu', due_in: day }]))
      const runId = (await enroll(seq.id, sub)).json().id
      await settle()
      expect(await steps(runId)).toEqual(['ukol:done'])
      expect(env.crm.tasks.get(`marketing-sequence-${runId}-ukol`)).toEqual({ title: 'Zavolat kontaktu', dueAt: expect.any(String), assigneeId: OWNER, leadId: null, contactId: C2 })
    })
  })

  describe('spouštěče', () => {
    it('vstup do segmentu zařadí nové členy, stávající jen s include_existing a opětovný vstup podle reentry', async () => {
      const before = await subscriber('segment.stavajici', { locale: 'en-GB' })
      const seq = await published(definition([email('vitejte')], { trigger: { type: 'segment_entry', segment_id: segmentId, include_existing: false }, reentry: 'never' }))
      const job = () => module().jobs!.find((j) => j.name === 'sequences.segment_entry')!.run(TENANT)
      await job()
      const runsOf = () => env.tx((tx) => tx.selectFrom('sequences.runs').select(['subscriber_id', 'trigger']).where('sequence_id', '=', seq.id).execute())
      expect(await runsOf()).toEqual([])
      const novy = await subscriber('segment.novy', { locale: 'en-GB' })
      await job()
      expect(await runsOf()).toEqual([{ subscriber_id: novy, trigger: 'segment_entry' }])
      await settle()
      // Opuštění a opětovný vstup: reentry never podruhé nezařadí.
      await env.admin.query(`UPDATE audience.subscribers SET locale = 'cs-CZ' WHERE id = $1`, [novy])
      await job()
      await env.admin.query(`UPDATE audience.subscribers SET locale = 'en-GB' WHERE id = $1`, [novy])
      await job()
      expect((await runsOf()).length).toBe(1)
      expect((await runsOf()).some((r) => r.subscriber_id === before)).toBe(false)
    })

    it('potvrzené odeslání formuláře zařadí do řady', async () => {
      const seq = await published(definition([email('diky')], { trigger: { type: 'form_submitted', form_id: form.formId } }))
      const c = (await pub.inject({ method: 'GET', url: `/v1/public/forms/${form.formKey}/challenge`, headers: { origin: ALLOWED_ORIGIN } })).json()
      const r = await pub.inject({ method: 'POST', url: `/v1/public/forms/${form.formKey}/submissions`, headers: { origin: ALLOWED_ORIGIN, 'content-type': 'application/json' }, payload: { email: 'formular.rada@example.com', purposes: ['newsletter'], token: c.token, pow: solvePow(c.token, c.pow_difficulty) } })
      expect(r.statusCode).toBe(202)
      await env.drain()
      const mail = sentTo('formular.rada@example.com').at(-1)!
      const token = decodeURIComponent(/https:\/\/forms\.test\/v1\/public\/confirm\?token=([^\s"]+)/.exec(mail.text)![1]!)
      expect((await env.tx((tx) => tx.selectFrom('sequences.runs').select('id').where('sequence_id', '=', seq.id).execute())).length).toBe(0)
      const confirmed = await pub.inject({ method: 'POST', url: '/v1/public/confirm', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: `token=${encodeURIComponent(token)}` })
      expect(confirmed.statusCode).toBe(200)
      expect(await env.tx((tx) => tx.selectFrom('sequences.runs').select('trigger').where('sequence_id', '=', seq.id).execute())).toEqual([{ trigger: 'form_submitted' }])
      await settle()
      // Potvrzovací zpráva double opt-in a potom e-mail řady.
      expect(sentTo('formular.rada@example.com').map((m) => m.stream)).toEqual(['transactional', 'bulk'])
    })

    it('změna stavu leadu a aktivita v CRM zařadí do řady a bez souhlasu nezařadí', async () => {
      const byStatus = await published(definition([email('kvalifikovany')], { trigger: { type: 'crm_lead_status', statuses: ['qualified'] }, exit: { on_reply: false, on_lead_statuses: [] } }))
      const byActivity = await published(definition([email('po_schuzce')], { trigger: { type: 'crm_activity', direction: 'outbound' }, exit: { on_reply: false, on_lead_statuses: [] } }))
      const L4 = 'a1000000-0000-4000-8000-000000000004'
      const L5 = 'a1000000-0000-4000-8000-000000000005'
      env.crm.put({ type: 'lead', id: L4, version: 1, email: 'spoustec.lead@example.com', status: 'new' })
      env.crm.put({ type: 'lead', id: L5, version: 1, email: 'spoustec.bez@example.com', status: 'new' })
      await deliver('lead.created', { record_type: 'lead', record_id: L4, record_version: 1 })
      await deliver('lead.created', { record_type: 'lead', record_id: L5, record_version: 1 })
      await env.drain()
      const sub = (await env.tx((tx) => tx.selectFrom('audience.subscribers').select('id').where('crm_lead_id', '=', L4).executeTakeFirstOrThrow())).id
      await env.tx(async (tx) => {
        const p = await tx.selectFrom('consent.purposes').select('id').where('key', '=', 'newsletter').executeTakeFirstOrThrow()
        await tx.insertInto('consent.states').values({ tenant_id: TENANT, subscriber_id: sub, purpose_id: p.id, state: 'granted', purpose_version: 1, changed_at: new Date() }).execute()
      })
      env.crm.put({ type: 'lead', id: L4, version: 2, email: 'spoustec.lead@example.com', status: 'qualified' })
      env.crm.put({ type: 'lead', id: L5, version: 2, email: 'spoustec.bez@example.com', status: 'qualified' })
      await deliver('lead.status_changed', { record_type: 'lead', record_id: L4, record_version: 2 })
      await deliver('lead.status_changed', { record_type: 'lead', record_id: L5, record_version: 2 })
      const A2 = 'a4000000-0000-4000-8000-000000000002'
      env.crm.activities.set(A2, { id: A2, contactId: null, leadId: L4, direction: 'outbound' })
      await deliver('activity.created', { record_type: 'activity', record_id: A2 })
      await env.drain()
      const trig = async (id: string) => (await env.tx((tx) => tx.selectFrom('sequences.runs').select(['subscriber_id', 'trigger']).where('sequence_id', '=', id).execute()))
      expect(await trig(byStatus.id)).toEqual([{ subscriber_id: sub, trigger: 'crm_lead_status' }])
      expect(await trig(byActivity.id)).toEqual([{ subscriber_id: sub, trigger: 'crm_activity' }])
    })

    it('ruční zařazení ověří souhlas, opakovaný vstup a audituje se', async () => {
      const seq = await published(definition([email('jednou')], { reentry: 'never' }))
      const bez = await subscriber('bez.souhlasu', { consent: 'withdrawn' })
      const r = await enroll(seq.id, bez)
      expect(r.statusCode).toBe(409)
      expect(r.json().detail).toBe('Odběratel nemá souhlas s účelem řady.')
      const s = await subscriber('jednou.rucne')
      expect((await enroll(seq.id, s)).statusCode).toBe(201)
      expect((await enroll(seq.id, s)).json().detail).toBe('Odběratel už v řadě je.')
      await settle()
      expect((await enroll(seq.id, s)).json().detail).toBe('Odběratel už řadou prošel a řada opakované zařazení nedovoluje.')
      expect(await env.tx((tx) => tx.selectFrom('audit.log').select('entity_type').where('action', '=', 'sequences.enrolled').where(sql<boolean>`changed_fields @> ARRAY[${`sequence:${seq.id}`}]::text[]`).execute())).toEqual([{ entity_type: 'sequence_run' }])
    })
  })

  describe('historie a běhy odběratele', () => {
    it('historie nese jen počty a detail běhu vyžaduje oprávnění a audituje se', async () => {
      const seq = await published(definition([{ id: 'vetev', kind: 'branch', condition: { field: 'locale', op: 'eq', value: 'en-GB' }, then: [{ id: 'konec', kind: 'exit' }], else: [] }, email('cesky')]))
      const a = await subscriber('historie.a')
      const b = await subscriber('historie.b', { locale: 'en-GB' })
      const aRun = (await enroll(seq.id, a)).json().id
      await enroll(seq.id, b)
      await settle()
      const h = (await api.inject({ method: 'GET', url: `/v1/sequences/${seq.id}/history`, headers: await auth(['analyst']) })).json()
      expect(h).toEqual({
        sequence_id: seq.id,
        version: null,
        runs: { active: 0, completed: 2, stopped: 0 },
        exit_reasons: { completed: 2 },
        steps: [
          { step_id: 'vetev', waiting: 0, outcomes: { then: 1, else: 1 } },
          { step_id: 'konec', waiting: 0, outcomes: {} },
          { step_id: 'cesky', waiting: 0, outcomes: { queued: 1, sent: 1 } },
        ],
      })
      expect(JSON.stringify(h)).not.toContain(a)
      expect((await api.inject({ method: 'GET', url: `/v1/subscribers/${a}/sequence-runs`, headers: await auth(['analyst']) })).statusCode).toBe(403)
      const runs = await api.inject({ method: 'GET', url: `/v1/subscribers/${a}/sequence-runs`, headers: await auth() })
      expect(runs.json().items).toEqual([expect.objectContaining({ id: aRun, sequence_id: seq.id, status: 'completed', exit_reason: 'completed' })])
      const d = (await api.inject({ method: 'GET', url: `/v1/sequence-runs/${aRun}`, headers: await auth() })).json()
      expect(d.steps.map((x: { step_id: string; outcome: string }) => `${x.step_id}:${x.outcome}`)).toEqual(['vetev:else', 'cesky:queued', 'cesky:sent'])
      expect(JSON.stringify(d)).not.toContain('@example.com')
      const audits = await env.tx((tx) => tx.selectFrom('audit.log').select(['action', 'entity_type', 'entity_id']).where('action', 'in', ['sequences.runs_viewed', 'sequences.run_viewed']).where('entity_id', 'in', [a, aRun]).orderBy('created_at').execute())
      expect(audits).toEqual([
        { action: 'sequences.runs_viewed', entity_type: 'subscriber', entity_id: a },
        { action: 'sequences.run_viewed', entity_type: 'sequence_run', entity_id: aRun },
      ])
    })
  })
})
