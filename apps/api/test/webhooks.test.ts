import { randomBytes, randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import { createTestApp, type TestApp } from './helpers.js'
import { SecretBox } from '../src/platform/secret-box.js'
import { pinnedHttpsTransport as webhookTransport } from '@crm/outbound-gateway'
import { runReplayCommand } from '../src/platform/replay-command.js'
import { changeDeadDeliveries, listDeadDeliveries } from '../src/modules/webhooks/index.js'
import { PermissionService } from '../src/platform/permissions.js'
import { buildManagement, Metrics } from '../src/platform/metrics.js'
import { fakeResolver, verifyStandardWebhook, webhookReceiver } from './webhook-receiver.js'
import { contract } from './helpers.js'

// Odchozí webhooky (ADR-217 až ADR-219) proti lokálnímu HTTPS příjemci s testovací CA. Produkční transport ověří adresu
// z náhrady DNS a připojí se náhradou připojení k lokálnímu serveru, ochrana proti SSRF se tím neobchází.
function databaseUrl(): string {
  const url = process.env.TEST_DATABASE_URL
  if (!url) throw new Error('Testy webhooků potřebují TEST_DATABASE_URL na Postgres 16')
  return url
}

const ADMIN = randomUUID()
const OWNER = randomUUID()
const OTHER = randomUUID()
const PUBLIC_IP = '93.184.215.14'
const HOST = 'hooks.example.com'

describe('odchozí webhooky (ADR-217 až ADR-219)', () => {
  let t: TestApp
  let receiver: Awaited<ReturnType<typeof webhookReceiver>>
  let rebind = 0
  const metrics = new Metrics()
  const auth: Record<string, string> = {}
  const resolve = fakeResolver({
    [HOST]: [PUBLIC_IP],
    'a.partner.example.net': [PUBLIC_IP],
    'internal.partner.example.net': ['10.0.0.5'],
    'mixed.partner.example.net': [PUBLIC_IP, '169.254.169.254'],
    'meta.partner.example.net': ['fd00:ec2::254'],
    'mapped.partner.example.net': ['::ffff:127.0.0.1'],
    // DNS rebinding: při založení odběru veřejná adresa, při doručení interní.
    'rebind.partner.example.net': () => (rebind++ === 0 ? [PUBLIC_IP] : ['127.0.0.1']),
  })

  const send = (authorization: string, method: string, url: string, opts: { payload?: object; key?: string; ifMatch?: number } = {}) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization, ...(opts.key ? { 'idempotency-key': opts.key } : {}), ...(opts.ifMatch !== undefined ? { 'if-match': `"${opts.ifMatch}"` } : {}) },
      ...(opts.payload ? { payload: opts.payload } : {}),
    })

  type Client = { id: string; version: number; keycloak: string; token: string }
  const register = async (over: Record<string, unknown> = {}): Promise<Client> => {
    const keycloak = `wh-${randomUUID().slice(0, 8)}`
    const res = await send(auth.admin!, 'POST', '/v1/settings/integration-clients', {
      key: randomUUID(),
      payload: { name: `Webhooky ${keycloak}`, keycloak_client_id: keycloak, permissions: ['crm:accounts:read', 'crm:accounts:write', 'crm:webhooks:manage'], data_scope: 'own', owner_id: OWNER, ...over },
    })
    expect(res.statusCode, res.body).toBe(201)
    const sub = randomUUID()
    return { ...res.json(), keycloak, token: `Bearer ${await t.token(sub, [], { azp: keycloak, client_id: keycloak })}` }
  }
  // Každý odběr má vlastní cestu, aby test počítal jen požadavky svého odběru.
  const subscribe = async (c: Client, over: Record<string, unknown> = {}) => {
    const path = `/s/${randomUUID().slice(0, 8)}?token=abc`
    const res = await send(c.token, 'POST', '/v1/webhook-subscriptions', { key: randomUUID(), payload: { url: `https://${HOST}${path}`, event_types: ['account.created'], ...over } })
    expect(res.statusCode, res.body).toBe(201)
    return { ...res.json(), path } as { id: string; secret: string; version: number; path: string }
  }
  const got = (sub: { path: string }) => receiver.received.filter((r) => r.path === sub.path)
  const account = async (owner = OWNER, by = auth.owner!) => {
    const res = await send(by, 'POST', '/v1/accounts', { key: randomUUID(), payload: { name: `Firma ${randomUUID()}`, owner_id: owner } })
    expect(res.statusCode, res.body).toBe(201)
    return res.json().id as string
  }
  // Rozeslání z outboxu a jeden běh doručování. due posune všechna čekající doručení na teď.
  const run = async () => {
    await t.deliver()
    await sql`UPDATE webhooks.deliveries SET next_attempt_at = now() WHERE status IN ('pending', 'retrying')`.execute(t.db)
    return t.scheduler.run('webhooks.deliver')
  }
  const deliveriesOf = (subscriptionId: string) => t.db.selectFrom('webhooks.deliveries').selectAll().where('subscription_id', '=', subscriptionId).orderBy('created_at').execute()

  beforeAll(async () => {
    receiver = await webhookReceiver([HOST, 'a.partner.example.net', 'rebind.partner.example.net'])
    t = await createTestApp(databaseUrl(), {
      policies: {
        integration_quota_burst: 1000,
        integration_quota_per_minute: 6000,
        webhook_allowed_domains: [HOST, '*.partner.example.net'],
        webhook_max_attempts: 3,
        webhook_retry_base_seconds: 10,
        webhook_auto_suspend_hours: 1,
        webhook_timeout_seconds: 2,
      },
      webhooks: { secretBox: new SecretBox([{ id: 'test1', key: randomBytes(32) }]), resolve, transport: webhookTransport({ resolve, dial: receiver.dial }), random: () => 0.5, metrics },
    })
    auth.admin = await t.signIn(ADMIN, ['admin'])
    auth.owner = await t.signIn(OWNER, ['sales'])
    auth.other = await t.signIn(OTHER, ['sales'])
  })
  afterAll(async () => {
    await t?.close()
    await receiver?.close()
  })
  beforeEach(() => receiver.clear())
  // Odběry jednoho testu nedostávají události dalších testů.
  afterEach(async () => {
    await sql`UPDATE webhooks.subscriptions SET status = 'archived' WHERE status <> 'archived'`.execute(t.db)
  })

  it('založení odběru: tajemství jen jednou, šifrované v databázi, typy jen s oprávněním a z katalogu', async () => {
    const c = await register()
    const types = await send(c.token, 'GET', '/v1/webhook-event-types')
    expect(types.statusCode).toBe(200)
    expect(types.json().items).toContainEqual({ type: 'deal.stage_changed', version: 1, record_type: 'deal', permission: 'crm:deals:read' })
    const key = randomUUID()
    const payload = { url: `https://${HOST}/crm`, event_types: ['account.created', 'account.updated'] }
    const created = await send(c.token, 'POST', '/v1/webhook-subscriptions', { key, payload })
    expect(created.statusCode, created.body).toBe(201)
    const sub = created.json()
    expect(sub.secret).toMatch(/^whsec_/)
    expect(sub.client_id).toBe(c.id)
    const row = await t.db.selectFrom('webhooks.subscriptions').selectAll().where('id', '=', sub.id).executeTakeFirstOrThrow()
    expect(row.secret_ciphertext).not.toContain(sub.secret.slice(6, 20))
    expect(JSON.stringify(row)).not.toContain(sub.secret)
    // Čtení ani opakování se stejným klíčem tajemství nevrátí.
    expect((await send(c.token, 'GET', `/v1/webhook-subscriptions/${sub.id}`)).json().secret).toBeNull()
    const replay = await send(c.token, 'POST', '/v1/webhook-subscriptions', { key, payload })
    expect(replay.headers['idempotent-replayed']).toBe('true')
    expect(replay.json().secret).toBeNull()
    // Typ bez oprávnění klienta a neznámý typ vrací 422.
    const denied = await send(c.token, 'POST', '/v1/webhook-subscriptions', { key: randomUUID(), payload: { url: `https://${HOST}/x`, event_types: ['contact.created'] } })
    expect(denied.statusCode).toBe(422)
    expect(denied.json().errors[0].field).toBe('event_types')
    expect((await send(c.token, 'POST', '/v1/webhook-subscriptions', { key: randomUUID(), payload: { url: `https://${HOST}/x`, event_types: ['privacy.erasure_approved'] } })).statusCode).toBe(422)
    // Klient zakládá jen sobě a cizí odběr nevidí.
    const other = await register()
    expect((await send(other.token, 'GET', `/v1/webhook-subscriptions/${sub.id}`)).statusCode).toBe(404)
    expect((await send(other.token, 'POST', '/v1/webhook-subscriptions', { key: randomUUID(), payload: { ...payload, client_id: c.id } })).statusCode).toBe(422)
    expect((await send(other.token, 'GET', '/v1/webhook-subscriptions')).json().items).toEqual([])
    // Uživatel bez crm:integrations:manage odběry nespravuje, správce ano pro libovolného klienta.
    expect((await send(auth.owner!, 'GET', '/v1/webhook-subscriptions')).statusCode).toBe(403)
    const byAdmin = await send(auth.admin!, 'POST', '/v1/webhook-subscriptions', { key: randomUUID(), payload: { ...payload, client_id: c.id } })
    expect(byAdmin.statusCode).toBe(201)
    expect((await send(auth.admin!, 'GET', `/v1/webhook-subscriptions?client_id=${c.id}`)).json().items).toHaveLength(2)
    const audits = await t.db.selectFrom('platform.audit_events').selectAll().where('action', '=', 'webhooks.subscription_created').where('entity_id', '=', sub.id).execute()
    expect(audits[0]).toMatchObject({ actor_type: 'client', actor_id: c.id })
  })

  it('cílová adresa: allowlist domén, zákaz neveřejných adres i po překladu DNS a nesledované přesměrování', async () => {
    const c = await register()
    const code = async (url: string) => {
      const res = await send(c.token, 'POST', '/v1/webhook-subscriptions', { key: randomUUID(), payload: { url, event_types: ['account.created'] } })
      return res.statusCode === 201 ? 'ok' : `${res.statusCode} ${res.json().errors?.[0]?.field} ${res.json().errors?.[0]?.message}`
    }
    expect(await code('http://hooks.example.com/x')).toBe('422 url Adresa musí používat https')
    expect(await code('https://127.0.0.1/x')).toBe('422 url Adresa musí obsahovat doménu, ne IP adresu')
    expect(await code('https://169.254.169.254/latest/meta-data')).toBe('422 url Adresa musí obsahovat doménu, ne IP adresu')
    expect(await code('https://evil.example.org/x')).toBe('422 url Doména není mezi povolenými doménami webhooků')
    expect(await code('https://internal.partner.example.net/x')).toBe('422 url Doména vede na neveřejnou adresu')
    expect(await code('https://mixed.partner.example.net/x')).toBe('422 url Doména vede na neveřejnou adresu')
    expect(await code('https://meta.partner.example.net/x')).toBe('422 url Doména vede na neveřejnou adresu')
    expect(await code('https://mapped.partner.example.net/x')).toBe('422 url Doména vede na neveřejnou adresu')
    expect(await code('https://neexistuje.partner.example.net/x')).toBe('422 url Doménu se nepodařilo přeložit')
    expect(await code('https://hooks.example.com:8443/x')).toBe('422 url Adresa smí používat jen port 443')

    // DNS rebinding: při založení veřejná adresa, při doručení interní. Doručení se nespojí a skončí kódem blocked_address.
    const sub = await subscribe(c, { url: 'https://rebind.partner.example.net/x' })
    await account()
    await run()
    const [d] = await deliveriesOf(sub.id)
    expect(d).toMatchObject({ status: 'retrying', last_error_code: 'blocked_address', last_status_code: null })
    expect(receiver.received).toHaveLength(0)

    // Přesměrování se nesleduje, doručení selže s kódem redirect a cíl přesměrování nedostane nic.
    receiver.reply({ status: 302, headers: { location: 'https://169.254.169.254/latest' } })
    const sub2 = await subscribe(c, { url: 'https://a.partner.example.net/r' })
    await account()
    await run()
    const [d2] = await deliveriesOf(sub2.id)
    expect(d2).toMatchObject({ status: 'retrying', last_status_code: 302, last_error_code: 'redirect' })
    expect(receiver.received.map((r) => r.path)).toEqual(['/r'])

    // Doména odebraná z allowlistu po založení se při doručení nepoužije.
    await t.db.updateTable('webhooks.subscriptions').set({ url: 'https://jinde.example.org/x' }).where('id', '=', sub2.id).execute()
    await sql`UPDATE webhooks.deliveries SET next_attempt_at = now() WHERE subscription_id = ${sub2.id}`.execute(t.db)
    await t.scheduler.run('webhooks.deliver')
    expect((await deliveriesOf(sub2.id))[0]!.last_error_code).toBe('domain_not_allowed')
  })

  it('doručení: tenká událost bez osobních údajů, podpis ověřený referenční implementací a historie bez těla odpovědi', async () => {
    const c = await register()
    const sub = await subscribe(c)
    receiver.reply({ status: 204, body: 'tajná odpověď příjemce' })
    const id = await account()
    expect(await run()).toBeGreaterThanOrEqual(1)
    expect(got(sub)).toHaveLength(1)
    const req = got(sub)[0]!
    expect(req.path).toBe(sub.path)
    expect(req.headers['content-type']).toBe('application/json')
    expect(verifyStandardWebhook(sub.secret, req.headers, req.body)).toBe(true)
    const body = JSON.parse(req.body)
    expect(body).toMatchObject({ type: 'account.created', version: 1, data: { record_type: 'account', record_id: id } })
    expect(body.id).toBe(req.headers['webhook-id'])
    expect(Object.keys(body.data).sort()).toEqual(['event_id', 'record_id', 'record_type', 'record_version'])
    expect(req.body).not.toContain('Firma')
    const [d] = await deliveriesOf(sub.id)
    expect(d, JSON.stringify(d)).toMatchObject({ status: 'succeeded', attempts: 1, last_status_code: 204, last_error_code: null })
    const detail = await send(c.token, 'GET', `/v1/webhook-deliveries/${d!.id}`)
    expect(detail.json().attempt_log).toEqual([expect.objectContaining({ attempt: 1, status_code: 204, outcome: 'succeeded', error_code: null })])
    expect(detail.body).not.toContain('tajná odpověď')
    const list = await send(c.token, 'GET', `/v1/webhook-subscriptions/${sub.id}/deliveries?status=succeeded`)
    expect(list.json().items.map((x: { id: string }) => x.id)).toEqual([d!.id])
    // Opakované zpracování události v outboxu doručení nezdvojí.
    await t.deliver()
    expect(await deliveriesOf(sub.id)).toHaveLength(1)
  })

  it('doručení respektuje rozsah dat a oprávnění klienta v okamžiku doručení', async () => {
    const c = await register({ data_scope: 'own' })
    const sub = await subscribe(c)
    await account(OTHER, auth.other!)
    await run()
    expect(got(sub)).toHaveLength(0)
    expect((await deliveriesOf(sub.id))[0]).toMatchObject({ status: 'skipped', skip_reason: 'out_of_scope' })
    // Odebrané oprávnění ke čtení: další události se přeskočí, i když odběr trvá.
    const current = (await send(auth.admin!, 'GET', `/v1/settings/integration-clients/${c.id}`)).json()
    await send(auth.admin!, 'PATCH', `/v1/settings/integration-clients/${c.id}`, { payload: { permissions: ['crm:webhooks:manage'] }, ifMatch: current.version })
    await account()
    await run()
    const rows = await deliveriesOf(sub.id)
    expect(rows.map((r) => r.skip_reason)).toEqual(['out_of_scope', 'permission_missing'])
    expect(got(sub)).toHaveLength(0)
    // Rozšířený rozsah platí i pro čekající doručení vzniklá před změnou.
    const all = await register({ data_scope: 'all' })
    const s2 = await subscribe(all)
    await account(OTHER, auth.other!)
    await run()
    expect((await deliveriesOf(s2.id))[0]!.status).toBe('succeeded')
  })

  it('opakování s exponenciálním odstupem, dead letter po vyčerpání, ruční opakování a replay-cli s auditem', async () => {
    const c = await register()
    const sub = await subscribe(c)
    receiver.setFallback({ status: 500 })
    await account()
    await t.deliver()
    const before = Date.now()
    await t.scheduler.run('webhooks.deliver')
    let [d] = await deliveriesOf(sub.id)
    // Základ 10 s, první opakování 10 × 2^0 se složkou 0,5 = 7,5 s, zaokrouhleno na 8 s.
    expect(d).toMatchObject({ status: 'retrying', attempts: 1, last_status_code: 500, last_error_code: 'http_5xx' })
    const wait = new Date(d!.next_attempt_at!).getTime() - before
    expect(wait).toBeGreaterThan(6000)
    expect(wait).toBeLessThan(12000)
    // Bez posunu času se nic neopakuje.
    await t.scheduler.run('webhooks.deliver')
    expect((await deliveriesOf(sub.id))[0]!.attempts).toBe(1)
    await run()
    ;[d] = await deliveriesOf(sub.id)
    const second = new Date(d!.next_attempt_at!).getTime() - Date.now()
    expect(second).toBeGreaterThan(12000)
    await run()
    ;[d] = await deliveriesOf(sub.id)
    expect(d).toMatchObject({ status: 'dead', attempts: 3, next_attempt_at: null })

    const mgmt = await buildManagement(t.db, metrics, t.modules.flatMap((m) => m.gauges ?? []))
    const text = (await mgmt.inject({ method: 'GET', url: '/metrics' })).body
    expect(text).toMatch(/crm_webhook_deliveries_dead [1-9]/)
    expect(text).toContain('crm_webhook_attempts_total{result="http_5xx"}')
    await mgmt.close()

    // Ruční opakování jednoho doručení s auditem.
    receiver.setFallback({ status: 200 })
    const retried = await send(c.token, 'POST', `/v1/webhook-deliveries/${d!.id}/retry`, { key: randomUUID() })
    expect(retried.statusCode, retried.body).toBe(202)
    expect(retried.json()).toMatchObject({ status: 'pending', attempts: 0 })
    await t.scheduler.run('webhooks.deliver')
    expect((await deliveriesOf(sub.id))[0]!.status).toBe('succeeded')
    expect((await send(c.token, 'GET', `/v1/webhook-deliveries/${d!.id}`)).json().attempt_log.map((a: { attempt: number }) => a.attempt)).toEqual([1, 2, 3, 4])
    expect((await t.db.selectFrom('platform.audit_events').selectAll().where('action', '=', 'webhooks.delivery_retried').where('entity_id', '=', d!.id).execute())[0]!.actor_type).toBe('client')
    // Opakovat jde jen dead nebo doručené.
    receiver.setFallback({ status: 500 })
    await account()
    await t.deliver()
    const pending = (await deliveriesOf(sub.id))[1]!
    expect((await send(c.token, 'POST', `/v1/webhook-deliveries/${pending.id}/retry`, { key: randomUUID() })).statusCode).toBe(409)

    // Dead letter přes replay-cli s oprávněním operátora a auditem.
    await sql`UPDATE webhooks.deliveries SET status = 'dead', next_attempt_at = null WHERE id = ${pending.id}`.execute(t.db)
    expect((await listDeadDeliveries(t.db, sub.id)).map((x) => x.delivery_id)).toEqual([pending.id])
    const out: string[] = []
    const permissions = new PermissionService(t.db, contract, 0)
    const deps = { db: t.db, knownHandlers: new Set<string>(), roleHas: (r: string, p: string) => permissions.roleHas(r, p), out: (l: string) => void out.push(l), webhooks: { list: (s: string | undefined, l: number) => listDeadDeliveries(t.db, s, l), change: (cmd: 'replay' | 'close', sel: Parameters<typeof changeDeadDeliveries>[2], a: Parameters<typeof changeDeadDeliveries>[3]) => changeDeadDeliveries(t.db, cmd, sel, a) } }
    expect(await runReplayCommand(['webhook-replay', '--delivery', pending.id, '--actor', OWNER, '--reason', 'INC-1'], deps)).toBe(2)
    expect(await runReplayCommand(['webhook-list', '--subscription', sub.id], deps)).toBe(0)
    expect(out.some((l) => l.includes(pending.id))).toBe(true)
    expect(await runReplayCommand(['webhook-replay', '--delivery', pending.id, '--actor', ADMIN, '--reason', 'INC-1'], deps)).toBe(0)
    expect((await deliveriesOf(sub.id))[1]!.status).toBe('pending')
    const replayed = await t.db.selectFrom('platform.audit_events').selectAll().where('action', '=', 'webhooks.dead_letter_replayed').where('entity_id', '=', pending.id).execute()
    expect(replayed[0]).toMatchObject({ actor_id: ADMIN, reason: 'INC-1' })
    await sql`UPDATE webhooks.deliveries SET status = 'dead' WHERE id = ${pending.id}`.execute(t.db)
    expect(await runReplayCommand(['webhook-close', '--subscription', sub.id, '--all', '--actor', ADMIN, '--reason', 'INC-2'], deps)).toBe(0)
    expect((await deliveriesOf(sub.id))[1]!.status).toBe('closed')
    receiver.setFallback({ status: 200 })
  })

  it('trvalé selhávání odběr automaticky pozastaví a upozorní vlastníka klienta, 410 pozastaví hned', async () => {
    const c = await register()
    const sub = await subscribe(c)
    receiver.setFallback({ status: 503 })
    await account()
    await run()
    expect((await send(c.token, 'GET', `/v1/webhook-subscriptions/${sub.id}`)).json()).toMatchObject({ status: 'active' })
    // Selhává déle než webhook_auto_suspend_hours.
    await sql`UPDATE webhooks.subscriptions SET failing_since = now() - interval '2 hours' WHERE id = ${sub.id}`.execute(t.db)
    await run()
    const s = (await send(c.token, 'GET', `/v1/webhook-subscriptions/${sub.id}`)).json()
    expect(s).toMatchObject({ status: 'suspended', suspended_reason: 'failing' })
    await t.deliver()
    const notes = await send(auth.owner!, 'GET', '/v1/notifications')
    expect(notes.json().items).toContainEqual(expect.objectContaining({ kind: 'webhook_subscription_suspended', entity_type: 'webhook_subscription', entity_id: sub.id, details: { cause: 'failing' } }))
    // Pozastavený odběr nové události čekají bez pokusu.
    receiver.clear()
    await account()
    await run()
    expect(got(sub)).toHaveLength(0)
    // Obnovení vynuluje selhávání a čekající doručení odejdou.
    const resumed = await send(c.token, 'PATCH', `/v1/webhook-subscriptions/${sub.id}`, { payload: { status: 'active' }, ifMatch: s.version })
    expect(resumed.json()).toMatchObject({ status: 'active', suspended_reason: null, failing_since: null })
    await run()
    expect(got(sub).length).toBeGreaterThan(0)

    await sql`UPDATE webhooks.subscriptions SET status = 'archived' WHERE id = ${sub.id}`.execute(t.db)
    receiver.setFallback({ status: 410 })
    const sub2 = await subscribe(c)
    await account()
    await run()
    expect((await send(c.token, 'GET', `/v1/webhook-subscriptions/${sub2.id}`)).json()).toMatchObject({ status: 'suspended', suspended_reason: 'gone' })
    receiver.setFallback({ status: 200 })
  })

  it('rotace tajemství: nové jen jednou, po přechodnou dobu dva podpisy, potom jen nový', async () => {
    const c = await register()
    const sub = await subscribe(c)
    const rotated = await send(c.token, 'POST', `/v1/webhook-subscriptions/${sub.id}/secret-rotation`, { key: randomUUID(), ifMatch: sub.version })
    expect(rotated.statusCode, rotated.body).toBe(200)
    const next = rotated.json()
    expect(next.secret).toMatch(/^whsec_/)
    expect(next.secret).not.toBe(sub.secret)
    expect(next.previous_secret_expires_at).not.toBeNull()
    await account()
    await run()
    const req = got(sub)[0]!
    expect(req.headers['webhook-signature']!.split(' ')).toHaveLength(2)
    expect(verifyStandardWebhook(next.secret, req.headers, req.body)).toBe(true)
    expect(verifyStandardWebhook(sub.secret, req.headers, req.body)).toBe(true)
    // Po přechodné době úklid předchozí tajemství smaže.
    await sql`UPDATE webhooks.subscriptions SET previous_secret_expires_at = now() - interval '1 minute' WHERE id = ${sub.id}`.execute(t.db)
    await t.scheduler.run('webhooks.cleanup')
    receiver.clear()
    await account()
    await run()
    const after = got(sub)[0]!
    expect(after.headers['webhook-signature']!.split(' ')).toHaveLength(1)
    expect(verifyStandardWebhook(sub.secret, after.headers, after.body)).toBe(false)
    expect(verifyStandardWebhook(next.secret, after.headers, after.body)).toBe(true)
    expect((await t.db.selectFrom('platform.audit_events').select('actor_type').where('action', '=', 'webhooks.secret_rotated').where('entity_id', '=', sub.id).executeTakeFirstOrThrow()).actor_type).toBe('client')
  })

  it('ping se doručí i pozastavenému odběru, archivovanému ne', async () => {
    const c = await register()
    const sub = await subscribe(c)
    const paused = await send(c.token, 'PATCH', `/v1/webhook-subscriptions/${sub.id}`, { payload: { status: 'paused' }, ifMatch: sub.version })
    const ping = await send(c.token, 'POST', `/v1/webhook-subscriptions/${sub.id}/ping`, { key: randomUUID() })
    expect(ping.statusCode).toBe(202)
    expect(ping.json()).toMatchObject({ ping: true, event_type: 'webhook.ping', status: 'pending' })
    await t.scheduler.run('webhooks.deliver')
    const body = JSON.parse(got(sub)[0]!.body)
    expect(body).toMatchObject({ type: 'webhook.ping', data: { subscription_id: sub.id } })
    expect(verifyStandardWebhook(sub.secret, got(sub)[0]!.headers, got(sub)[0]!.body)).toBe(true)
    const archived = await send(c.token, 'PATCH', `/v1/webhook-subscriptions/${sub.id}`, { payload: { status: 'archived' }, ifMatch: paused.json().version })
    expect(archived.json().status).toBe('archived')
    expect((await send(c.token, 'POST', `/v1/webhook-subscriptions/${sub.id}/ping`, { key: randomUUID() })).statusCode).toBe(409)
    expect((await send(c.token, 'PATCH', `/v1/webhook-subscriptions/${sub.id}`, { payload: { status: 'active' }, ifMatch: archived.json().version })).statusCode).toBe(409)
  })

  it('časový limit doručení a strop počtu odběrů klienta', async () => {
    const c = await register()
    const sub = await subscribe(c)
    receiver.reply({ status: 200, delayMs: 3000 })
    await account()
    await run()
    expect((await deliveriesOf(sub.id))[0]).toMatchObject({ status: 'retrying', last_error_code: 'timeout' })
    const limited = await createTestLimit(c)
    expect(limited).toBe(409)
  })

  // Strop webhook_subscriptions_max_per_client je 10, klient už má jeden odběr.
  async function createTestLimit(c: Client) {
    for (let i = 0; i < 9; i++) await subscribe(c)
    return (await send(c.token, 'POST', '/v1/webhook-subscriptions', { key: randomUUID(), payload: { url: `https://${HOST}/x`, event_types: ['account.created'] } })).statusCode
  }

  it('uchování historie podle politiky, dead letter zůstává', async () => {
    const c = await register()
    const sub = await subscribe(c)
    await account()
    await account()
    await run()
    const rows = await deliveriesOf(sub.id)
    await sql`UPDATE webhooks.deliveries SET created_at = now() - interval '40 days' WHERE subscription_id = ${sub.id}`.execute(t.db)
    await sql`UPDATE webhooks.deliveries SET status = 'dead' WHERE id = ${rows[1]!.id}`.execute(t.db)
    await t.scheduler.run('platform.housekeeping')
    expect((await deliveriesOf(sub.id)).map((r) => r.id)).toEqual([rows[1]!.id])
  })

  it('kill switch modulu webhooks zastaví doručování i operace, rozeslání počká', async () => {
    const c = await register()
    const sub = await subscribe(c)
    const version = async (key: string) => (await send(auth.admin!, 'GET', '/v1/settings/features')).json().items.find((f: { key: string }) => f.key === key).version
    const set = async (enabled: boolean) => {
      const res = await send(auth.admin!, 'PUT', '/v1/settings/features/module.webhooks', { payload: { enabled, reason: 'test' }, ifMatch: await version('module.webhooks') })
      expect(res.statusCode, res.body).toBe(200)
    }
    await set(false)
    expect((await send(c.token, 'GET', '/v1/webhook-subscriptions')).statusCode).toBe(503)
    await account()
    await t.deliver()
    expect(await t.scheduler.run('webhooks.deliver')).toBeNull()
    expect(await deliveriesOf(sub.id)).toHaveLength(0)
    await set(true)
    // Odběratel vypnutého modulu čeká na další pokus relay s pevným odstupem (ADR-137), test ho posune na teď.
    await sql`UPDATE platform.outbox SET lease_until = null WHERE published_at IS NULL`.execute(t.db)
    await run()
    expect((await deliveriesOf(sub.id))[0]!.status).toBe('succeeded')
  })
})
