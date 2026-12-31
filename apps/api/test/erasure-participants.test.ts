import { randomBytes, randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import { readFileSync } from 'node:fs'
import { resolve as resolvePath } from 'node:path'
import { contract, createTestApp, type TestApp } from './helpers.js'
import { SecretBox } from '../src/platform/secret-box.js'
import { pinnedHttpsTransport as webhookTransport } from '@crm/outbound-gateway'
import { buildManagement, Metrics } from '../src/platform/metrics.js'
import { fakeResolver, webhookReceiver } from './webhook-receiver.js'

// Externí účastníci výmazu (ADR-232, ADR-233): události výmazu pro integrační klienty s příznakem erasure_participant bez
// ohledu na rozsah dat, oznámení výmazu jen s identifikátory, potvrzení výmazu, lhůta a metrika alertu.
function databaseUrl(): string {
  const url = process.env.TEST_DATABASE_URL
  if (!url) throw new Error('Testy účastníků výmazu potřebují TEST_DATABASE_URL na Postgres 16')
  return url
}

const REQUESTER = randomUUID()
const APPROVER = randomUUID()
const OWNER = randomUUID()
const OTHER = randomUUID()
const HOST = 'hooks.example.com'
const PRIVACY_EVENTS = ['privacy.erasure_lock_acquired', 'privacy.erasure_lock_released', 'privacy.erasure_completed']

describe('externí účastníci výmazu (ADR-232, ADR-233)', () => {
  let t: TestApp
  let receiver: Awaited<ReturnType<typeof webhookReceiver>>
  const metrics = new Metrics()
  const auth: Record<string, string> = {}
  const resolve = fakeResolver({ [HOST]: ['93.184.215.14'] })

  const send = (authorization: string, method: string, url: string, opts: { payload?: object; key?: string; ifMatch?: number } = {}) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization, ...(opts.key ? { 'idempotency-key': opts.key } : {}), ...(opts.ifMatch !== undefined ? { 'if-match': `"${opts.ifMatch}"` } : {}) },
      ...(opts.payload ? { payload: opts.payload } : {}),
    })

  type Client = { id: string; version: number; token: string }
  const register = async (over: Record<string, unknown> = {}): Promise<Client> => {
    const keycloak = `mk-${randomUUID().slice(0, 8)}`
    const res = await send(auth.requester!, 'POST', '/v1/settings/integration-clients', {
      key: randomUUID(),
      payload: { name: `Marketing ${keycloak}`, keycloak_client_id: keycloak, permissions: ['crm:contacts:read', 'crm:leads:read', 'crm:webhooks:manage', 'crm:privacy:participate'], data_scope: 'own', owner_id: OWNER, erasure_participant: true, ...over },
    })
    expect(res.statusCode, res.body).toBe(201)
    return { ...res.json(), token: `Bearer ${await t.token(randomUUID(), [], { azp: keycloak, client_id: keycloak })}` }
  }
  const subscribe = async (c: Client, types: string[]) => {
    const path = `/s/${randomUUID().slice(0, 8)}`
    const res = await send(c.token, 'POST', '/v1/webhook-subscriptions', { key: randomUUID(), payload: { url: `https://${HOST}${path}`, event_types: types } })
    expect(res.statusCode, res.body).toBe(201)
    return { ...res.json(), path } as { id: string; path: string }
  }
  const got = (sub: { path: string }) => receiver.received.filter((r) => r.path === sub.path).map((r) => JSON.parse(r.body) as { type: string; data: { record_type: string; record_id: string } })
  const run = async () => {
    await t.deliver()
    await sql`UPDATE webhooks.deliveries SET next_attempt_at = now() WHERE status IN ('pending', 'retrying')`.execute(t.db)
    return t.scheduler.run('webhooks.deliver')
  }
  const contact = async (owner: string) => {
    const res = await send(auth.requester!, 'POST', '/v1/contacts', { key: randomUUID(), payload: { last_name: 'Nováková', email: `${randomUUID()}@x.cz`, owner_id: owner } })
    expect(res.statusCode, res.body).toBe(201)
    return res.json().id as string
  }
  const requestErasure = async (contactId: string) => {
    const res = await send(auth.requester!, 'POST', '/v1/privacy/erasure-requests', { key: randomUUID(), payload: { subject_type: 'contact', subject_id: contactId, reason_code: 'subject_request', ticket_ref: 'GDPR-7' } })
    expect(res.statusCode, res.body).toBe(201)
    return res.json() as { id: string; version: number }
  }
  const approve = async (r: { id: string; version: number }) => {
    const res = await send(auth.approver!, 'POST', `/v1/privacy/erasure-requests/${r.id}/decision`, { key: randomUUID(), ifMatch: r.version, payload: { decision: 'approve' } })
    expect(res.statusCode, res.body).toBe(200)
    await t.deliver()
    const done = (await send(auth.approver!, 'GET', `/v1/privacy/erasure-requests/${r.id}`)).json()
    expect(done.status).toBe('completed')
    return done
  }
  const gauge = async (name: string) => {
    const mgmt = await buildManagement(t.db, metrics, t.modules.flatMap((m) => m.gauges ?? []))
    const text = (await mgmt.inject({ method: 'GET', url: '/metrics' })).body
    await mgmt.close()
    return Number(new RegExp(`^${name} (\\d+)$`, 'm').exec(text)?.[1])
  }

  beforeAll(async () => {
    receiver = await webhookReceiver([HOST])
    t = await createTestApp(databaseUrl(), {
      policies: { integration_quota_burst: 1000, integration_quota_per_minute: 6000, webhook_allowed_domains: [HOST], webhook_timeout_seconds: 2 },
      webhooks: { secretBox: new SecretBox([{ id: 'test1', key: randomBytes(32) }]), resolve, transport: webhookTransport({ resolve, dial: receiver.dial }), random: () => 0.5, metrics },
    })
    auth.requester = await t.signIn(REQUESTER, ['admin'])
    auth.approver = await t.signIn(APPROVER, ['admin'])
    auth.owner = await t.signIn(OWNER, ['sales'])
    auth.other = await t.signIn(OTHER, ['sales'])
  })
  afterAll(async () => {
    await t?.close()
    await receiver?.close()
  })
  beforeEach(() => receiver.clear())
  afterEach(async () => {
    await sql`UPDATE webhooks.subscriptions SET status = 'archived' WHERE status <> 'archived'`.execute(t.db)
  })

  it('příznak účastníka vyžaduje crm:privacy:participate a události výmazu odebírá jen účastník', async () => {
    const bad = await send(auth.requester!, 'POST', '/v1/settings/integration-clients', {
      key: randomUUID(),
      payload: { name: 'Bez oprávnění', keycloak_client_id: `mk-${randomUUID().slice(0, 8)}`, permissions: ['crm:contacts:read'], data_scope: 'own', owner_id: OWNER, erasure_participant: true },
    })
    expect(bad.statusCode).toBe(422)
    expect(bad.json().errors[0].field).toBe('erasure_participant')
    const c = await register()
    expect(c).toMatchObject({ erasure_participant: true })
    expect(contract.validateSchema('IntegrationClient', c)).toEqual([])
    // Odebrat oprávnění účastníkovi nejde, nejdřív se vypne příznak.
    const drop = await send(auth.requester!, 'PATCH', `/v1/settings/integration-clients/${c.id}`, { ifMatch: c.version, payload: { permissions: ['crm:contacts:read', 'crm:webhooks:manage'] } })
    expect(drop.statusCode).toBe(422)
    // Klient bez příznaku události výmazu neodebere, i když oprávnění má.
    const plain = await register({ erasure_participant: false })
    const denied = await send(plain.token, 'POST', '/v1/webhook-subscriptions', { key: randomUUID(), payload: { url: `https://${HOST}/x`, event_types: ['privacy.erasure_completed'] } })
    expect(denied.statusCode).toBe(422)
    expect(denied.json().errors[0].field).toBe('event_types')
    expect((await send(c.token, 'GET', '/v1/integration-clients/me')).json()).toMatchObject({ erasure_participant: true })
    const types = (await send(c.token, 'GET', '/v1/webhook-event-types')).json().items
    expect(types).toContainEqual({ type: 'privacy.erasure_completed', version: 1, record_type: 'erasure_notice', permission: 'crm:privacy:participate' })
  })

  it('účastník dostane události výmazu i o kontaktu mimo svůj rozsah dat, oznámení nese jen id a potvrzení čeká na dokončení', async () => {
    const c = await register()
    const sub = await subscribe(c, [...PRIVACY_EVENTS, 'contact.created'])
    // Klient s rozsahem own vidí jen kontakty vlastníka OWNER. Kontakt OTHER mimo rozsah, třeba po změně vlastníka.
    const outside = await contact(OTHER)
    await run()
    expect(got(sub).filter((d) => d.type === 'contact.created')).toEqual([])
    expect((await send(c.token, 'GET', `/v1/contacts/${outside}`)).statusCode).toBe(404)

    const r = await requestErasure(outside)
    await run()
    const lock = got(sub).filter((d) => d.type === 'privacy.erasure_lock_acquired')
    expect(lock).toHaveLength(1)
    expect(lock[0]!.data).toMatchObject({ record_type: 'erasure_notice', record_id: r.id })
    // Doručení ani oznámení nenese osobní údaj, kód důvodu ani tiket.
    const raw = receiver.received.find((x) => x.path === sub.path && x.body.includes('lock_acquired'))!.body
    expect(raw).not.toContain('GDPR-7')
    expect(raw).not.toContain('Nováková')

    const notice = await send(c.token, 'GET', `/v1/erasure-notices/${r.id}`)
    expect(notice.statusCode, notice.body).toBe(200)
    expect(contract.validateSchema('ErasureNotice', notice.json())).toEqual([])
    expect(notice.json()).toMatchObject({ id: r.id, status: 'locked', release_cause: null, records: [{ record_type: 'contact', record_id: outside }], confirmation: { status: 'pending', due_at: null } })
    expect(notice.body).not.toContain('subject_request')

    // Potvrdit před dokončením nejde.
    const early = await send(c.token, 'POST', `/v1/erasure-notices/${r.id}/confirmation`, { key: randomUUID(), payload: { counts: { subscribers: 1 } } })
    expect(early.statusCode).toBe(409)

    // Klient registrovaný po zámku účastníkem této žádosti není.
    const late = await register()
    expect((await send(late.token, 'GET', `/v1/erasure-notices/${r.id}`)).statusCode).toBe(404)

    const before = Date.now()
    const done = await approve(r)
    await run()
    expect(got(sub).map((d) => d.type)).toEqual(expect.arrayContaining(PRIVACY_EVENTS))
    const completed = (await send(c.token, 'GET', `/v1/erasure-notices/${r.id}`)).json()
    expect(completed).toMatchObject({ status: 'completed', confirmation: { status: 'due', confirmed_at: null } })
    const due = new Date(completed.confirmation.due_at).getTime()
    expect(due).toBeGreaterThanOrEqual(before + 72 * 3_600_000 - 5000)
    expect(due).toBeLessThanOrEqual(Date.now() + 72 * 3_600_000 + 5000)
    // Žádost ukáže účastníka a stav potvrzení, výmaz v CRM na potvrzení nečekal.
    expect(contract.validateSchema('ErasureRequest', done)).toEqual([])
    expect(done.participants).toContainEqual(expect.objectContaining({ client_id: c.id, status: 'due', overdue: false, confirmed_at: null }))
  })

  it('chybějící potvrzení po lhůtě zvýší metriku alertu, potvrzení ji sníží a audituje se s aktérem client', async () => {
    const c = await register()
    const r = await requestErasure(await contact(OWNER))
    await t.deliver()
    await approve(r)
    expect(await gauge('crm_erasure_participant_confirmations_overdue')).toBe(0)
    await t.db.updateTable('integrations.erasure_confirmations').set({ due_at: new Date(Date.now() - 60_000) }).where('request_id', '=', r.id).execute()
    expect(await gauge('crm_erasure_participant_confirmations_overdue')).toBeGreaterThanOrEqual(1)
    const overdue = (await send(auth.approver!, 'GET', `/v1/privacy/erasure-requests/${r.id}`)).json().participants.find((p: { client_id: string }) => p.client_id === c.id)
    expect(overdue).toMatchObject({ status: 'due', overdue: true })

    const key = randomUUID()
    const ok = await send(c.token, 'POST', `/v1/erasure-notices/${r.id}/confirmation`, { key, payload: { counts: { subscribers: 1, email_events: 12 } } })
    expect(ok.statusCode, ok.body).toBe(200)
    expect(ok.json().confirmation).toMatchObject({ status: 'confirmed', counts: { subscribers: 1, email_events: 12 } })
    // Opakování se stejným klíčem vrátí stav bez nového zápisu, nové potvrzení 409.
    const replay = await send(c.token, 'POST', `/v1/erasure-notices/${r.id}/confirmation`, { key, payload: { counts: { subscribers: 1, email_events: 12 } } })
    expect(replay.statusCode).toBe(200)
    expect(replay.headers['idempotent-replayed']).toBe('true')
    expect((await send(c.token, 'POST', `/v1/erasure-notices/${r.id}/confirmation`, { key: randomUUID(), payload: { counts: {} } })).statusCode).toBe(409)
    // Počty bez osobních údajů: klíč jen jako identifikátor druhu.
    expect((await send(c.token, 'POST', `/v1/erasure-notices/${r.id}/confirmation`, { key: randomUUID(), payload: { counts: { 'jana@x.cz': 1 } } })).statusCode).toBe(422)

    const audit = await t.db.selectFrom('platform.audit_events').select(['actor_type', 'actor_id', 'changed_fields']).where('action', '=', 'integration.erasure_confirmed').where('entity_id', '=', r.id).execute()
    expect(audit).toEqual([{ actor_type: 'client', actor_id: c.id, changed_fields: ['confirmation'] }])
    const after = (await send(auth.approver!, 'GET', `/v1/privacy/erasure-requests/${r.id}`)).json().participants.find((p: { client_id: string }) => p.client_id === c.id)
    expect(after).toMatchObject({ status: 'confirmed', overdue: false, counts: { subscribers: 1, email_events: 12 } })
    const remaining = await t.db.selectFrom('integrations.erasure_confirmations').select('request_id').where('status', '=', 'due').where('due_at', '<', new Date()).where('request_id', '=', r.id).where('client_id', '=', c.id).execute()
    expect(remaining).toEqual([])
  })

  it('stažená žádost uvolní zámek a potvrzení není potřeba, seznam filtruje podle času změny a stavu potvrzení', async () => {
    const c = await register()
    const sub = await subscribe(c, PRIVACY_EVENTS)
    const since = new Date().toISOString()
    const r = await requestErasure(await contact(OWNER))
    const w = await send(auth.requester!, 'POST', `/v1/privacy/erasure-requests/${r.id}/withdraw`, { key: randomUUID(), ifMatch: r.version, payload: { reason_code: 'subject_withdrew' } })
    expect(w.statusCode, w.body).toBe(200)
    await run()
    expect(got(sub).map((d) => d.type).sort()).toEqual(['privacy.erasure_lock_acquired', 'privacy.erasure_lock_released'])
    const notice = (await send(c.token, 'GET', `/v1/erasure-notices/${r.id}`)).json()
    expect(notice).toMatchObject({ status: 'released', release_cause: 'withdrawn', confirmation: { status: 'not_required' } })

    const list = await send(c.token, 'GET', `/v1/erasure-notices?updated_since=${encodeURIComponent(since)}&limit=1`)
    expect(list.statusCode, list.body).toBe(200)
    expect(list.json().items.map((n: { id: string }) => n.id)).toEqual([r.id])
    expect((await send(c.token, 'GET', `/v1/erasure-notices?confirmation_status=due&updated_since=${encodeURIComponent(since)}`)).json().items).toEqual([])
    // Uživatel oznámení nečte, žádosti má v sekci soukromí.
    expect((await send(auth.requester!, 'GET', '/v1/erasure-notices')).statusCode).toBe(403)
  })

  it('vypnutý příznak zastaví doručení událostí výmazu a vypnutý modul integrations účast zachytí po zapnutí', async () => {
    const c = await register()
    const sub = await subscribe(c, PRIVACY_EVENTS)
    const off = await send(auth.requester!, 'PATCH', `/v1/settings/integration-clients/${c.id}`, { ifMatch: c.version, payload: { erasure_participant: false } })
    expect(off.statusCode, off.body).toBe(200)
    await requestErasure(await contact(OWNER))
    await run()
    expect(got(sub)).toEqual([])
    const skipped = await t.db.selectFrom('webhooks.deliveries').select(['status', 'skip_reason']).where('subscription_id', '=', sub.id).execute()
    expect(skipped).toEqual([{ status: 'skipped', skip_reason: 'permission_missing' }])

    // Účast se zachytí i při vypnutém modulu integrations, výmaz se propsat musí (ADR-83, ADR-232).
    const participant = await register()
    // Nejdřív modul webhooks, který na integrations závisí (ADR-155).
    const versions: Record<string, number> = {}
    for (const id of ['webhooks', 'integrations']) {
      const res = await send(auth.requester!, 'PUT', `/v1/settings/features/module.${id}`, { payload: { enabled: false, reason: 'údržba' } })
      expect(res.statusCode, res.body).toBe(200)
      versions[id] = res.json().version
    }
    const r = await requestErasure(await contact(OWNER))
    await t.deliver()
    const parts = await t.db.selectFrom('integrations.erasure_confirmations').select('client_id').where('request_id', '=', r.id).execute()
    expect(parts.map((p) => p.client_id)).toContain(participant.id)
    // Žádost bez modulu integrations účastníky neukáže.
    expect((await send(auth.approver!, 'GET', `/v1/privacy/erasure-requests/${r.id}`)).json().participants).toBeNull()
    for (const id of ['integrations', 'webhooks']) {
      expect((await send(auth.requester!, 'PUT', `/v1/settings/features/module.${id}`, { ifMatch: versions[id], payload: { enabled: true, reason: 'konec údržby' } })).statusCode).toBe(200)
    }
  })

  // Účastník s potvrzením po lhůtě: výmaz dokončený, lhůta posunutá do minulosti.
  const overdueParticipant = async () => {
    const c = await register()
    const r = await requestErasure(await contact(OWNER))
    await t.deliver()
    await approve(r)
    await t.db.updateTable('integrations.erasure_confirmations').set({ due_at: new Date(Date.now() - 60_000) }).where('request_id', '=', r.id).execute()
    return { c, r }
  }
  const participantOf = async (requestId: string, clientId: string) =>
    (await send(auth.approver!, 'GET', `/v1/privacy/erasure-requests/${requestId}`)).json().participants.find((p: { client_id: string }) => p.client_id === clientId)
  const overdueOf = (requestId: string, clientId: string) =>
    t.db.selectFrom('integrations.erasure_confirmations').select('client_id').where('request_id', '=', requestId).where('client_id', '=', clientId).where('status', '=', 'due').where('waived_at', 'is', null).where('due_at', '<', new Date()).execute()

  it('prominutí potvrzení jen u pozastaveného klienta, jen s kódem důvodu a jen se schvalováním výmazu, s auditem a bez alertu (ADR-250)', async () => {
    const { c, r } = await overdueParticipant()
    const url = `/v1/privacy/erasure-requests/${r.id}/participants/${c.id}/waiver`
    const reason = { reason_code: 'client_retired_data_destroyed' }
    // Aktivní klient může potvrdit sám, prominutí 409.
    expect((await send(auth.approver!, 'POST', url, { key: randomUUID(), payload: reason })).statusCode).toBe(409)
    expect((await participantOf(r.id, c.id)).client_status).toBe('active')
    const suspended = await send(auth.requester!, 'PATCH', `/v1/settings/integration-clients/${c.id}`, { ifMatch: c.version, payload: { status: 'suspended', reason: 'vyřazení' } })
    expect(suspended.statusCode, suspended.body).toBe(200)
    // Bez crm:privacy:approve 403 s auditem, volný text místo kódu 422, neznámý účastník 404.
    expect((await send(auth.owner!, 'POST', url, { key: randomUUID(), payload: reason })).statusCode).toBe(403)
    expect((await send(auth.approver!, 'POST', url, { key: randomUUID(), payload: { reason_code: 'klient zrušen paní Novákovou' } })).statusCode).toBe(422)
    expect((await send(auth.approver!, 'POST', url, { key: randomUUID(), payload: { ...reason, note: 'text' } })).statusCode).toBe(422)
    expect((await send(auth.approver!, 'POST', `/v1/privacy/erasure-requests/${r.id}/participants/${randomUUID()}/waiver`, { key: randomUUID(), payload: reason })).statusCode).toBe(404)
    expect(await overdueOf(r.id, c.id)).toHaveLength(1)

    const key = randomUUID()
    const ok = await send(auth.approver!, 'POST', url, { key, payload: reason })
    expect(ok.statusCode, ok.body).toBe(200)
    expect(contract.validateSchema('ErasureParticipant', ok.json())).toEqual([])
    expect(await participantOf(r.id, c.id)).toEqual(ok.json())
    const waived = ok.json()
    expect(waived).toMatchObject({ client_status: 'suspended', status: 'waived', overdue: false, waiver: { reason_code: 'client_retired_data_destroyed', waived_by: APPROVER } })
    // Alert nad metrikou chybějících potvrzení prominutou účast nepočítá.
    expect(await overdueOf(r.id, c.id)).toEqual([])
    const replay = await send(auth.approver!, 'POST', url, { key, payload: reason })
    expect(replay.statusCode).toBe(200)
    expect(replay.headers['idempotent-replayed']).toBe('true')
    expect((await send(auth.approver!, 'POST', url, { key: randomUUID(), payload: reason })).statusCode).toBe(409)
    const audit = await t.db.selectFrom('platform.audit_events').select(['actor_id', 'changed_fields', 'reason']).where('action', '=', 'privacy.erasure_confirmation_waived').where('entity_id', '=', r.id).execute()
    expect(audit).toEqual([{ actor_id: APPROVER, changed_fields: [`participants.${c.id}`], reason: 'client_retired_data_destroyed' }])

    // Znovu aktivovaný klient vidí prominutí a smí výmaz přesto potvrdit, platí pak potvrzení.
    const current = (await send(auth.requester!, 'GET', `/v1/settings/integration-clients/${c.id}`)).json()
    expect((await send(auth.requester!, 'PATCH', `/v1/settings/integration-clients/${c.id}`, { ifMatch: current.version, payload: { status: 'active' } })).statusCode).toBe(200)
    const notice = (await send(c.token, 'GET', `/v1/erasure-notices/${r.id}`)).json()
    expect(notice.confirmation.status).toBe('waived')
    expect(contract.validateSchema('ErasureNotice', notice)).toEqual([])
    expect((await send(c.token, 'GET', `/v1/erasure-notices?confirmation_status=waived&limit=100`)).json().items.map((n: { id: string }) => n.id)).toContain(r.id)
    const confirmed = await send(c.token, 'POST', `/v1/erasure-notices/${r.id}/confirmation`, { key: randomUUID(), payload: { counts: { subscribers: 1 } } })
    expect(confirmed.statusCode, confirmed.body).toBe(200)
    expect(await participantOf(r.id, c.id)).toMatchObject({ status: 'confirmed', waiver: { reason_code: 'client_retired_data_destroyed' } })
  })

  it('chybějící potvrzení po lhůtě upozorní adminy v aplikaci jednou, prominuté ne (ADR-251)', async () => {
    const a = await overdueParticipant()
    const b = await overdueParticipant()
    const bv = (await send(auth.requester!, 'GET', `/v1/settings/integration-clients/${b.c.id}`)).json()
    await send(auth.requester!, 'PATCH', `/v1/settings/integration-clients/${b.c.id}`, { ifMatch: bv.version, payload: { status: 'suspended' } })
    expect((await send(auth.approver!, 'POST', `/v1/privacy/erasure-requests/${b.r.id}/participants/${b.c.id}/waiver`, { key: randomUUID(), payload: { reason_code: 'no_copy_held' } })).statusCode).toBe(200)
    await t.scheduler.run('integrations.erasure_confirmation_overdue')
    await t.scheduler.run('integrations.erasure_confirmation_overdue')
    await t.deliver()
    const events = await t.db.selectFrom('platform.outbox').select(['data', 'aggregate_type', 'aggregate_version']).where('type', '=', 'erasure_notice.confirmation_overdue').execute()
    const data = (e: (typeof events)[number]) => e.data as { erasure_request_id: string; client_id: string }
    // Každá žádost má účast všech dříve registrovaných klientů. Klient a je účastníkem obou žádostí, klient b jen žádosti b,
    // kde je jeho potvrzení prominuté. Upozornění jde jednou za účast i po druhém běhu úlohy.
    const mine = events.filter((e) => [a.c.id, b.c.id].includes(data(e).client_id) && [a.r.id, b.r.id].includes(data(e).erasure_request_id))
    expect(mine.map((e) => `${data(e).erasure_request_id}:${data(e).client_id}`).sort()).toEqual([`${a.r.id}:${a.c.id}`, `${b.r.id}:${a.c.id}`].sort())
    expect(mine.every((e) => e.aggregate_type === 'erasure_notice')).toBe(true)
    // Verze agregátu jsou pořadí upozornění na téže žádosti bez opakování.
    const versions = events.filter((e) => data(e).erasure_request_id === a.r.id).map((e) => e.aggregate_version).sort((x, y) => x - y)
    expect(versions).toEqual(versions.map((_, i) => i + 1))
    const inbox = async (authorization: string) =>
      (await send(authorization, 'GET', '/v1/notifications?limit=100')).json().items.filter((n: { kind: string; details: { client_id?: string } }) => n.kind === 'erasure_confirmation_overdue' && [a.c.id, b.c.id].includes(n.details.client_id ?? ''))
    for (const admin of [auth.requester!, auth.approver!]) {
      const items = await inbox(admin)
      expect(items.map((n: { entity_id: string }) => n.entity_id).sort()).toEqual([a.r.id, b.r.id].sort())
      expect(items[0]).toMatchObject({ entity_type: 'erasure_request', details: { client_id: a.c.id } })
      expect(contract.validateSchema('Notification', items[0])).toEqual([])
    }
    // Upozornění jde jen adminům podle crm:settings:admin, obchodník ho nedostane.
    expect(await inbox(auth.owner!)).toEqual([])
  })

  // Oddělení povinností u prominutí (ADR-257).
  const setStatus = async (authorization: string, clientId: string, status: 'active' | 'suspended') => {
    const current = (await send(auth.requester!, 'GET', `/v1/settings/integration-clients/${clientId}`)).json()
    const res = await send(authorization, 'PATCH', `/v1/settings/integration-clients/${clientId}`, { ifMatch: current.version, payload: { status } })
    expect(res.statusCode, res.body).toBe(200)
    return res.json()
  }
  const deniedAudit = (requestId: string, actor: string) =>
    t.db.selectFrom('platform.audit_events').select(['action', 'outcome', 'entity_type', 'reason', 'changed_fields']).where('entity_id', '=', requestId).where('actor_id', '=', actor).where('outcome', '=', 'denied').execute()

  it('kdo klienta pozastavil, potvrzení neprominí: 403 s auditem u žádosti, jiný schvalovatel ano (ADR-257)', async () => {
    const { c, r } = await overdueParticipant()
    const url = `/v1/privacy/erasure-requests/${r.id}/participants/${c.id}/waiver`
    const reason = { reason_code: 'confirmed_outside_crm' }
    // Pozastavil A (schvalovatel výmazu s crm:integrations:manage). Registr to ví a další úprava to nepřepíše.
    const suspended = await setStatus(auth.approver!, c.id, 'suspended')
    expect(suspended).toMatchObject({ status: 'suspended', suspended_by: APPROVER })
    expect(contract.validateSchema('IntegrationClient', suspended)).toEqual([])
    const renamed = await send(auth.requester!, 'PATCH', `/v1/settings/integration-clients/${c.id}`, { ifMatch: suspended.version, payload: { name: `${suspended.name} vyřazený` } })
    expect(renamed.json()).toMatchObject({ changed_by: REQUESTER, suspended_by: APPROVER, suspended_at: suspended.suspended_at })
    expect((await send(auth.requester!, 'GET', '/v1/settings/integration-clients')).json().items.find((x: { id: string }) => x.id === c.id)).toMatchObject({ suspended_by: APPROVER })
    expect(await participantOf(r.id, c.id)).toMatchObject({ suspended_by: [APPROVER], suspended_by_unknown: false })

    const denied = await send(auth.approver!, 'POST', url, { key: randomUUID(), payload: reason })
    expect(denied.statusCode, denied.body).toBe(403)
    expect(denied.json().detail).toBe('Potvrzení nemůžete prominout, protože jste tohoto klienta pozastavili. Prominutí musí schválit jiný schvalovatel výmazu.')
    expect(await deniedAudit(r.id, APPROVER)).toEqual([{ action: 'permission.denied', outcome: 'denied', entity_type: 'erasure_request', reason: 'separation_of_duties', changed_fields: [] }])
    expect(await overdueOf(r.id, c.id)).toHaveLength(1)

    // B klienta nepozastavil a prominout smí.
    const ok = await send(auth.requester!, 'POST', url, { key: randomUUID(), payload: reason })
    expect(ok.statusCode, ok.body).toBe(200)
    expect(ok.json()).toMatchObject({ status: 'waived', suspended_by: [APPROVER], waiver: { waived_by: REQUESTER } })
    expect(contract.validateSchema('ErasureParticipant', ok.json())).toEqual([])
    // Aktivace období ukončí, registr pak pozastavení nehlásí.
    expect(await setStatus(auth.requester!, c.id, 'active')).toMatchObject({ suspended_at: null, suspended_by: null })
  })

  it('rozhodné okno: opakované pozastavení po zámku vylučuje oba, pozastavení ukončené před zámkem ne (ADR-257)', async () => {
    const third = randomUUID()
    const thirdAuth = await t.signIn(third, ['admin'])
    const c = await register()
    // A pozastavil a obnovil klienta ještě před zámkem žádosti, to okno účasti neovlivní.
    await setStatus(auth.approver!, c.id, 'suspended')
    await setStatus(auth.approver!, c.id, 'active')
    const r = await requestErasure(await contact(OWNER))
    await t.deliver()
    await approve(r)
    await t.db.updateTable('integrations.erasure_confirmations').set({ due_at: new Date(Date.now() - 60_000) }).where('request_id', '=', r.id).execute()
    const url = `/v1/privacy/erasure-requests/${r.id}/participants/${c.id}/waiver`
    const reason = { reason_code: 'no_copy_held' }

    // Po zámku pozastavil B, A obnovil a C pozastavil znovu. B i C jsou v okně, A ne.
    await setStatus(auth.requester!, c.id, 'suspended')
    await setStatus(auth.approver!, c.id, 'active')
    await setStatus(thirdAuth, c.id, 'suspended')
    expect(await participantOf(r.id, c.id)).toMatchObject({ suspended_by: [REQUESTER, third], suspended_by_unknown: false })
    for (const [who, id] of [[auth.requester!, REQUESTER], [thirdAuth, third]] as const) {
      expect((await send(who, 'POST', url, { key: randomUUID(), payload: reason })).statusCode).toBe(403)
      expect((await deniedAudit(r.id, id)).map((a) => a.reason)).toEqual(['separation_of_duties'])
    }
    const ok = await send(auth.approver!, 'POST', url, { key: randomUUID(), payload: reason })
    expect(ok.statusCode, ok.body).toBe(200)
  })

  it('pozastavení bez záznamu, kdo ho provedl, nedovolí prominout nikomu (ADR-257, fail-closed)', async () => {
    const { c, r } = await overdueParticipant()
    // Starší pozastavení z doby před registrem období, jak ho založí migrace.
    await t.db.updateTable('integrations.clients').set({ status: 'suspended' }).where('id', '=', c.id).execute()
    await t.db.insertInto('integrations.client_suspensions').values({ client_id: c.id, suspended_at: new Date(Date.now() - 86_400_000), suspended_by: null, activated_at: null, activated_by: null, origin: 'unknown' }).execute()
    const client = (await send(auth.requester!, 'GET', `/v1/settings/integration-clients/${c.id}`)).json()
    expect(client).toMatchObject({ status: 'suspended', suspended_by: null })
    expect(client.suspended_at).not.toBeNull()
    expect(await participantOf(r.id, c.id)).toMatchObject({ suspended_by: [], suspended_by_unknown: true })
    for (const [who, id] of [[auth.approver!, APPROVER], [auth.requester!, REQUESTER]] as const) {
      const res = await send(who, 'POST', `/v1/privacy/erasure-requests/${r.id}/participants/${c.id}/waiver`, { key: randomUUID(), payload: { reason_code: 'no_copy_held' } })
      expect(res.statusCode).toBe(403)
      expect((await deniedAudit(r.id, id)).map((a) => a.reason)).toEqual(['suspender_unknown'])
    }
    // Znovuaktivace pozastavení ukončí a klient může výmaz potvrdit sám.
    await setStatus(auth.requester!, c.id, 'active')
    expect((await send(c.token, 'POST', `/v1/erasure-notices/${r.id}/confirmation`, { key: randomUUID(), payload: { counts: { subscribers: 0 } } })).statusCode).toBe(200)
  })

  it('migrace převezme starší pozastavení z auditu a pozastavení bez záznamu označí jako neznámé (ADR-257)', async () => {
    const sqlText = readFileSync(resolvePath(import.meta.dirname, '../migrations/integrations/0004_client_suspensions.sql'), 'utf8')
    const backfill = sqlText.slice(sqlText.indexOf('-- Starší pozastavení z auditu'))
    const x = await register()
    const y = await register()
    const z = await register()
    // x: pozastavil A, obnovil B, znovu pozastavil B. y: pozastavený mimo API bez auditu. z: aktivní, v auditu jen pozastavení.
    await setStatus(auth.approver!, x.id, 'suspended')
    await setStatus(auth.requester!, x.id, 'active')
    await setStatus(auth.requester!, x.id, 'suspended')
    await t.db.updateTable('integrations.clients').set({ status: 'suspended' }).where('id', '=', y.id).execute()
    await t.db.insertInto('platform.audit_events').values({ actor_type: 'user', actor_id: APPROVER, action: 'integration.client_suspended', entity_type: 'integration_client', entity_id: z.id, changed_fields: ['status'], occurred_at: new Date(), outcome: 'success', reason: null, correlation_id: null }).execute()
    const rows = await t.db
      .transaction()
      .execute(async (tx) => {
        await sql`DELETE FROM integrations.client_suspensions`.execute(tx)
        await sql.raw(backfill).execute(tx)
        const out = await tx.selectFrom('integrations.client_suspensions').select(['client_id', 'suspended_by', 'activated_by', 'origin', sql<boolean>`activated_at IS NULL`.as('open')]).where('client_id', 'in', [x.id, y.id, z.id]).orderBy('suspended_at').execute()
        throw Object.assign(new Error('rollback'), { out })
      })
      .catch((e: { out?: unknown }) => {
        if (!e.out) throw e
        return e.out as { client_id: string; suspended_by: string | null; activated_by: string | null; origin: string; open: boolean }[]
      })
    const of = (id: string) => rows.filter((r) => r.client_id === id).map(({ suspended_by, activated_by, origin, open }) => ({ suspended_by, activated_by, origin, open }))
    expect(of(x.id)).toEqual([
      { suspended_by: APPROVER, activated_by: REQUESTER, origin: 'audit', open: false },
      { suspended_by: REQUESTER, activated_by: null, origin: 'audit', open: true },
    ])
    expect(of(y.id)).toEqual([{ suspended_by: null, activated_by: null, origin: 'unknown', open: true }])
    // Konec neznámý, období se uzavře časem migrace, aby zůstalo v okně dřívějších účastí.
    expect(of(z.id)).toEqual([{ suspended_by: APPROVER, activated_by: null, origin: 'audit', open: false }])
    // Klienti se vrátí do aktivního stavu, aby nepřekáželi ostatním testům.
    await t.db.updateTable('integrations.clients').set({ status: 'active' }).where('id', '=', y.id).execute()
  })
})
