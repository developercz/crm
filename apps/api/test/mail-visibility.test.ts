import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { recordSourceActivity } from '../src/modules/activities/index.js'
import { contract, createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const MANAGER = randomUUID()
const SUB = randomUUID()
const TEAM = randomUUID()

describe.skipIf(!DATABASE_URL)('náhled metadat e-mailů podřízených (ADR-42)', () => {
  let t: TestApp
  const auth: Record<string, string> = {}
  let contactId: string
  let emailId: string
  const req = (method: string, url: string, who: string, payload?: object, ifMatch?: string) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: auth[who]!, ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) },
      ...(payload ? { payload } : {}),
    })
  const set = (payload: object, ifMatch?: string) => req('POST', '/v1/settings/mail-visibility', 'admin', payload, ifMatch)
  const managerSees = async () => {
    const items = (await req('GET', `/v1/activities?contact_id=${contactId}`, 'manager')).json().items as { id: string; kind: string }[]
    return items.map((a) => a.kind).sort()
  }

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    auth.manager = `Bearer ${await t.token(MANAGER, ['manager'])}`
    auth.sub = `Bearer ${await t.token(SUB, ['sales'])}`
    auth.admin = `Bearer ${await t.token(randomUUID(), ['admin'])}`
    for (const who of ['manager', 'sub', 'admin']) await req('GET', '/v1/users/me', who)
    await t.db.insertInto('org.teams').values({ id: TEAM, name: 'Prodej', status: 'active', version: 1 } as never).execute()
    await req('POST', '/v1/org/assignments', 'admin', { user_id: MANAGER, team_id: TEAM, valid_from: '2020-01-01', reason: 'nástup' })
    await req('POST', '/v1/org/assignments', 'admin', { user_id: SUB, manager_id: MANAGER, team_id: TEAM, valid_from: '2020-01-01', reason: 'nástup' })
    contactId = (await req('POST', '/v1/contacts', 'sub', { last_name: 'Klient', owner_id: SUB })).json().id
    await req('POST', '/v1/activities', 'sub', { kind: 'call', occurred_at: '2026-12-01T09:00:00Z', contact_id: contactId })
    const written = await t.db.transaction().execute((tx) =>
      recordSourceActivity(
        tx,
        { kind: 'email', occurredAt: new Date('2026-12-01T10:00:00Z'), subject: 'Nabídka', contactId, actorId: SUB, sourceSystem: 'mail_m365', externalId: 'm-1' },
        { events: t.events, actor: { type: 'integration', id: null }, correlationId: 'test' },
      ),
    )
    if (written.result !== 'created') throw new Error('e-mail nevznikl')
    emailId = written.id
  })
  afterAll(async () => {
    await t?.close()
  })

  it('bez nastavení manažer e-maily podřízeného nevidí, podřízený své ano', async () => {
    expect(await managerSees()).toEqual(['call'])
    expect((await req('GET', `/v1/activities?contact_id=${contactId}`, 'sub')).json().items.map((a: { kind: string }) => a.kind).sort()).toEqual(['call', 'email'])
    expect((await req('GET', '/v1/settings/mail-visibility', 'admin')).json().items).toEqual([])
  })

  it('zapnutí pro firmu, tým má přednost, změna existujícího vyžaduje If-Match', async () => {
    expect((await set({ scope_type: 'company', scope_id: TEAM, manager_metadata_visible: true })).statusCode).toBe(422)
    expect((await set({ scope_type: 'team', scope_id: randomUUID(), manager_metadata_visible: true })).statusCode).toBe(422)
    expect((await req('POST', '/v1/settings/mail-visibility', 'manager', { scope_type: 'company', scope_id: null, manager_metadata_visible: true })).statusCode).toBe(403)

    const company = await set({ scope_type: 'company', scope_id: null, manager_metadata_visible: true, reason: 'stanovisko právníka' })
    expect(company.statusCode).toBe(200)
    expect(contract.validateSchema('MailVisibilitySetting', company.json())).toEqual([])
    expect(company.json()).toMatchObject({ manager_metadata_visible: true, version: 1 })
    expect(await managerSees()).toEqual(['call', 'email'])

    expect((await set({ scope_type: 'company', scope_id: null, manager_metadata_visible: false })).statusCode).toBe(428)
    expect((await set({ scope_type: 'company', scope_id: null, manager_metadata_visible: false }, '"5"')).statusCode).toBe(412)

    const team = await set({ scope_type: 'team', scope_id: TEAM, manager_metadata_visible: false })
    expect(team.statusCode).toBe(200)
    expect(await managerSees()).toEqual(['call'])

    const events = await t.db.selectFrom('platform.outbox').select(['aggregate_id', 'data']).where('type', '=', 'settings.mail_visibility_changed').execute()
    expect(events.map((e) => e.aggregate_id)).toEqual(['6f1c2a00-0000-4000-8000-000000000002', TEAM])
    const audit = await t.db.selectFrom('platform.audit_events').select('reason').where('action', '=', 'settings.mail_visibility_changed').orderBy('id').execute()
    expect(audit.map((a) => a.reason)).toEqual(['stanovisko právníka', null])
  })
})
