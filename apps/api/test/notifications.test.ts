import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PermissionService } from '../src/platform/permissions.js'
import { eventHandlersOf } from '../src/platform/erasure.js'
import type { EventEnvelope } from '../src/platform/events.js'
import { contract, createTestApp, modules, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const ADMIN1 = randomUUID()
const ADMIN2 = randomUUID()
const MANAGER = randomUUID()
const SALES = randomUUID()

describe.skipIf(!DATABASE_URL)('upozornění (ADR-122)', () => {
  let t: TestApp
  const auth: Record<string, string> = {}
  const req = (method: string, url: string, who: string, payload?: object, ifMatch?: string) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: auth[who]!, ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) },
      ...(payload ? { payload } : {}),
    })
  const inbox = async (who: string, query = '') => (await req('GET', `/v1/notifications${query}`, who)).json()

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    auth.admin1 = `Bearer ${await t.token(ADMIN1, ['admin'])}`
    auth.admin2 = `Bearer ${await t.token(ADMIN2, ['admin'])}`
    auth.manager = `Bearer ${await t.token(MANAGER, ['manager'])}`
    auth.sales = `Bearer ${await t.token(SALES, ['sales'])}`
    for (const who of ['admin1', 'admin2', 'manager', 'sales']) await req('GET', '/v1/users/me', who)
    // První přihlášení adminů a manažera zapíše získání citlivých oprávnění a admini o sobě navzájem dostanou upozornění
    // sensitive_access_granted (ADR-165). To ověřuje sensitive-access.test.ts, zde se doručí a smažou, aby testy začínaly prázdné.
    await t.deliver()
    await t.db.deleteFrom('notifications.notifications').where('kind', '=', 'sensitive_access_granted').execute()
  })
  afterAll(async () => {
    await t?.close()
  })

  it('žádost o citlivé oprávnění upozorní ostatní správce, ne žadatele, a přečtení se počítá', async () => {
    const sensitive = [...contract.permissions].find(([, d]) => d.sensitive && !d.roles.includes('sales'))![0]
    const sales = (await req('GET', '/v1/settings/roles', 'admin1')).json().items.find((r: { role: string }) => r.role === 'sales')
    const res = await req('PUT', '/v1/settings/roles/sales', 'admin1', { permissions: [...sales.permissions, sensitive], reason: 'pilot' }, `"${sales.version}"`)
    expect(res.statusCode).toBe(202)
    await t.deliver()
    await t.deliver()
    const own = await inbox('admin1')
    expect(own).toMatchObject({ items: [], unread_count: 0 })
    const other = await inbox('admin2')
    expect(other.unread_count).toBe(1)
    expect(other.items).toHaveLength(1)
    const n = other.items[0]
    expect(contract.validateSchema('Notification', n)).toEqual([])
    expect(n).toMatchObject({ kind: 'role_change_requested', entity_type: 'role_change', entity_id: res.json().id, details: { role: 'sales' }, read_at: null })
    // Cizí upozornění nikdo jiný neoznačí ani nevidí.
    expect((await req('POST', `/v1/notifications/${n.id}/read`, 'admin1')).statusCode).toBe(404)
    const read = await req('POST', `/v1/notifications/${n.id}/read`, 'admin2')
    expect(read.statusCode).toBe(200)
    const readAt = read.json().read_at
    expect(readAt).not.toBeNull()
    expect((await req('POST', `/v1/notifications/${n.id}/read`, 'admin2')).json().read_at).toBe(readAt)
    expect((await inbox('admin2', '?unread=true')).items).toEqual([])
  })

  it('lhůta bez řešitele upozorní správce podprocesů jednou i při opakovaném doručení', async () => {
    const handler = eventHandlersOf(modules).find((h) => h.name === 'notifications.notify')!
    const processId = randomUUID()
    const event: EventEnvelope = {
      event_id: randomUUID(),
      type: 'process.sla_breached',
      version: 1,
      occurred_at: new Date().toISOString(),
      producer: 'crm',
      aggregate_type: 'process',
      aggregate_id: processId,
      aggregate_version: 2,
      correlation_id: randomUUID(),
      causation_id: null,
      actor: { type: 'system', id: null },
      data: { process_id: processId, process_type: 'presales', stage_id: randomUUID(), level: null, due_at: '2026-12-01T09:00:00Z' },
    }
    const tools = { db: t.db, events: t.events, policies: t.policies, features: t.features, holders: new PermissionService(t.db, contract, 0) }
    await handler.handle(event, tools)
    await handler.handle(event, tools)
    const holders = await tools.holders.usersWith('crm:processes:manage')
    expect(holders).toContain(ADMIN1)
    expect(holders).not.toContain(SALES)
    const rows = await t.db.selectFrom('notifications.notifications').select(['recipient_id', 'kind']).where('entity_id', '=', processId).execute()
    expect(rows.map((r) => r.recipient_id).sort()).toEqual([...holders].sort())
    expect((await inbox('sales')).items).toEqual([])
    const all = await req('POST', '/v1/notifications/read-all', 'admin1')
    expect(all.json().updated).toBeGreaterThan(0)
    expect((await inbox('admin1')).unread_count).toBe(0)
  })
})
