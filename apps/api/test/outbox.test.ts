import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import { OutboxRelay, type EventEnvelope, type ModuleHandler } from '../src/platform/events.js'
import { createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL

describe.skipIf(!DATABASE_URL)('outbox a inbox (ADR-36, ADR-61)', () => {
  let t: TestApp
  let token: string
  const owner = randomUUID()

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    token = `Bearer ${await t.token(randomUUID(), ['admin'])}`
    // Vlastník firmy musí být známý aktivní uživatel (ADR-138).
    await t.signIn(owner, ['sales'])
  })
  afterAll(async () => {
    await t?.close()
  })

  const createAccount = async () =>
    t.app.inject({
      method: 'POST',
      url: '/v1/accounts',
      headers: { authorization: token, 'idempotency-key': randomUUID() },
      payload: { name: `Firma ${randomUUID()}`, owner_id: owner },
    })

  // Odstup opakování se v testu zkrátí posunem leasu do minulosti.
  const expireLeases = () => sql`UPDATE platform.outbox SET lease_until = now() - interval '1 second' WHERE published_at IS NULL`.execute(t.db)

  it('doručí událost každému odběrateli jednou a označí ji jako publikovanou', async () => {
    const received: EventEnvelope[] = []
    const handler: ModuleHandler = { name: 'test.once', module: 'core', types: ['account.created'], handle: async (e) => void received.push(e) }
    await createAccount()
    const relay = new OutboxRelay(t.db, [handler], t.events, t.policies, t.features)
    while ((await relay.tick()) > 0) {}
    const count = received.length
    expect(count).toBeGreaterThan(0)
    await relay.tick()
    expect(received.length).toBe(count)
    const pending = await t.db.selectFrom('platform.outbox').select('event_id').where('published_at', 'is', null).execute()
    expect(pending).toEqual([])
  })

  it('selhání se opakuje a po vyčerpání pokusů skončí v dead letter', async () => {
    let calls = 0
    const failing: ModuleHandler = {
      module: 'core',
      name: 'test.failing',
      types: ['account.created'],
      handle: async () => {
        calls++
        throw new Error('selhání odběratele')
      },
    }
    const res = await createAccount()
    const relay = new OutboxRelay(t.db, [failing], t.events, t.policies, t.features, undefined, { batch: 100, leaseSeconds: 30, intervalMs: 1000, maxAttempts: 3 })
    for (let i = 0; i < 3; i++) {
      await expireLeases()
      await relay.tick()
    }
    const id = res.json().id
    const event = await t.db.selectFrom('platform.outbox').selectAll().where('aggregate_id', '=', id).executeTakeFirstOrThrow()
    const inbox = await t.db
      .selectFrom('platform.inbox')
      .selectAll()
      .where('handler', '=', 'test.failing')
      .where('event_id', '=', event.event_id)
      .executeTakeFirstOrThrow()
    expect(inbox.status).toBe('dead')
    expect(inbox.attempts).toBe(3)
    expect(event.published_at).not.toBeNull()
    expect(calls).toBeGreaterThanOrEqual(3)
  })
})
