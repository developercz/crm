import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp } from './helpers.js'
import { dedupeModule } from '../src/modules/dedupe/index.js'
import type { EventEnvelope, HandlerTools } from '../src/platform/events.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const SALES = randomUUID()
const REQUESTER = randomUUID()
const APPROVER = randomUUID()

describe.skipIf(!DATABASE_URL)('deduplikace při zámku výmazu (ADR-89, ADR-95, ADR-98)', () => {
  let t: TestApp
  const auth: Record<string, string> = {}

  const req = (method: string, url: string, who: string, payload?: object, ifMatch?: string) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: auth[who]!, ...(method === 'POST' || method === 'PATCH' ? { 'idempotency-key': randomUUID() } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) },
      ...(payload ? { payload } : {}),
    })
  const contact = async (email: string, payload: object = {}) => {
    const res = await req('POST', '/v1/contacts', 'sales', { last_name: 'Zamčená', first_name: 'Jana', email, owner_id: SALES, ...payload })
    expect(res.statusCode).toBe(201)
    return res.json() as { id: string; version: number }
  }
  const lead = async (email: string) => {
    const res = await req('POST', '/v1/leads', 'sales', { last_name: 'Zamčený', email, source: 'web', owner_id: SALES })
    expect(res.statusCode).toBe(201)
    return res.json().lead as { id: string }
  }
  const request = async (subjectType: 'contact' | 'lead', subjectId: string) => {
    const res = await req('POST', '/v1/privacy/erasure-requests', 'requester', { subject_type: subjectType, subject_id: subjectId, reason_code: 'subject_request' })
    expect(res.statusCode).toBe(201)
    return res.json() as { id: string; version: number }
  }
  const decide = (r: { id: string; version: number }, decision: 'approve' | 'reject') =>
    req('POST', `/v1/privacy/erasure-requests/${r.id}/decision`, 'approver', decision === 'reject' ? { decision, comment: 'Subjekt není v CRM' } : { decision }, `"${r.version}"`)
  const withdraw = (r: { id: string; version: number }) => req('POST', `/v1/privacy/erasure-requests/${r.id}/withdraw`, 'requester', { reason_code: 'wrong_subject' }, `"${r.version}"`)
  const status = async (id: string) => (await req('GET', `/v1/privacy/erasure-requests/${id}`, 'approver')).json().status
  const candidates = (recordId: string, candidateId: string) => t.db.selectFrom('dedupe.candidates').selectAll().where('record_id', '=', recordId).where('candidate_id', '=', candidateId).execute()
  const deferred = (requestId: string) => t.db.selectFrom('dedupe.deferred_pairs').select(['entity_type', 'record_id', 'candidate_id']).where('request_id', '=', requestId).execute()
  const locks = (requestId: string) => t.db.selectFrom('dedupe.erasure_locks').select(['record_type', 'record_id']).where('request_id', '=', requestId).execute()
  const result = (requestId: string) => t.db.selectFrom('dedupe.erasure_results').select(['cause', 'discarded', 'processed']).where('request_id', '=', requestId).executeTakeFirst()
  const lockEvent = async (requestId: string, type: string) => {
    const row = await t.db.selectFrom('platform.outbox').selectAll().where('aggregate_id', '=', requestId).where('type', '=', type).executeTakeFirstOrThrow()
    return { ...row, occurred_at: new Date(row.occurred_at).toISOString() } as unknown as EventEnvelope
  }
  // Přímé volání odběratele deduplikace, aby test určil pořadí doručení, které relay nezaručuje.
  const handle = (name: string, event: EventEnvelope) => dedupeModule.eventHandlers!.find((h) => h.name === name)!.handle(event, { db: t.db } as HandlerTools)

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    auth.sales = `Bearer ${await t.token(SALES, ['sales'])}`
    auth.requester = `Bearer ${await t.token(REQUESTER, ['admin'])}`
    auth.approver = `Bearer ${await t.token(APPROVER, ['admin'])}`
    for (const who of ['sales', 'requester', 'approver']) await req('GET', '/v1/users/me', who)
  })
  afterAll(async () => {
    await t?.close()
  })

  it('během zámku shoda se zamčeným kontaktem nevytvoří kandidáta s příchozími údaji, po dokončeném výmazu zůstane jen počet', async () => {
    const email = `${randomUUID()}@x.cz`
    const locked = await contact(email)
    await t.deliver()
    const r = await request('contact', locked.id)
    await t.deliver()
    expect(await locks(r.id)).toEqual([{ record_type: 'contact', record_id: locked.id }])

    const incoming = await contact(email, { first_name: 'Příchozí' })
    await t.deliver()
    expect(await candidates(incoming.id, locked.id)).toEqual([])
    expect(await deferred(r.id)).toEqual([{ entity_type: 'contact', record_id: incoming.id, candidate_id: locked.id }])

    expect((await decide(r, 'approve')).statusCode).toBe(200)
    await t.deliver()
    expect(await status(r.id)).toBe('completed')
    expect(await deferred(r.id)).toEqual([])
    expect(await locks(r.id)).toEqual([])
    expect(await result(r.id)).toEqual({ cause: 'completed', discarded: 1, processed: 0 })
    const touching = await t.db
      .selectFrom('dedupe.candidates')
      .select('incoming')
      .where((eb) => eb.or([eb('record_id', '=', locked.id), eb('candidate_id', '=', locked.id)]))
      .execute()
    expect(touching.filter((c) => JSON.stringify(c.incoming) !== '{}')).toEqual([])
  })

  it('po zamítnutí vznikne kandidát odložené shody s aktuálním snímkem', async () => {
    const email = `${randomUUID()}@x.cz`
    const locked = await contact(email)
    await t.deliver()
    const r = await request('contact', locked.id)
    await t.deliver()
    const incoming = await contact(email, { first_name: 'Původní' })
    await t.deliver()
    expect(await deferred(r.id)).toHaveLength(1)
    // Příchozí záznam se během zámku změní, kandidát musí nést aktuální stav, ne stav při vzniku.
    expect((await req('PATCH', `/v1/contacts/${incoming.id}`, 'sales', { first_name: 'Aktuální' }, `"${incoming.version}"`)).statusCode).toBe(200)

    expect((await decide(r, 'reject')).statusCode).toBe(200)
    await t.deliver()
    const [c] = await candidates(incoming.id, locked.id)
    expect(c).toMatchObject({ entity_type: 'contact', status: 'open' })
    expect(c!.incoming).toMatchObject({ first_name: 'Aktuální', email })
    expect(await deferred(r.id)).toEqual([])
    expect(await result(r.id)).toEqual({ cause: 'rejected', discarded: 0, processed: 1 })
  })

  it('po stažení vznikne kandidát odložené shody leadu, sloučený záznam se přeskočí', async () => {
    const email = `${randomUUID()}@x.cz`
    const locked = await lead(email)
    await t.deliver()
    const r = await request('lead', locked.id)
    await t.deliver()
    const incoming = await lead(email)
    const merged = await lead(email)
    await t.deliver()
    expect(await deferred(r.id)).toHaveLength(2)
    // Druhý příchozí lead mezitím někdo sloučil, odložená shoda pro něj nevznikne.
    const survivor = await lead(`${randomUUID()}@x.cz`)
    await t.db.updateTable('leads.leads').set({ merged_into_id: survivor.id }).where('id', '=', merged.id).execute()

    expect((await withdraw(r)).statusCode).toBe(200)
    await t.deliver()
    expect(await candidates(incoming.id, locked.id)).toHaveLength(1)
    expect(await candidates(merged.id, locked.id)).toEqual([])
    expect(await result(r.id)).toEqual({ cause: 'withdrawn', discarded: 0, processed: 2 })
  })

  it('fáze 1 zapíše zámky, i když odběratel zámku neproběhl, a detekce po ní shodu odloží', async () => {
    const email = `${randomUUID()}@x.cz`
    const locked = await contact(email)
    await t.deliver()
    const r = await request('contact', locked.id)
    // Odběratel zámku skončil v dead letter frontě a zámek nezapsal.
    const acquired = await lockEvent(r.id, 'privacy.erasure_lock_acquired')
    await t.db.insertInto('platform.inbox').values({ handler: 'dedupe.erasure_lock_acquired', event_id: acquired.event_id, status: 'dead', attempts: 5, last_error: 'module_error', processed_at: null }).execute()
    expect((await decide(r, 'approve')).statusCode).toBe(200)
    // Nový kontakt vznikne po začátku fáze 1, jeho detekce se doručí až po ní.
    const incoming = await contact(email)
    await t.deliver()
    expect(await status(r.id)).toBe('completed')
    expect(await candidates(incoming.id, locked.id)).toEqual([])
    expect(await result(r.id)).toEqual({ cause: 'completed', discarded: 1, processed: 0 })
  })

  it('uvolnění zpracované dřív než zámek nezanechá zámek a opakované doručení nic nezdvojí', async () => {
    const email = `${randomUUID()}@x.cz`
    const locked = await contact(email)
    await t.deliver()
    const r = await request('contact', locked.id)
    const acquired = await lockEvent(r.id, 'privacy.erasure_lock_acquired')

    // Opakované doručení zámku zapíše zámek jednou.
    await handle('dedupe.erasure_lock_acquired', acquired)
    await handle('dedupe.erasure_lock_acquired', acquired)
    expect(await locks(r.id)).toHaveLength(1)
    const incoming = await contact(email)
    await t.deliver()
    expect(await deferred(r.id)).toHaveLength(1)

    expect((await decide(r, 'reject')).statusCode).toBe(200)
    const released = await lockEvent(r.id, 'privacy.erasure_lock_released')
    await handle('dedupe.erasure_lock_released', released)
    await handle('dedupe.erasure_lock_released', released)
    expect(await result(r.id)).toEqual({ cause: 'rejected', discarded: 0, processed: 1 })
    expect(await candidates(incoming.id, locked.id)).toHaveLength(1)

    // Zámek doručený až po uvolnění (i z relay) se nezapíše.
    await handle('dedupe.erasure_lock_acquired', acquired)
    await t.deliver()
    expect(await locks(r.id)).toEqual([])
    expect(await result(r.id)).toEqual({ cause: 'rejected', discarded: 0, processed: 1 })
    expect(await candidates(incoming.id, locked.id)).toHaveLength(1)
  })

  it('nový záznam zahrnutý do žádosti dřív, než proběhla jeho detekce, se odloží', async () => {
    const email = `${randomUUID()}@x.cz`
    const existing = await contact(email)
    await t.deliver()
    // Nový kontakt se do žádosti dostane dřív, než se doručí jeho detekce.
    const fresh = await contact(email)
    const r = await request('contact', fresh.id)
    await handle('dedupe.erasure_lock_acquired', await lockEvent(r.id, 'privacy.erasure_lock_acquired'))
    await t.deliver()
    expect(await candidates(fresh.id, existing.id)).toEqual([])
    expect(await deferred(r.id)).toEqual([{ entity_type: 'contact', record_id: fresh.id, candidate_id: existing.id }])
    expect((await withdraw(r)).statusCode).toBe(200)
    await t.deliver()
    expect(await candidates(fresh.id, existing.id)).toHaveLength(1)
  })
})
