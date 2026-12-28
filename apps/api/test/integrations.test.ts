import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { contract, createTestApp, DEFAULT_LEGAL_ENTITY, type TestApp } from './helpers.js'

// Veřejné API pro integrační klienty (ADR-214 až ADR-216). Klient se přihlašuje tokenem s grantem client credentials,
// v testu je to token s azp klienta a nárokem client_id účtu služby, jak ho vydá Keycloak.
function databaseUrl(): string {
  const url = process.env.TEST_DATABASE_URL
  if (!url) throw new Error('Testy integrací potřebují TEST_DATABASE_URL na Postgres 16')
  return url
}

const ADMIN = randomUUID()
const ADMIN2 = randomUUID()
const OWNER = randomUUID()
const OTHER = randomUUID()

describe('integrační klienti a veřejné API (ADR-214 až ADR-216)', () => {
  let t: TestApp
  const auth: Record<string, string> = {}

  const send = (authorization: string, method: string, url: string, opts: { payload?: object; key?: string; ifMatch?: string | number } = {}) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization, ...(opts.key ? { 'idempotency-key': opts.key } : {}), ...(opts.ifMatch !== undefined ? { 'if-match': `"${opts.ifMatch}"` } : {}) },
      ...(opts.payload ? { payload: opts.payload } : {}),
    })

  // Token účtu služby klienta: sub účtu služby, azp a client_id klienta v Keycloaku, realm role se ignorují.
  const clientToken = async (keycloakClientId: string, sub: string, roles: ('admin' | 'sales')[] = []) =>
    `Bearer ${await t.token(sub, roles, { azp: keycloakClientId, client_id: keycloakClientId })}`

  const register = async (over: Record<string, unknown> = {}) => {
    const keycloak = `int-${randomUUID().slice(0, 8)}`
    const res = await send(auth.admin!, 'POST', '/v1/settings/integration-clients', {
      key: randomUUID(),
      payload: { name: `Integrace ${keycloak}`, keycloak_client_id: keycloak, permissions: ['crm:accounts:read', 'crm:accounts:write', 'crm:contacts:read'], data_scope: 'own', owner_id: OWNER, ...over },
    })
    expect(res.statusCode, res.body).toBe(201)
    return { ...res.json(), keycloak, sub: randomUUID() } as { id: string; version: number; keycloak: string; sub: string }
  }

  const audit = async (action: string) =>
    t.db.selectFrom('platform.audit_events').selectAll().where('action', '=', action).orderBy('occurred_at', 'desc').execute()

  beforeAll(async () => {
    t = await createTestApp(databaseUrl(), { policies: { integration_quota_burst: 1000, integration_quota_per_minute: 6000 } })
    auth.admin = await t.signIn(ADMIN, ['admin'])
    auth.admin2 = await t.signIn(ADMIN2, ['admin'])
    auth.owner = await t.signIn(OWNER, ['sales'])
    auth.other = await t.signIn(OTHER, ['sales'])
    auth.sales = auth.owner
  })
  afterAll(async () => t?.close())

  it('registr klientů: jen necitlivá oprávnění operací pro integrace, aktivní vlastník a jedinečný client_id', async () => {
    const list = await send(auth.admin!, 'GET', '/v1/settings/integration-clients')
    expect(list.statusCode).toBe(200)
    const assignable: string[] = list.json().assignable_permissions
    expect(assignable).toContain('crm:accounts:read')
    expect(assignable).toContain('crm:webhooks:manage')
    expect(assignable).not.toContain('crm:integrations:manage')
    expect(assignable).not.toContain('crm:settings:admin')
    expect(assignable).not.toContain('crm:leads:reopen')

    const bad = await send(auth.admin!, 'POST', '/v1/settings/integration-clients', {
      key: randomUUID(),
      payload: { name: 'X', keycloak_client_id: 'x-bad', permissions: ['crm:accounts:read', 'crm:products:cost', 'crm:settings:fields'], data_scope: 'all', owner_id: OWNER },
    })
    expect(bad.statusCode).toBe(422)
    expect(bad.json().errors[0].field).toBe('permissions')
    expect(bad.json().errors[0].message).toContain('crm:products:cost')

    const c = await register()
    expect(c).toMatchObject({ status: 'active', legal_entity_id: DEFAULT_LEGAL_ENTITY, service_account_bound: false, owner_id: OWNER })
    const dup = await send(auth.admin!, 'POST', '/v1/settings/integration-clients', { key: randomUUID(), payload: { name: 'Y', keycloak_client_id: c.keycloak, permissions: [], data_scope: 'own', owner_id: OWNER } })
    expect(dup.statusCode).toBe(409)
    const ghost = await send(auth.admin!, 'POST', '/v1/settings/integration-clients', { key: randomUUID(), payload: { name: 'Y', keycloak_client_id: 'ghost-owner', permissions: [], data_scope: 'own', owner_id: randomUUID() } })
    expect(ghost.statusCode).toBe(422)
    // Bez citlivého crm:integrations:manage registr nejde číst ani měnit, odmítnutí je v auditu.
    expect((await send(auth.sales!, 'GET', '/v1/settings/integration-clients')).statusCode).toBe(403)
    expect((await audit('permission.denied')).some((a) => a.entity_id === 'listIntegrationClients' && a.actor_id === OWNER)).toBe(true)
    expect((await audit('integration.client_created')).some((a) => a.entity_id === c.id && a.actor_type === 'user')).toBe(true)
  })

  it('klient se přihlásí tokenem účtu služby, role v tokenu nic nedají a aktérem auditu a událostí je client', async () => {
    const c = await register()
    const token = await clientToken(c.keycloak, c.sub, ['admin'])
    const me = await send(token, 'GET', '/v1/integration-clients/me')
    expect(me.statusCode, me.body).toBe(200)
    expect(me.json()).toMatchObject({ id: c.id, permissions: ['crm:accounts:read', 'crm:accounts:write', 'crm:contacts:read'], data_scope: 'own', quota: { burst: 1000, per_minute: 6000, daily_limit: 100000 } })
    // Uživatel klientem není.
    expect((await send(auth.owner!, 'GET', '/v1/integration-clients/me')).statusCode).toBe(404)

    const created = await send(token, 'POST', '/v1/accounts', { key: randomUUID(), payload: { name: `Firma z integrace ${randomUUID()}`, owner_id: OWNER } })
    expect(created.statusCode, created.body).toBe(201)
    const id = created.json().id
    const auditRow = await t.db.selectFrom('platform.audit_events').selectAll().where('entity_id', '=', id).where('action', '=', 'account.created').executeTakeFirstOrThrow()
    expect(auditRow).toMatchObject({ actor_type: 'client', actor_id: c.id })
    const event = await t.db.selectFrom('platform.outbox').select(['actor']).where('aggregate_id', '=', id).where('type', '=', 'account.created').executeTakeFirstOrThrow()
    expect(event.actor).toEqual({ type: 'client', id: c.id })
    // Admin role z tokenu klientovi nepatří.
    expect((await send(token, 'POST', '/v1/leads', { key: randomUUID(), payload: { last_name: 'X', owner_id: OWNER } })).statusCode).toBe(403)
    // Klient je svázaný s účtem služby, jiný sub se stejným client_id je odmítnutý s 401 a auditem.
    const bound = await send(auth.admin!, 'GET', `/v1/settings/integration-clients/${c.id}`)
    expect(bound.json().service_account_bound).toBe(true)
    expect(bound.json().last_used_at).not.toBeNull()
    const impostor = await send(await clientToken(c.keycloak, randomUUID()), 'GET', '/v1/accounts')
    expect(impostor.statusCode).toBe(401)
    expect((await audit('auth.client_rejected')).some((a) => a.actor_id === c.id && a.reason === 'subject_mismatch')).toBe(true)
  })

  it('neznámý klient s nárokem client_id vrací 401 s auditem bez id', async () => {
    const res = await send(`Bearer ${await t.token(randomUUID(), ['admin'], { azp: 'neregistrovany', client_id: 'neregistrovany' })}`, 'GET', '/v1/accounts')
    expect(res.statusCode).toBe(401)
    const rows = await audit('auth.client_rejected')
    expect(rows.some((a) => a.reason === 'unknown_client' && a.actor_type === 'client' && a.actor_id === null && a.entity_id === 'listAccounts')).toBe(true)
  })

  it('klient smí jen operace s x-integration-access, jinak 403 i s oprávněním a s auditem', async () => {
    const c = await register({ permissions: ['crm:accounts:read', 'crm:accounts:write', 'crm:leads:read', 'crm:leads:write', 'crm:users:read'] })
    const token = await clientToken(c.keycloak, c.sub)
    expect((await send(token, 'GET', '/v1/leads')).statusCode).toBe(200)
    expect((await send(token, 'GET', '/v1/users')).statusCode).toBe(200)
    // Konverze leadu, nastavení, výmaz a audit nejsou operace pro integrace.
    for (const [method, url] of [
      ['POST', `/v1/leads/${randomUUID()}/convert`],
      ['GET', '/v1/settings/policies'],
      ['GET', '/v1/privacy/erasure-requests'],
      ['GET', '/v1/audit'],
      ['GET', '/v1/settings/integration-clients'],
      ['GET', '/v1/reports'],
    ] as const) {
      const res = await send(token, method, url, method === 'POST' ? { key: randomUUID(), payload: {} } : {})
      expect(res.statusCode, `${method} ${url}`).toBe(403)
      expect(res.json().type).toMatch(/integration-operation-forbidden|forbidden$/)
    }
    const denied = await t.db.selectFrom('platform.audit_events').selectAll().where('actor_id', '=', c.id).where('action', '=', 'permission.denied').execute()
    expect(denied.map((d) => d.reason)).toContain('operation_not_integration')
    expect(denied.every((d) => d.actor_type === 'client')).toBe(true)
  })

  it('klient čte číselníky důvodů mimo nastavení, diskvalifikuje lead a uzavře obchod jako prohraný s důvodem (ADR-220)', async () => {
    const c = await register({ permissions: ['crm:accounts:write', 'crm:leads:read', 'crm:leads:write', 'crm:deals:read', 'crm:deals:write'] })
    const token = await clientToken(c.keycloak, c.sub)
    const codes = await send(token, 'GET', '/v1/reason-codes?list=deal_loss')
    expect(codes.statusCode, codes.body).toBe(200)
    expect(contract.validateSchema('ReasonCodeOptionList', codes.json())).toEqual([])
    expect(codes.json().items.map((i: { code: string }) => i.code)).toEqual(['cancelled', 'out_sold', 'price', 'no_decision'])
    expect(Object.keys(codes.json().items[0]).sort()).toEqual(['active', 'code', 'label', 'label_translations', 'list', 'order'])
    const leadCodes = (await send(token, 'GET', '/v1/reason-codes?list=lead_disqualification')).json().items
    expect(leadCodes.every((i: { list: string; active: boolean }) => i.list === 'lead_disqualification' && i.active)).toBe(true)
    // Správa číselníků pod /v1/settings zůstává integracím zavřená.
    const settings = await send(token, 'GET', '/v1/settings/reason-codes')
    expect(settings.statusCode).toBe(403)
    expect(settings.json().type).toMatch(/integration-operation-forbidden$/)

    const lead = await send(token, 'POST', '/v1/leads', { key: randomUUID(), payload: { last_name: `Z integrace ${randomUUID()}`, source: 'web', owner_id: OWNER } })
    expect(lead.statusCode, lead.body).toBe(201)
    const leadId = lead.json().lead.id
    const noReason = await send(token, 'POST', `/v1/leads/${leadId}/status`, { key: randomUUID(), ifMatch: 1, payload: { status: 'disqualified' } })
    expect(noReason.statusCode).toBe(422)
    const disq = await send(token, 'POST', `/v1/leads/${leadId}/status`, { key: randomUUID(), ifMatch: 1, payload: { status: 'disqualified', reason_code: leadCodes[0].code } })
    expect(disq.statusCode, disq.body).toBe(200)
    expect(disq.json()).toMatchObject({ status: 'disqualified', disqualification_reason_code: leadCodes[0].code })

    const pipeline = await send(auth.admin!, 'POST', '/v1/pipelines', {
      key: randomUUID(),
      payload: {
        name: `Integrace ${randomUUID()}`,
        stages: [
          { name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10 },
          { name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 20, is_won: true },
          { name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 30, is_lost: true },
        ],
      },
    })
    expect(pipeline.statusCode, pipeline.body).toBe(201)
    const stages: { id: string; name: string }[] = pipeline.json().stages
    const stage = (name: string) => stages.find((s) => s.name === name)!.id
    const account = await send(token, 'POST', '/v1/accounts', { key: randomUUID(), payload: { name: `Firma ${randomUUID()}`, owner_id: OWNER } })
    expect(account.statusCode, account.body).toBe(201)
    const deal = await send(token, 'POST', '/v1/deals', {
      key: randomUUID(),
      payload: { name: `Obchod ${randomUUID()}`, account_id: account.json().id, pipeline_id: pipeline.json().id, stage_id: stage('Kvalifikace'), amount: { amount: '1000.00', currency: 'CZK' }, owner_id: OWNER },
    })
    expect(deal.statusCode, deal.body).toBe(201)
    const lost = await send(token, 'POST', `/v1/deals/${deal.json().id}/stage`, { key: randomUUID(), ifMatch: 1, payload: { stage_id: stage('Prohráno'), closed_at: '2026-12-28', loss_reason_code: 'price' } })
    expect(lost.statusCode, lost.body).toBe(200)
    expect(lost.json()).toMatchObject({ status: 'lost', loss_reason_code: 'price' })
    const history = await t.db.selectFrom('platform.audit_events').selectAll().where('entity_id', '=', deal.json().id).where('actor_id', '=', c.id).execute()
    expect(history.length).toBeGreaterThan(0)
    expect(history.every((a) => a.actor_type === 'client')).toBe(true)
  })

  it('rozsah dat klienta se počítá vůči vlastníkovi klienta', async () => {
    const mine = await send(auth.owner!, 'POST', '/v1/accounts', { key: randomUUID(), payload: { name: `Vlastníkova ${randomUUID()}`, owner_id: OWNER } })
    const theirs = await send(auth.other!, 'POST', '/v1/accounts', { key: randomUUID(), payload: { name: `Cizí ${randomUUID()}`, owner_id: OTHER } })
    const own = await register({ data_scope: 'own' })
    const all = await register({ data_scope: 'all' })
    const ownToken = await clientToken(own.keycloak, own.sub)
    expect((await send(ownToken, 'GET', `/v1/accounts/${mine.json().id}`)).statusCode).toBe(200)
    expect((await send(ownToken, 'GET', `/v1/accounts/${theirs.json().id}`)).statusCode).toBe(404)
    const listed = (await send(ownToken, 'GET', '/v1/accounts?limit=200')).json().items.map((a: { owner_id: string }) => a.owner_id)
    expect(new Set(listed)).toEqual(new Set([OWNER]))
    expect((await send(await clientToken(all.keycloak, all.sub), 'GET', `/v1/accounts/${theirs.json().id}`)).statusCode).toBe(200)
  })

  it('pozastavený klient a klient neaktivního vlastníka dostanou 403 s auditem, obnovení platí hned', async () => {
    const c = await register()
    const token = await clientToken(c.keycloak, c.sub)
    expect((await send(token, 'GET', '/v1/accounts')).statusCode).toBe(200)
    const current = (await send(auth.admin!, 'GET', `/v1/settings/integration-clients/${c.id}`)).json()
    const suspended = await send(auth.admin!, 'PATCH', `/v1/settings/integration-clients/${c.id}`, { payload: { status: 'suspended', reason: 'incident 42' }, ifMatch: current.version })
    expect(suspended.statusCode, suspended.body).toBe(200)
    const res = await send(token, 'GET', '/v1/accounts')
    expect(res.statusCode).toBe(403)
    expect(res.json().type).toMatch(/integration-client-suspended$/)
    expect((await audit('permission.denied')).some((a) => a.actor_id === c.id && a.reason === 'client_suspended' && a.actor_type === 'client')).toBe(true)
    expect((await audit('integration.client_suspended')).some((a) => a.entity_id === c.id && a.reason === 'incident 42')).toBe(true)
    await send(auth.admin!, 'PATCH', `/v1/settings/integration-clients/${c.id}`, { payload: { status: 'active' }, ifMatch: suspended.json().version })
    expect((await send(token, 'GET', '/v1/accounts')).statusCode).toBe(200)

    const owner = randomUUID()
    await t.signIn(owner, ['sales'])
    const c2 = await register({ owner_id: owner })
    await t.db.updateTable('platform.users').set({ active: false }).where('id', '=', owner).execute()
    const r2 = await send(await clientToken(c2.keycloak, c2.sub), 'GET', '/v1/accounts')
    expect(r2.statusCode).toBe(403)
    expect((await audit('permission.denied')).some((a) => a.actor_id === c2.id && a.reason === 'client_owner_inactive')).toBe(true)
  })

  it('kvóta klienta: vlastní bucket v poolu bulk, hlavičky RateLimit u každé odpovědi a 429 s Retry-After', async () => {
    const c = await register({ quota_burst: 5, quota_per_minute: 6 })
    const token = await clientToken(c.keycloak, c.sub)
    const first = await send(token, 'GET', '/v1/accounts')
    expect(first.statusCode).toBe(200)
    expect(first.headers['ratelimit-policy']).toBe('"integration";q=5;w=50')
    expect(first.headers.ratelimit).toMatch(/^"integration";a=4;w=\d+$/)
    let last = first
    for (let i = 0; i < 10 && last.statusCode !== 429; i++) last = await send(token, 'GET', '/v1/accounts')
    expect(last.statusCode).toBe(429)
    expect(Number(last.headers['retry-after'])).toBeGreaterThanOrEqual(1)
    expect(last.headers.ratelimit).toMatch(/^"integration";a=0;w=\d+$/)
    expect(last.headers['ratelimit-policy']).toBe('"integration";q=5;w=50')
    // Bucket klienta je oddělený od bucketu uživatele.
    expect((await send(auth.owner!, 'GET', '/v1/accounts')).statusCode).toBe(200)
    expect((await send(auth.owner!, 'GET', '/v1/accounts')).headers.ratelimit).toBeUndefined()
  })

  it('denní strop požadavků klienta a přehled spotřeby po dnech', async () => {
    const c = await register({ daily_limit: 100 })
    const token = await clientToken(c.keycloak, c.sub)
    // Spotřeba dnes těsně pod stropem, další požadavek projde a pak už ne.
    await t.db
      .insertInto('platform.quota_daily_usage')
      .values({ quota_key: 'in:integration_requests', subject: c.id, day: (await t.policies.today()) as never, count: '99' })
      .execute()
    expect((await send(token, 'GET', '/v1/accounts')).statusCode).toBe(200)
    const limited = await send(token, 'GET', '/v1/accounts')
    expect(limited.statusCode).toBe(429)
    expect((await audit('quota.daily_exceeded')).some((a) => a.actor_id === c.id && a.actor_type === 'client')).toBe(true)
    const usage = await send(auth.admin!, 'GET', `/v1/settings/integration-clients/${c.id}/usage?days=3`)
    expect(usage.statusCode).toBe(200)
    expect(usage.json().days).toHaveLength(3)
    expect(usage.json().days[0].requests).toBe(100)
    expect(usage.json().quota.daily_limit).toBe(100)
  })

  it('idempotence zápisu klienta platí pro klienta a operaci', async () => {
    const c = await register()
    const token = await clientToken(c.keycloak, c.sub)
    const key = randomUUID()
    const payload = { name: `Idempotentní ${randomUUID()}`, owner_id: OWNER }
    const a = await send(token, 'POST', '/v1/accounts', { key, payload })
    const b = await send(token, 'POST', '/v1/accounts', { key, payload })
    expect(a.statusCode).toBe(201)
    expect(b.statusCode).toBe(201)
    expect(b.headers['idempotent-replayed']).toBe('true')
    expect(b.json().id).toBe(a.json().id)
    expect((await send(token, 'POST', '/v1/accounts', { key, payload: { ...payload, name: 'Jiná' } })).statusCode).toBe(422)
    // Stejný klíč jiného aktéra je jiný klíč.
    expect((await send(auth.owner!, 'POST', '/v1/accounts', { key, payload })).statusCode).toBe(201)
  })

  it('kill switch modulu integrations odmítne klienty 503, uživatelé pracují dál', async () => {
    const c = await register()
    const token = await clientToken(c.keycloak, c.sub)
    const version = async (key: string) => (await send(auth.admin!, 'GET', '/v1/settings/features')).json().items.find((f: { key: string }) => f.key === key).version
    const set = async (key: string, enabled: boolean) => {
      const res = await send(auth.admin!, 'PUT', `/v1/settings/features/${key}`, { payload: { enabled, reason: 'test' }, ifMatch: await version(key) })
      expect(res.statusCode, res.body).toBe(200)
    }
    // Odběry webhooků závisí na integracích, proto se vypínají napřed a zapínají potom.
    await set('module.webhooks', false)
    await set('module.integrations', false)
    const res = await send(token, 'GET', '/v1/accounts')
    expect(res.statusCode).toBe(503)
    expect(res.json().type).toMatch(/module-disabled$/)
    expect((await send(auth.owner!, 'GET', '/v1/accounts')).statusCode).toBe(200)
    await set('module.integrations', true)
    await set('module.webhooks', true)
    expect((await send(token, 'GET', '/v1/accounts')).statusCode).toBe(200)
  })
})
