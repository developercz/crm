import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import { contract, createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL

describe.skipIf(!DATABASE_URL)('oprávnění rolí a schválení druhou osobou (ADR-56, ADR-62, ADR-76, ADR-78, ADR-90, ADR-101)', () => {
  let t: TestApp
  const auth: Record<string, string> = {}

  const req = (method: string, url: string, who: string, payload?: object, ifMatch?: string) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: auth[who]!, ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) },
      ...(payload ? { payload } : {}),
    })
  const role = async (name: string) => (await req('GET', '/v1/settings/roles', 'admin1')).json().items.find((r: { role: string }) => r.role === name)
  const put = async (name: string, permissions: string[], who = 'admin1') => {
    const current = await role(name)
    return req('PUT', `/v1/settings/roles/${name}`, who, { permissions, reason: 'úprava' }, `"${current.version}"`)
  }

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    auth.admin1 = `Bearer ${await t.token(randomUUID(), ['admin'])}`
    auth.admin2 = `Bearer ${await t.token(randomUUID(), ['admin'])}`
    auth.sales = `Bearer ${await t.token(randomUUID(), ['sales'])}`
  })
  afterAll(async () => {
    await t?.close()
  })

  it('výchozí stav podle katalogu a necitlivá změna se použije hned', async () => {
    const bi = await role('bi')
    expect(contract.validateSchema('RolePermissions', bi)).toEqual([])
    expect(bi).toMatchObject({ is_default: true, version: 1, pending_change_id: null })
    const res = await put('bi', [...bi.permissions, 'crm:tasks:read'])
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ is_default: false, version: 2 })
    const ev = await t.db.selectFrom('platform.outbox').select(['data', 'aggregate_id']).where('type', '=', 'settings.role_permissions_changed').executeTakeFirstOrThrow()
    expect(ev).toMatchObject({ aggregate_id: '6f1c2a00-0000-4000-8000-000000000015', data: { role: 'bi', added: ['crm:tasks:read'], removed: [], change_id: null } })
  })

  it('smíšená změna použije necitlivou část a citlivou pošle ke schválení druhou osobou', async () => {
    const sales = await role('sales')
    const res = await put('sales', [...sales.permissions, 'crm:audit:read', 'crm:deals:reopen'])
    expect(res.statusCode).toBe(202)
    const change = res.json()
    expect(contract.validateSchema('RolePermissionChange', change)).toEqual([])
    expect(change).toMatchObject({ role: 'sales', added: ['crm:audit:read'], removed: [], status: 'pending' })
    const after = await role('sales')
    expect(after.permissions).toContain('crm:deals:reopen')
    expect(after.permissions).not.toContain('crm:audit:read')
    expect(after.pending_change_id).toBe(change.id)
    expect(res.headers.etag).toBe(`"${after.version}"`)
    expect((await put('sales', [...after.permissions, 'crm:products:cost'])).statusCode).toBe(409)
    expect((await put('sales', [...after.permissions, 'crm:tasks:read'].filter((p, i, a) => a.indexOf(p) === i))).statusCode).toBe(200)
    expect((await req('POST', `/v1/settings/role-changes/${change.id}/decision`, 'admin1', { decision: 'approve' }, '"1"')).statusCode).toBe(403)
    const ok = await req('POST', `/v1/settings/role-changes/${change.id}/decision`, 'admin2', { decision: 'approve' }, '"1"')
    expect(ok.statusCode).toBe(200)
    expect(ok.json().status).toBe('approved')
    expect((await role('sales')).permissions).toContain('crm:audit:read')
    const types = (await t.db.selectFrom('platform.outbox').select('type').where('aggregate_id', '=', change.id).execute()).map((e) => e.type)
    expect(types).toEqual(['settings.role_change_requested', 'settings.role_change_decided'])
  })

  it('oprava uzavřeného obchodu a rozhodování duplicit jsou citlivá oprávnění (ADR-132)', async () => {
    expect(contract.permissions.get('crm:deals:close_edit')!.sensitive).toBe(true)
    expect(contract.permissions.get('crm:dedupe:decide')!.sensitive).toBe(true)
  })

  it('stažení žadatelem a vypršení po 7 dnech', async () => {
    const service = await role('service')
    const a = (await put('service', [...service.permissions, 'crm:products:cost'])).json()
    expect((await req('POST', `/v1/settings/role-changes/${a.id}/withdraw`, 'admin2', { reason: 'ne' }, '"1"')).statusCode).toBe(403)
    expect((await req('POST', `/v1/settings/role-changes/${a.id}/withdraw`, 'admin1', { reason: 'omyl' }, '"1"')).json().status).toBe('withdrawn')
    const b = (await put('service', [...service.permissions, 'crm:products:cost'])).json()
    await sql`UPDATE access.role_permission_changes SET expires_at = now() - interval '1 minute' WHERE id = ${b.id}::uuid`.execute(t.db)
    expect(await t.scheduler.run('access.role_change_expiry')).toBe(1)
    expect((await req('GET', `/v1/settings/role-changes/${b.id}`, 'admin1')).json().status).toBe('expired')
  })

  it('ochrana: admin si nesmí odebrat crm:settings:admin, neznámé oprávnění, role používaná pravidlem slev, jen admin', async () => {
    const admin = await role('admin')
    expect((await put('admin', admin.permissions.filter((p: string) => p !== 'crm:settings:admin'))).statusCode).toBe(422)
    expect((await put('readonly', ['crm:nic:neni'])).statusCode).toBe(422)
    await req('POST', '/v1/settings/discount-rules', 'admin1', { level: 1, active: true, min_discount_percent: 10, approver: { kind: 'role', role: 'manager' } })
    const manager = await role('manager')
    expect((await put('manager', manager.permissions.filter((p: string) => p !== 'crm:processes:write'))).statusCode).toBe(409)
    expect((await req('GET', '/v1/settings/roles', 'sales')).statusCode).toBe(403)
  })

  it('oprávnění jen pro integrační klienty role nedostane ani z uloženého řádku a přiřadit ho roli nejde (ADR-252)', async () => {
    const admin = await role('admin')
    expect(admin.permissions).not.toContain('crm:privacy:participate')
    const res = await put('admin', [...admin.permissions, 'crm:privacy:participate'])
    expect(res.statusCode).toBe(422)
    expect(res.json().errors).toEqual([{ field: 'permissions', message: expect.stringContaining('crm:privacy:participate') }])
    // Uložit vlastní oprávnění role admin jde, i s crm:i18n:translate (vzor názvu oprávnění s číslicí).
    expect((await put('admin', admin.permissions)).statusCode).toBe(200)
    // Řádek uložený dřív, než oprávnění dostalo x-client-only, roli oprávnění nedá.
    const before = await role('service')
    await t.db.insertInto('platform.role_permissions').values({ role: 'service', permissions: [...before.permissions, 'crm:privacy:participate'], version: before.version + 1, changed_by: null, changed_at: new Date() }).onConflict((oc) => oc.column('role').doUpdateSet({ permissions: [...before.permissions, 'crm:privacy:participate'], version: before.version + 1 })).execute()
    expect((await role('service')).permissions).not.toContain('crm:privacy:participate')
    const me = await t.app.inject({ method: 'GET', url: '/v1/users/me', headers: { authorization: `Bearer ${await t.token(randomUUID(), ['service'])}` } })
    expect(me.json().permissions).not.toContain('crm:privacy:participate')
    // Uživatel s rolí admin operace oznámení výmazu nesplní, dostane 403.
    expect((await req('GET', '/v1/erasure-notices', 'admin1')).statusCode).toBe(403)
  })
})
