import { randomBytes, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import { contract, createTestApp, type TestApp } from './helpers.js'
import { SecretBox } from '../src/platform/secret-box.js'
import { pinnedHttpsTransport as webhookTransport } from '@crm/outbound-gateway'
import { fakeResolver, webhookReceiver } from './webhook-receiver.js'

// Synchronizace integrace (ADR-234), aktivita se směrem a její odběr (ADR-236) a preferovaný jazyk komunikace (ADR-238).
function databaseUrl(): string {
  const url = process.env.TEST_DATABASE_URL
  if (!url) throw new Error('Testy synchronizace potřebují TEST_DATABASE_URL na Postgres 16')
  return url
}

const ADMIN = randomUUID()
const OWNER = randomUUID()
const OTHER = randomUUID()
const HOST = 'hooks.example.com'

describe('synchronizace integrací, aktivity a jazyk komunikace (ADR-234, ADR-236, ADR-238)', () => {
  let t: TestApp
  let receiver: Awaited<ReturnType<typeof webhookReceiver>>
  const auth: Record<string, string> = {}
  const resolve = fakeResolver({ [HOST]: ['93.184.215.14'] })
  let client: { id: string; token: string }

  const send = (authorization: string, method: string, url: string, opts: { payload?: object; ifMatch?: number } = {}) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization, ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}), ...(opts.ifMatch !== undefined ? { 'if-match': `"${opts.ifMatch}"` } : {}) },
      ...(opts.payload ? { payload: opts.payload } : {}),
    })
  const contact = async (payload: Record<string, unknown> = {}, by = auth.owner!) => {
    const res = await send(by, 'POST', '/v1/contacts', { payload: { last_name: `K${randomUUID().slice(0, 6)}`, owner_id: OWNER, ...payload } })
    expect(res.statusCode, res.body).toBe(201)
    return res.json() as { id: string; version: number; updated_at: string; preferred_locale: string | null }
  }

  beforeAll(async () => {
    receiver = await webhookReceiver([HOST])
    t = await createTestApp(databaseUrl(), {
      policies: { integration_quota_burst: 1000, integration_quota_per_minute: 6000, webhook_allowed_domains: [HOST], webhook_timeout_seconds: 2 },
      webhooks: { secretBox: new SecretBox([{ id: 'test1', key: randomBytes(32) }]), resolve, transport: webhookTransport({ resolve, dial: receiver.dial }), random: () => 0.5 },
    })
    auth.admin = await t.signIn(ADMIN, ['admin'])
    auth.owner = await t.signIn(OWNER, ['sales'])
    auth.other = await t.signIn(OTHER, ['sales'])
    const keycloak = `sync-${randomUUID().slice(0, 8)}`
    const res = await send(auth.admin, 'POST', '/v1/settings/integration-clients', {
      payload: { name: 'Marketing', keycloak_client_id: keycloak, permissions: ['crm:contacts:read', 'crm:leads:read', 'crm:activities:read', 'crm:webhooks:manage'], data_scope: 'own', owner_id: OWNER },
    })
    expect(res.statusCode, res.body).toBe(201)
    client = { id: res.json().id, token: `Bearer ${await t.token(randomUUID(), [], { azp: keycloak, client_id: keycloak })}` }
  })
  afterAll(async () => {
    await t?.close()
    await receiver?.close()
  })

  it('kontakty: updated_since s řazením updated_at a kurzorem projde všechny změny a změněný záznam vrátí znovu na konci', async () => {
    const since = new Date().toISOString()
    const created = [await contact(), await contact(), await contact()]
    // Kontakt jiného vlastníka je mimo rozsah klienta.
    await contact({ owner_id: OTHER }, auth.other!)
    const page1 = await send(client.token, 'GET', `/v1/contacts?updated_since=${encodeURIComponent(since)}&sort=updated_at&limit=2`)
    expect(page1.statusCode, page1.body).toBe(200)
    expect(page1.json().items.map((c: { id: string }) => c.id)).toEqual(created.slice(0, 2).map((c) => c.id))
    for (const c of page1.json().items) expect(contract.validateSchema('Contact', c)).toEqual([])
    // Změna prvního kontaktu během procházení: objeví se znovu za ostatními, nic se nevynechá.
    const first = created[0]!
    expect((await send(auth.owner!, 'PATCH', `/v1/contacts/${first.id}`, { ifMatch: first.version, payload: { phone: '+420601000001' } })).statusCode).toBe(200)
    const page2 = await send(client.token, 'GET', `/v1/contacts?updated_since=${encodeURIComponent(since)}&sort=updated_at&limit=2&cursor=${page1.json().next_cursor}`)
    expect(page2.statusCode, page2.body).toBe(200)
    expect(page2.json().items.map((c: { id: string }) => c.id)).toEqual([created[2]!.id, first.id])
    const updated = page2.json().items[1]
    expect(new Date(updated.updated_at).getTime()).toBeGreaterThan(new Date(first.updated_at).getTime())
    // Pozdější updated_since vrátí jen změněný kontakt.
    const later = await send(client.token, 'GET', `/v1/contacts?updated_since=${encodeURIComponent(updated.updated_at)}&sort=updated_at`)
    expect(later.json().items.map((c: { id: string }) => c.id)).toEqual([first.id])
    // Neplatný čas je 422, kurzor jiného řazení také.
    expect((await send(client.token, 'GET', '/v1/contacts?updated_since=vcera')).statusCode).toBe(422)
    expect((await send(client.token, 'GET', `/v1/contacts?sort=-created_at&cursor=${page1.json().next_cursor}`)).statusCode).toBe(422)
  })

  it('leady: updated_since a řazení updated_at, konverze předá jazyk komunikace kontaktu', async () => {
    const since = new Date().toISOString()
    const lead = await send(auth.owner!, 'POST', '/v1/leads', { payload: { last_name: 'Malá', company_name: `Firma ${randomUUID()}`, source: 'web', owner_id: OWNER, preferred_locale: 'en-GB' } })
    expect(lead.statusCode, lead.body).toBe(201)
    const l = lead.json().lead
    expect(l.preferred_locale).toBe('en-GB')
    expect(contract.validateSchema('Lead', l)).toEqual([])
    const list = await send(client.token, 'GET', `/v1/leads?updated_since=${encodeURIComponent(since)}&sort=-updated_at`)
    expect(list.statusCode, list.body).toBe(200)
    expect(list.json().items.map((x: { id: string }) => x.id)).toEqual([l.id])
    await send(auth.owner!, 'POST', `/v1/leads/${l.id}/status`, { ifMatch: 1, payload: { status: 'qualified' } })
    const conv = await send(auth.owner!, 'POST', `/v1/leads/${l.id}/convert`, { ifMatch: 2, payload: { create_deal: false } })
    expect(conv.statusCode, conv.body).toBe(200)
    const c = (await send(auth.owner!, 'GET', `/v1/contacts/${conv.json().contact_id}`)).json()
    expect(c.preferred_locale).toBe('en-GB')
  })

  it('jazyk komunikace kontaktu je kód BCP 47 nezávislý na jazycích UI, null ho vymaže', async () => {
    const c = await contact({ preferred_locale: 'de' })
    expect(c.preferred_locale).toBe('de')
    expect((await send(auth.owner!, 'POST', '/v1/contacts', { payload: { last_name: 'X', owner_id: OWNER, preferred_locale: 'DE-de' } })).statusCode).toBe(422)
    const cleared = await send(auth.owner!, 'PATCH', `/v1/contacts/${c.id}`, { ifMatch: c.version, payload: { preferred_locale: null } })
    expect(cleared.statusCode, cleared.body).toBe(200)
    expect(cleared.json().preferred_locale).toBeNull()
  })

  it('aktivita se směrem: odběr activity.created v rozsahu autora, čtení jedné aktivity a poznámka bez směru', async () => {
    const path = `/a/${randomUUID().slice(0, 8)}`
    const sub = await send(client.token, 'POST', '/v1/webhook-subscriptions', { payload: { url: `https://${HOST}${path}`, event_types: ['activity.created'] } })
    expect(sub.statusCode, sub.body).toBe(201)
    const c = await contact()
    const call = await send(auth.owner!, 'POST', '/v1/activities', { payload: { kind: 'call', occurred_at: new Date().toISOString(), contact_id: c.id, direction: 'inbound', subject: 'Zpětné volání' } })
    expect(call.statusCode, call.body).toBe(201)
    expect(call.json().direction).toBe('inbound')
    expect(contract.validateSchema('Activity', call.json())).toEqual([])
    const note = await send(auth.owner!, 'POST', '/v1/activities', { payload: { kind: 'note', occurred_at: new Date().toISOString(), contact_id: c.id, direction: 'outbound' } })
    expect(note.statusCode).toBe(422)
    expect(note.json().errors[0].field).toBe('direction')
    // Aktivita jiného autora je mimo rozsah klienta.
    const foreign = await contact({ owner_id: OTHER }, auth.other!)
    const otherCall = await send(auth.other!, 'POST', '/v1/activities', { payload: { kind: 'call', occurred_at: new Date().toISOString(), contact_id: foreign.id, direction: 'outbound' } })
    expect(otherCall.statusCode).toBe(201)

    await t.deliver()
    await sql`UPDATE webhooks.deliveries SET next_attempt_at = now() WHERE status IN ('pending', 'retrying')`.execute(t.db)
    await t.scheduler.run('webhooks.deliver')
    const got = receiver.received.filter((r) => r.path === path).map((r) => JSON.parse(r.body))
    expect(got).toHaveLength(1)
    expect(got[0]).toMatchObject({ type: 'activity.created', data: { record_type: 'activity', record_id: call.json().id } })
    expect(JSON.stringify(got[0])).not.toContain('Zpětné volání')
    const skipped = await t.db.selectFrom('webhooks.deliveries').select(['aggregate_id', 'skip_reason']).where('subscription_id', '=', sub.json().id).where('status', '=', 'skipped').execute()
    expect(skipped).toEqual([{ aggregate_id: otherCall.json().id, skip_reason: 'out_of_scope' }])

    const read = await send(client.token, 'GET', `/v1/activities/${call.json().id}`)
    expect(read.statusCode, read.body).toBe(200)
    expect(read.json()).toMatchObject({ id: call.json().id, kind: 'call', direction: 'inbound', contact_id: c.id })
    expect((await send(client.token, 'GET', `/v1/activities/${otherCall.json().id}`)).statusCode).toBe(404)
    expect((await send(client.token, 'GET', `/v1/activities/${randomUUID()}`)).statusCode).toBe(404)
    const event = await t.db.selectFrom('platform.outbox').select('data').where('aggregate_id', '=', call.json().id).where('type', '=', 'activity.created').executeTakeFirstOrThrow()
    expect((event.data as { direction: string }).direction).toBe('inbound')
  })
})
