import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { journalValidators } from '../src/platform/journal.js'
import { replayJournals } from '../src/restore.js'
import { createTestEnv, JOURNAL_SCHEMA_DIR, OTHER_TENANT, seedForm, TENANT, type TestEnv } from './helpers.js'

const ALICE = '0b000000-0000-4000-8000-00000000000a'
const BOB = '0b000000-0000-4000-8000-00000000000b'
const C1 = 'c4000000-0000-4000-8000-000000000001'
const REQ = 'e4000000-0000-4000-8000-000000000001'

// Výmaz odběratele bez vazby na CRM se schválením druhou osobou (ADR-225 bod 1, ADR-269 až ADR-271).
describe('žádosti o výmaz v Marketingu', () => {
  let env: TestEnv
  let api: FastifyInstance
  let alice: Record<string, string>
  let bob: Record<string, string>
  const envs: TestEnv[] = []
  const validators = journalValidators(JOURNAL_SCHEMA_DIR)

  beforeEach(async () => {
    env = await createTestEnv()
    envs.push(env)
    api = await env.app('api')
    alice = { authorization: `Bearer ${await env.token({ sub: ALICE })}` }
    bob = { authorization: `Bearer ${await env.token({ sub: BOB })}` }
  })
  afterAll(async () => {
    for (const e of envs) await e.dispose()
  })

  // Potvrzený odběratel z formuláře se souhlasem, bez vazby na CRM.
  const seedSubscriber = async (email = 'jana@example.com') => {
    const form = await seedForm(env)
    return env.tx(async (tx) => {
      const sub = await tx.insertInto('audience.subscribers').values({ tenant_id: TENANT, email, email_hash: env.keys.emailHash(TENANT, email), first_name: 'Jana', last_name: null, locale: 'cs-CZ', source: 'form', crm_contact_id: null, crm_lead_id: null, confirmed_at: new Date(), erased_at: null }).returning('id').executeTakeFirstOrThrow()
      await tx.insertInto('consent.states').values({ tenant_id: TENANT, subscriber_id: sub.id, purpose_id: form.purposeId, state: 'granted', purpose_version: 1, changed_at: new Date() }).execute()
      return sub.id
    })
  }
  const request = (subscriberId: string, headers = alice) => api.inject({ method: 'POST', url: '/v1/privacy/erasure-requests', headers, payload: { subscriber_id: subscriberId, reason_code: 'subject_request' } })
  const act = (id: string, action: 'approval' | 'rejection' | 'withdrawal', headers: Record<string, string>, version: number, payload?: unknown) =>
    api.inject({ method: 'POST', url: `/v1/privacy/erasure-requests/${id}/${action}`, headers: { ...headers, 'if-match': `"${version}"` }, ...(payload ? { payload } : {}) })
  const audit = () => env.tx((tx) => tx.selectFrom('audit.log').select(['action', 'actor_id', 'entity_type', 'entity_id', 'outcome', 'changed_fields']).orderBy('created_at').execute())

  it('žádost zamkne odběratele, schválení stejnou osobou je 403 s auditem a jiný schvalovatel provede výmaz s deníkem a otiskem', async () => {
    const sub = await seedSubscriber()
    const created = await request(sub)
    expect(created.statusCode).toBe(201)
    const req = created.json()
    expect(req).toMatchObject({ subscriber_id: sub, email: 'jana@example.com', state: 'pending', reason_code: 'subject_request', requested_by: ALICE, overdue: false, decided_by: null, counts: null, version: 1 })
    expect(new Date(req.due_at).getTime() - new Date(req.requested_at).getTime()).toBe(30 * 86_400_000)
    // Zámek je okamžitý: odběratel je zamčený a detail ukazuje rozpracovanou žádost.
    const detail = (await api.inject({ method: 'GET', url: `/v1/subscribers/${sub}`, headers: alice })).json()
    expect(detail).toMatchObject({ locked: true, erasure_request_id: req.id })
    // Žadatel sám neschválí ani nezamítne, odmítnutí je 403 s auditem u žádosti mimo zrušenou transakci.
    const self = await act(req.id, 'approval', alice, 1)
    expect(self.statusCode).toBe(403)
    expect(self.json().detail).toBe('Žádost musí schválit nebo zamítnout jiný uživatel než žadatel.')
    expect((await act(req.id, 'rejection', alice, 1, { rejection_code: 'legal_retention' })).statusCode).toBe(403)
    const denied = (await audit()).filter((a) => a.action === 'permission.denied')
    expect(denied).toEqual([
      { action: 'permission.denied', actor_id: ALICE, entity_type: 'erasure_request', entity_id: req.id, outcome: 'denied', changed_fields: ['approveErasureRequest'] },
      { action: 'permission.denied', actor_id: ALICE, entity_type: 'erasure_request', entity_id: req.id, outcome: 'denied', changed_fields: ['rejectErasureRequest'] },
    ])
    expect((await env.tx((tx) => tx.selectFrom('audience.subscribers').select('status').where('id', '=', sub).executeTakeFirstOrThrow())).status).toBe('active')
    // Zastaralá verze je 412, jiný schvalovatel s aktuální verzí výmaz provede.
    expect((await act(req.id, 'approval', bob, 7)).statusCode).toBe(412)
    const approved = await act(req.id, 'approval', bob, 1)
    expect(approved.statusCode).toBe(200)
    expect(approved.json()).toMatchObject({ state: 'completed', email: null, decided_by: BOB, counts: { subscribers: 1, consent_states: 1, doi_requests: 0, attributes: 0 }, version: 2 })
    expect(await env.tx((tx) => tx.selectFrom('audience.subscribers').select(['email', 'email_hash', 'first_name', 'status']).where('id', '=', sub).executeTakeFirstOrThrow())).toEqual({ email: null, email_hash: null, first_name: null, status: 'erased' })
    expect(await env.tx((tx) => tx.selectFrom('audience.erasure_locks').selectAll().execute())).toEqual([])
    expect(await env.tx((tx) => env.registry.ports.delivery.isSuppressed(tx, env.keys.emailHash(TENANT, 'jana@example.com')))).toBe(true)
    const journal = env.journals.erasure.entries<Record<string, unknown>>()
    expect(journal).toEqual([expect.objectContaining({ origin: 'marketing', request_id: req.id, subscriber_ids: [sub], crm_records: [], counts: { subscribers: 1, consent_states: 1, doi_requests: 0, crm_records: 0 } })])
    expect(JSON.stringify(journal)).not.toContain('jana@example.com')
    expect((await audit()).filter((a) => a.outcome === 'success').map((a) => [a.action, a.actor_id])).toEqual([
      ['privacy.erasure_requested', ALICE],
      ['privacy.erasure_approved', BOB],
    ])
    // Vyřízenou žádost nejde znovu schválit ani stáhnout.
    expect((await act(req.id, 'withdrawal', alice, 2)).json().detail).toBe('Žádost už je vyřízená.')
  })

  it('selhání deníku výmazů vrátí 503, nic nevymaže a žádost zůstane čekat', async () => {
    const sub = await seedSubscriber()
    const req = (await request(sub)).json()
    env.journals.erasure.failNext = true
    const r = await act(req.id, 'approval', bob, 1)
    expect(r.statusCode).toBe(503)
    expect(r.headers['retry-after']).toBe('5')
    expect((await api.inject({ method: 'GET', url: `/v1/privacy/erasure-requests/${req.id}`, headers: alice })).json()).toMatchObject({ state: 'pending', email: 'jana@example.com', version: 1 })
    expect((await env.tx((tx) => tx.selectFrom('audience.subscribers').select('status').where('id', '=', sub).executeTakeFirstOrThrow())).status).toBe('active')
    expect((await act(req.id, 'approval', bob, 1)).statusCode).toBe(200)
  })

  it('odběratel propojený s CRM se maže jen přes CRM, zamčený výmazem z CRM a druhá žádost jsou 409', async () => {
    env.crm.put({ type: 'contact', id: C1, version: 1, email: 'crm@example.com' })
    await env.tx((tx) => env.registry.ports.audience.createOrGet(tx, { email: 'crm@example.com', hash: env.keys.emailHash(TENANT, 'crm@example.com'), locale: 'cs-CZ', source: 'crm' }))
    const linked = (await env.tx((tx) => tx.selectFrom('audience.subscribers').select('id').where('email', '=', 'crm@example.com').executeTakeFirstOrThrow())).id
    await env.tx((tx) => env.registry.ports.audience.linkCrm(tx, linked, 'contact', C1))
    const r = await request(linked)
    expect(r.statusCode).toBe(409)
    expect(r.json().detail).toBe('Odběratel je propojený se záznamem v CRM. O výmaz požádejte v CRM.')
    const sub = await seedSubscriber()
    await env.tx((tx) => env.registry.ports.audience.lock(tx, [sub], REQ))
    expect((await request(sub)).json().detail).toBe('Odběratel je zamčený žádostí o výmaz z CRM.')
    await env.tx((tx) => env.registry.ports.audience.unlock(tx, REQ))
    expect((await request(sub)).statusCode).toBe(201)
    expect((await request(sub)).json().detail).toBe('Odběratel už má rozpracovanou žádost o výmaz.')
    expect((await request('9c000000-0000-4000-8000-000000000999')).statusCode).toBe(404)
    // Dvě souběžné žádosti o téhož odběratele: jedna projde, druhá je stejný konflikt, ne chyba serveru.
    const other = await env.tx((tx) => env.registry.ports.audience.createOrGet(tx, { email: 'soubeh@example.com', hash: env.keys.emailHash(TENANT, 'soubeh@example.com'), locale: 'cs-CZ', source: 'form' }))
    const both = await Promise.all([request(other.subscriber.id), request(other.subscriber.id, bob)])
    expect(both.map((r) => r.statusCode).sort()).toEqual([201, 409])
  })

  it('odběratel, který se během žádosti propojil s CRM, nejde schválit a žádost jde stáhnout', async () => {
    const sub = await seedSubscriber('pozde@example.com')
    const req = (await request(sub)).json()
    await env.tx((tx) => env.registry.ports.audience.linkCrm(tx, sub, 'contact', C1))
    expect((await act(req.id, 'approval', bob, 1)).json().detail).toBe('Odběratel je propojený se záznamem v CRM. O výmaz požádejte v CRM.')
    expect((await act(req.id, 'withdrawal', alice, 1)).json()).toMatchObject({ state: 'withdrawn', decided_by: ALICE })
  })

  it('stažení žadatelem a zamítnutí jiným uživatelem uvolní zámek a nic nevymaže', async () => {
    const sub = await seedSubscriber()
    const first = (await request(sub)).json()
    const withdrawn = await act(first.id, 'withdrawal', alice, 1)
    expect(withdrawn.json()).toMatchObject({ state: 'withdrawn', decided_by: ALICE, rejection_code: null })
    expect((await api.inject({ method: 'GET', url: `/v1/subscribers/${sub}`, headers: alice })).json()).toMatchObject({ locked: false, erasure_request_id: null })
    const second = (await request(sub)).json()
    expect((await act(second.id, 'rejection', bob, 1, { rejection_code: 'nevim' })).statusCode).toBe(422)
    const rejected = await act(second.id, 'rejection', bob, 1, { rejection_code: 'identity_not_verified' })
    expect(rejected.json()).toMatchObject({ state: 'rejected', decided_by: BOB, rejection_code: 'identity_not_verified' })
    expect((await env.tx((tx) => tx.selectFrom('audience.subscribers').select('status').where('id', '=', sub).executeTakeFirstOrThrow())).status).toBe('active')
    expect(await env.tx((tx) => tx.selectFrom('audience.erasure_locks').selectAll().execute())).toEqual([])
    expect(env.journals.erasure.entries()).toEqual([])
    const list = (await api.inject({ method: 'GET', url: '/v1/privacy/erasure-requests?state=rejected', headers: alice })).json()
    expect(list.items.map((r: { id: string }) => r.id)).toEqual([second.id])
    expect((await audit()).filter((a) => a.outcome === 'success').map((a) => [a.action, a.changed_fields])).toEqual([
      ['privacy.erasure_requested', ['subject_request']],
      ['privacy.erasure_withdrawn', []],
      ['privacy.erasure_requested', ['subject_request']],
      ['privacy.erasure_rejected', ['identity_not_verified']],
    ])
  })

  it('lhůta je politika čtená při podání, žádost po lhůtě je overdue a metrika ji počítá', async () => {
    const sub = await seedSubscriber()
    await env.tx((tx) => tx.insertInto('settings.policies').values({ tenant_id: TENANT, key: 'erasure_request_due_days', value: '5', changed_by: null }).execute())
    const req = (await request(sub)).json()
    expect(new Date(req.due_at).getTime() - new Date(req.requested_at).getTime()).toBe(5 * 86_400_000)
    // Pozdější změna politiky lhůtu podané žádosti nemění.
    await env.tx((tx) => tx.updateTable('settings.policies').set({ value: '60' }).where('key', '=', 'erasure_request_due_days').execute())
    expect((await api.inject({ method: 'GET', url: `/v1/privacy/erasure-requests/${req.id}`, headers: alice })).json().due_at).toBe(req.due_at)
    await env.admin.query(`UPDATE privacy.erasure_requests SET due_at = now() - interval '1 hour'`)
    expect((await api.inject({ method: 'GET', url: `/v1/privacy/erasure-requests/${req.id}`, headers: alice })).json().overdue).toBe(true)
    expect(await env.tx((tx) => env.registry.ports.privacy.overdueRequests(tx))).toBe(1)
  })

  it('oprávnění: analytik a marketér žádosti nevidí ani nepodají a odmítnutí se audituje', async () => {
    const sub = await seedSubscriber()
    for (const role of ['analyst', 'marketer']) {
      const h = { authorization: `Bearer ${await env.token({ roles: [role] })}` }
      expect((await api.inject({ method: 'GET', url: '/v1/privacy/erasure-requests', headers: h })).statusCode).toBe(403)
      expect((await request(sub, h)).statusCode).toBe(403)
    }
    expect((await audit()).filter((a) => a.action === 'permission.denied').map((a) => a.entity_id)).toEqual(['listErasureRequests', 'createErasureRequest', 'listErasureRequests', 'createErasureRequest'])
  })

  it('výmaz smaže atributy odběratele a obnova ze zálohy výmaz z Marketingu znovu uplatní a žádost uzavře', async () => {
    const sub = await seedSubscriber()
    await env.tx(async (tx) => {
      const attr = await env.registry.ports.audience.defineCrmAttribute(tx, 'segment', 'string')
      if ('conflict' in attr) throw new Error('konflikt')
      await env.registry.ports.audience.setCrmAttributes(tx, sub, 'contact', C1, [{ attributeId: attr.id, value: 'A' }], { replaceAll: false })
    })
    const req = (await request(sub)).json()
    const restorePoint = new Date(Date.now() - 1)
    expect((await act(req.id, 'approval', bob, 1)).json().counts).toEqual({ subscribers: 1, consent_states: 1, doi_requests: 0, attributes: 1 })
    // Obnova ze zálohy pořízené před schválením: odběratel i žádost jsou zpátky.
    await env.admin.query(`UPDATE audience.subscribers SET email = 'jana@example.com', email_hash = $1, status = 'active', erased_at = NULL`, [env.keys.emailHash(TENANT, 'jana@example.com')])
    await env.admin.query(`UPDATE privacy.erasure_requests SET state = 'pending', decided_by = NULL, decided_at = NULL, journal_entry_id = NULL, counts = NULL, version = 1`)
    await env.admin.query(`INSERT INTO audience.erasure_locks (tenant_id, subscriber_id, request_id, origin) VALUES ($1, $2, $3, 'marketing')`, [TENANT, sub, req.id])
    await env.admin.query(`DELETE FROM delivery.suppressions`)
    const summary = await replayJournals({ db: env.db, registry: env.registry, readers: env.journals, validators, since: restorePoint, openSending: true })
    expect(summary.erasure).toEqual({ applied: 1 })
    expect((await env.tx((tx) => tx.selectFrom('audience.subscribers').select('status').where('id', '=', sub).executeTakeFirstOrThrow())).status).toBe('erased')
    expect(await env.tx((tx) => env.registry.ports.delivery.isSuppressed(tx, env.keys.emailHash(TENANT, 'jana@example.com')))).toBe(true)
    expect((await api.inject({ method: 'GET', url: `/v1/privacy/erasure-requests/${req.id}`, headers: alice })).json()).toMatchObject({ state: 'completed', decided_by: 'journal_replay' })
    expect(await env.tx((tx) => tx.selectFrom('audience.erasure_locks').selectAll().execute())).toEqual([])
    // Opakovaný běh nic nezdvojí.
    expect((await replayJournals({ db: env.db, registry: env.registry, readers: env.journals, validators, since: restorePoint, openSending: true })).erasure).toEqual({ already_applied: 1 })
  })

  it('žádosti jsou izolované podle tenanta', async () => {
    const sub = await seedSubscriber()
    await request(sub)
    expect(await env.tx((tx) => tx.selectFrom('privacy.erasure_requests').select('id').execute())).toHaveLength(1)
    expect(await env.tx((tx) => tx.selectFrom('privacy.erasure_requests').select('id').execute(), OTHER_TENANT)).toEqual([])
    await expect(env.tx((tx) => tx.updateTable('privacy.erasure_requests').set({ tenant_id: OTHER_TENANT }).execute())).rejects.toThrow(/row-level security/)
  })
})
