import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { contract, createTestApp, type TestApp } from './helpers.js'
import { buildManagement } from '../src/platform/metrics.js'
import type { Role } from '../src/platform/auth.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL

// Nový držitel citlivého oprávnění (ADR-90): změna rolí v tokenu i schválené přidělení oprávnění roli zapíše audit,
// user.sensitive_access_changed a zvýší čítač pro alert CrmSensitiveAccessGranted. Metrika nemá štítky s uživatelem.
describe.skipIf(!DATABASE_URL)('nový držitel citlivého oprávnění (ADR-90)', () => {
  let t: TestApp
  const ADMIN_SENSITIVE = [...contract.permissions].filter(([, d]) => d.sensitive && d.roles.includes('admin')).map(([p]) => p).sort()
  const admin1 = randomUUID()
  const admin2 = randomUUID()
  const auth: Record<string, string> = {}

  const grantsMetric = async () => {
    const management = await buildManagement(t.db, t.metrics)
    try {
      const body = (await management.inject({ method: 'GET', url: '/metrics' })).body
      expect(body).toContain('# TYPE crm_sensitive_access_grants_total counter')
      const line = body.split('\n').find((l) => l.startsWith('crm_sensitive_access_grants_total'))
      expect(line).toMatch(/^crm_sensitive_access_grants_total \d+$/)
      return Number(line!.split(' ')[1])
    } finally {
      await management.close()
    }
  }
  const changes = (userId: string) =>
    t.db.selectFrom('platform.outbox').select(['data', 'actor', 'correlation_id', 'aggregate_version']).where('type', '=', 'user.sensitive_access_changed').where('aggregate_id', '=', userId).orderBy('aggregate_version').execute()
  const audits = (userId: string) =>
    t.db.selectFrom('platform.audit_events').select(['actor_type', 'actor_id', 'changed_fields', 'correlation_id']).where('action', '=', 'user.sensitive_access_changed').where('entity_id', '=', userId).orderBy('id').execute()
  const stored = async (userId: string) => (await t.db.selectFrom('platform.users').select(['sensitive_permissions', 'sensitive_grants']).where('id', '=', userId).executeTakeFirstOrThrow())
  const signIn = (sub: string, roles: Role[]) => t.signIn(sub, roles)
  const req = (method: string, url: string, who: string, payload?: object, ifMatch?: string) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: auth[who]!, ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) },
      ...(payload ? { payload } : {}),
    })
  const role = async (name: string) => (await req('GET', '/v1/settings/roles', 'admin1')).json().items.find((r: { role: string }) => r.role === name)

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    auth.admin1 = await signIn(admin1, ['admin'])
    auth.admin2 = await signIn(admin2, ['admin'])
  })
  afterAll(async () => {
    await t?.close()
  })

  it('první přihlášení držitele citlivých oprávnění zapíše audit, událost a čítač, opakované přihlášení v jiném podu ne', async () => {
    expect(ADMIN_SENSITIVE.length).toBeGreaterThan(0)
    expect(await grantsMetric()).toBe(2 * ADMIN_SENSITIVE.length)
    const [ev] = await changes(admin1)
    expect(ev).toMatchObject({ actor: { type: 'system', id: null }, data: { user_id: admin1, gained: ADMIN_SENSITIVE, lost: [] } })
    const [a] = await audits(admin1)
    expect(a).toMatchObject({ actor_type: 'system', actor_id: null, changed_fields: ADMIN_SENSITIVE, correlation_id: ev!.correlation_id })
    expect(await stored(admin1)).toEqual({ sensitive_permissions: ADMIN_SENSITIVE, sensitive_grants: String(ADMIN_SENSITIVE.length) })

    // Další pod nemá uživatele v paměti, porovná token s uloženým stavem a nic nového nezapíše.
    const pod = await t.instance()
    const res = await pod.app.inject({ method: 'GET', url: '/v1/users/me', headers: { authorization: `Bearer ${await t.token(admin1, ['admin'])}` } })
    expect(res.statusCode).toBe(200)
    expect(await changes(admin1)).toHaveLength(1)
    expect(await grantsMetric()).toBe(2 * ADMIN_SENSITIVE.length)
  })

  it('přidání a odebrání role v Keycloaku se zjistí z tokenu, čítač roste jen se získaným oprávněním', async () => {
    const user = randomUUID()
    await signIn(user, ['sales'])
    expect(await changes(user)).toHaveLength(0)
    expect(await stored(user)).toEqual({ sensitive_permissions: [], sensitive_grants: '0' })
    const base = await grantsMetric()

    await signIn(user, ['sales', 'admin'])
    let evs = await changes(user)
    expect(evs).toHaveLength(1)
    expect(evs[0]).toMatchObject({ actor: { type: 'system', id: null }, data: { gained: ADMIN_SENSITIVE, lost: [] } })
    expect(await grantsMetric()).toBe(base + ADMIN_SENSITIVE.length)

    await signIn(user, ['sales'])
    evs = await changes(user)
    expect(evs).toHaveLength(2)
    expect(evs[1]).toMatchObject({ data: { gained: [], lost: ADMIN_SENSITIVE } })
    expect(evs.map((e) => Number(e.aggregate_version))).toEqual([2, 3])
    expect(await grantsMetric()).toBe(base + ADMIN_SENSITIVE.length)
    expect(await stored(user)).toEqual({ sensitive_permissions: [], sensitive_grants: String(ADMIN_SENSITIVE.length) })
  })

  it('schválené přidělení citlivého oprávnění roli zapíše nového držitele hned a jeho další přihlášení nic nezdvojí', async () => {
    const bi = randomUUID()
    const bi2 = randomUUID()
    await signIn(bi, ['bi'])
    await signIn(bi2, ['bi'])
    const base = await grantsMetric()
    const bi3 = randomUUID()
    // Pod s dlouhou cache oprávnění bez posluchače změn drží stav rolí z doby před schválením (ADR-136).
    const stalePod = await t.instance({ cacheSeconds: 3600 })
    await stalePod.app.inject({ method: 'GET', url: '/v1/users/me', headers: { authorization: `Bearer ${await t.token(bi3, ['bi'])}` } })

    const current = await role('bi')
    const requested = await req('PUT', '/v1/settings/roles/bi', 'admin1', { permissions: [...current.permissions, 'crm:audit:read'], reason: 'audit pro BI' }, `"${current.version}"`)
    expect(requested.statusCode).toBe(202)
    // Žádost ještě nic nepřidělila.
    expect(await changes(bi)).toHaveLength(0)
    const decision = await req('POST', `/v1/settings/role-changes/${requested.json().id}/decision`, 'admin2', { decision: 'approve' }, '"1"')
    expect(decision.statusCode).toBe(200)

    const evs = await changes(bi)
    expect(evs).toHaveLength(1)
    expect(evs[0]).toMatchObject({ actor: { type: 'user', id: admin2 }, data: { user_id: bi, gained: ['crm:audit:read'], lost: [] } })
    const [a] = await audits(bi)
    expect(a).toMatchObject({ actor_type: 'user', actor_id: admin2, changed_fields: ['crm:audit:read'], correlation_id: evs[0]!.correlation_id })
    expect(await stored(bi)).toEqual({ sensitive_permissions: ['crm:audit:read'], sensitive_grants: '1' })
    expect(await changes(bi2)).toHaveLength(1)
    expect(await changes(bi3)).toHaveLength(1)
    // Admin role bi nemá, jeho stav se nemění.
    expect(await changes(admin1)).toHaveLength(1)
    expect(await grantsMetric()).toBe(base + 3)

    // Přihlášení v podu s novou cache ani v podu se starou cache nevyvolá další změnu ani falešnou ztrátu.
    await signIn(bi, ['bi'])
    const stale = await stalePod.app.inject({ method: 'GET', url: '/v1/users/me', headers: { authorization: `Bearer ${await t.token(bi2, ['bi'])}` } })
    expect(stale.statusCode).toBe(200)
    expect(await changes(bi)).toHaveLength(1)
    expect(await changes(bi2)).toHaveLength(1)
    expect(await stored(bi2)).toEqual({ sensitive_permissions: ['crm:audit:read'], sensitive_grants: '1' })
    expect(await grantsMetric()).toBe(base + 3)
  })

  it('necitlivá změna role nového držitele nevytvoří a odebrání citlivého oprávnění roli zapíše ztrátu bez nárůstu čítače', async () => {
    const bi = randomUUID()
    await signIn(bi, ['bi'])
    const before = (await changes(bi)).length
    const base = await grantsMetric()
    let current = await role('bi')
    const plain = await req('PUT', '/v1/settings/roles/bi', 'admin1', { permissions: [...current.permissions, 'crm:tasks:read'], reason: 'úkoly' }, `"${current.version}"`)
    expect(plain.statusCode).toBe(200)
    expect(await changes(bi)).toHaveLength(before)

    current = await role('bi')
    const requested = await req('PUT', '/v1/settings/roles/bi', 'admin1', { permissions: current.permissions.filter((p: string) => p !== 'crm:audit:read'), reason: 'bez auditu' }, `"${current.version}"`)
    expect(requested.statusCode).toBe(202)
    expect((await req('POST', `/v1/settings/role-changes/${requested.json().id}/decision`, 'admin2', { decision: 'approve' }, '"1"')).statusCode).toBe(200)
    const evs = await changes(bi)
    expect(evs).toHaveLength(before + 1)
    expect(evs.at(-1)).toMatchObject({ data: { gained: [], lost: ['crm:audit:read'] } })
    expect(await stored(bi)).toMatchObject({ sensitive_permissions: [] })
    expect(await grantsMetric()).toBe(base)
  })

  // Role legal dává přístup ke smlouvám všech kontrol ve frontě, proto nese citlivé crm:processes:queue (ADR-175).
  // Nový držitel role vyvolá stejný audit, událost, čítač pro alert a upozornění adminů jako ostatní citlivá oprávnění.
  it('nový držitel role legal získá citlivé crm:processes:queue s alertem a upozorněním adminů', async () => {
    expect(contract.permissions.get('crm:processes:queue')).toMatchObject({ sensitive: true, roles: ['admin', 'manager', 'legal'] })
    const lawyer = randomUUID()
    const base = await grantsMetric()
    await signIn(lawyer, ['legal'])
    const [ev] = await changes(lawyer)
    expect(ev).toMatchObject({ actor: { type: 'system', id: null }, data: { user_id: lawyer, gained: ['crm:processes:queue'], lost: [] } })
    expect((await audits(lawyer))[0]).toMatchObject({ changed_fields: ['crm:processes:queue'] })
    expect(await grantsMetric()).toBe(base + 1)
    await t.deliver()
    await t.deliver()
    const about = (recipient: string) =>
      t.db.selectFrom('notifications.notifications').select('id').where('recipient_id', '=', recipient).where('entity_id', '=', lawyer).where('kind', '=', 'sensitive_access_granted').execute()
    expect(await about(admin1)).toHaveLength(1)
    expect(await about(admin2)).toHaveLength(1)
  })

  // Vlastní role s oprávněním fronty je chráněná stejně: přidání i odebrání jde jen přes schválení druhou osobou (ADR-78).
  it('přidání crm:processes:queue roli vytvoří žádost pro druhou osobu a odebrání roli používané frontou vrací 409', async () => {
    const current = await role('service')
    const requested = await req('PUT', '/v1/settings/roles/service', 'admin1', { permissions: [...current.permissions, 'crm:processes:write', 'crm:processes:queue'], reason: 'fronta servisu' }, `"${current.version}"`)
    expect(requested.statusCode).toBe(202)
    expect(requested.json()).toMatchObject({ role: 'service', added: ['crm:processes:queue'], removed: [], status: 'pending' })
    // Necitlivé crm:processes:write platí hned, citlivé oprávnění fronty až po schválení.
    expect((await role('service')).permissions).toContain('crm:processes:write')
    expect((await role('service')).permissions).not.toContain('crm:processes:queue')
    expect((await req('POST', `/v1/settings/role-changes/${requested.json().id}/decision`, 'admin1', { decision: 'approve' }, '"1"')).statusCode).toBe(403)
    expect((await req('POST', `/v1/settings/role-changes/${requested.json().id}/withdraw`, 'admin1', { reason: 'jinak' }, '"1"')).statusCode).toBe(200)
    // Definice s frontou role legal. Oprávnění fronty roli nejde odebrat, dokud ji definice používá.
    const defs = (await req('GET', '/v1/process-definitions', 'admin1')).json().items as { id: string; type: string; version: number; name: string; attachable_to: string[]; stages: { assignee_role: string | null }[] }[]
    const presales = defs.find((d) => d.type === 'presales')!
    const stages = presales.stages.map((s, i) => ({ ...s, assignee_role: i === 0 ? 'legal' : s.assignee_role }))
    expect((await req('PUT', `/v1/process-definitions/${presales.id}`, 'admin1', { name: presales.name, attachable_to: presales.attachable_to, stages }, `"${presales.version}"`)).statusCode).toBe(200)
    const legal = await role('legal')
    const removal = await req('PUT', '/v1/settings/roles/legal', 'admin1', { permissions: legal.permissions.filter((p: string) => p !== 'crm:processes:queue'), reason: 'bez fronty' }, `"${legal.version}"`)
    expect(removal.statusCode).toBe(409)
    expect(removal.json().detail).toContain('crm:processes:queue')
  })

  // Upozornění adminů v aplikaci (ADR-165, doplňuje ADR-122). Modul upozornění odebírá user.sensitive_access_changed.
  it('získání citlivého oprávnění upozorní ostatní držitele crm:settings:admin bez osobních údajů, nového držitele ani ztrátu ne', async () => {
    const about = (recipient: string, userId: string) =>
      t.db.selectFrom('notifications.notifications').selectAll().where('recipient_id', '=', recipient).where('entity_id', '=', userId).where('kind', '=', 'sensitive_access_granted').execute()
    await t.deliver()
    // První přihlášení obou adminů v beforeAll: každý dostal upozornění o tom druhém, o sobě ne.
    expect(await about(admin1, admin2)).toHaveLength(1)
    expect(await about(admin2, admin1)).toHaveLength(1)
    expect(await about(admin1, admin1)).toHaveLength(0)

    const user = randomUUID()
    const userAuth = await signIn(user, ['sales'])
    await signIn(user, ['sales', 'admin'])
    await t.deliver()
    await t.deliver()
    expect(await about(admin1, user)).toHaveLength(1)
    expect(await about(admin2, user)).toHaveLength(1)
    // Nový držitel je sám adminem, o sobě upozornění nedostane.
    expect(await about(user, user)).toHaveLength(0)
    const list = (await t.app.inject({ method: 'GET', url: '/v1/notifications?unread=true', headers: { authorization: auth.admin1! } })).json()
    const n = list.items.find((i: { entity_id: string; kind: string }) => i.entity_id === user && i.kind === 'sensitive_access_granted')
    expect(contract.validateSchema('Notification', n)).toEqual([])
    expect(n).toMatchObject({ kind: 'sensitive_access_granted', entity_type: 'user', entity_id: user, details: {}, read_at: null })
    expect(Object.keys(n).sort()).toEqual(['created_at', 'details', 'entity_id', 'entity_type', 'id', 'kind', 'read_at'])

    // Ztráta oprávnění upozornění nevyvolá.
    await t.app.inject({ method: 'GET', url: '/v1/users/me', headers: { authorization: userAuth } })
    await signIn(user, ['sales'])
    await t.deliver()
    expect(await about(admin1, user)).toHaveLength(1)

    // Schválené přidělení oprávnění roli upozorní i schvalovatele, protože nový držitel je někdo jiný.
    const reader = randomUUID()
    await signIn(reader, ['readonly'])
    const current = await role('readonly')
    const requested = await req('PUT', '/v1/settings/roles/readonly', 'admin1', { permissions: [...current.permissions, 'crm:products:cost'], reason: 'ceny' }, `"${current.version}"`)
    expect(requested.statusCode).toBe(202)
    expect((await req('POST', `/v1/settings/role-changes/${requested.json().id}/decision`, 'admin2', { decision: 'approve' }, '"1"')).statusCode).toBe(200)
    await t.deliver()
    await t.deliver()
    expect(await about(admin1, reader)).toHaveLength(1)
    expect(await about(admin2, reader)).toHaveLength(1)
    expect(await about(reader, reader)).toHaveLength(0)
  })
})
