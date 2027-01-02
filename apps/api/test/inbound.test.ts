import { createHmac, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { sql } from 'kysely'
import { parse } from 'yaml'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { loadConfig } from '../src/platform/config.js'
import { checkPermissionRules } from '../src/platform/contract.js'
import { bodyHash, checkInbound, safeEqual, type InboundSource } from '../src/platform/inbound.js'
import type { ModuleDefinition } from '../src/platform/modules.js'
import { createInboundModule, defaultInboundSources, markProcessed } from '../src/modules/inbound/index.js'
import { featureDefinitions } from '../src/platform/features.js'
import { CONTRACT_PATH, INBOUND_HOST, contract, createTestApp, modules, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL

// Testovací ověřovače pracují se surovými bajty, jako budou pracovat konektory.
const hmac = (key: string, data: string | Buffer, enc: 'base64' | 'hex') => createHmac('sha256', key).update(data).digest(enc)

const docusign: InboundSource = {
  ...defaultInboundSources[0]!,
  verify: ({ rawBody, headers, secrets }) => {
    const given = headers['x-docusign-signature-1']
    if (!given) return { ok: false, reason: 'missing_signature' }
    return secrets.some((k) => safeEqual(hmac(k, rawBody, 'base64'), given)) ? { ok: true } : { ok: false, reason: 'bad_signature' }
  },
}

const eshop: InboundSource = {
  ...defaultInboundSources[3]!,
  verify: ({ rawBody, headers, secrets, now, toleranceSeconds }) => {
    const ts = headers['x-timestamp']
    const given = headers['x-signature']
    if (!ts || !given) return { ok: false, reason: 'missing_signature' }
    if (Math.abs(now.getTime() - Date.parse(ts)) > toleranceSeconds * 1000) return { ok: false, reason: 'stale_timestamp' }
    return secrets.some((k) => safeEqual(hmac(k, `${ts}.${rawBody.toString('utf8')}`, 'hex'), given)) ? { ok: true } : { ok: false, reason: 'bad_signature' }
  },
}

// Graph: platné položky se uloží, položky s cizím clientState se zahodí a dávka dostane 202.
const graph: InboundSource = {
  ...defaultInboundSources[1]!,
  verify: ({ rawBody, secrets }) => {
    const parsed = JSON.parse(rawBody.toString('utf8')) as { value: { clientState: string }[] }
    const valid = parsed.value.filter((i) => secrets.some((k) => safeEqual(k, i.clientState)))
    return { ok: true, body: { value: valid }, dropped: parsed.value.length - valid.length, store: valid.length > 0 }
  },
}

const connector: ModuleDefinition = {
  id: 'testconn',
  category: 'connector',
  dependsOn: ['inbound'],
  migrations: null,
  personalData: false,
  erasurePhase: null,
  operations: {},
  inboundSources: ['docusign', 'graph', 'eshop'],
  eventHandlers: [{ name: 'testconn.inbound', types: ['inbound.event_received'], handle: (e, { db }) => markProcessed(db, (e.data as { inbound_event_id: string }).inbound_event_id, 'ok') }],
}

const mod = (id: string, extra: Partial<ModuleDefinition> = {}): ModuleDefinition => ({ id, category: 'domain', dependsOn: [], migrations: null, personalData: false, erasurePhase: null, operations: {}, ...extra })
const hostConfig = { host: INBOUND_HOST, sources: [], secrets: {} }

describe('rámec inbound: start (ADR-141)', () => {
  it('výchozí registr pokrývá všech pět inbound operací a nic nezapíná', () => {
    const ids = [...contract.operations.values()].filter((o) => o.inbound).map((o) => o.operationId).sort()
    expect(ids).toEqual(['receiveDocusignConnect', 'receiveEshopWebhook', 'receiveGraphLifecycle', 'receiveGraphNotifications', 'receiveTelephonyWebhook'])
    expect(checkInbound(contract, modules, hostConfig)).toEqual([])
  })

  it('operace kontraktu bez ověřovače zastaví start', async () => {
    const without = modules.map((m) => (m.id === 'inbound' ? createInboundModule([], defaultInboundSources.filter((v) => v.operationId !== 'receiveEshopWebhook')) : m))
    expect(checkInbound(contract, without, hostConfig)).toEqual(['receiveEshopWebhook: inbound operace nemá ověřovač podpisu'])
    const features = { definitions: featureDefinitions(without, contract.featureCatalog) }
    await expect(buildApp({ contract, modules: without, features, inbound: { ...hostConfig, bodyLimitBytes: 1024 } } as never)).rejects.toThrow(/nemá ověřovač podpisu/)
  })

  it('ověřovač operace, která není inbound nebo není v kontraktu, zastaví start', () => {
    const extra = mod('x', { inboundVerifiers: [{ ...docusign, operationId: 'listAccounts' }, { ...docusign, operationId: 'neexistuje' }] })
    const errors = checkInbound(contract, [...modules, extra], hostConfig)
    expect(errors).toContain('listAccounts: ověřovač patří operaci, která není inbound')
    expect(errors).toContain('neexistuje: ověřovač patří operaci, která není v kontraktu')
  })

  it('inbound operace implementovaná modulem přes operations zastaví start', () => {
    const extra = mod('x', { operations: { receiveDocusignConnect: async () => ({ status: 202 }) } })
    expect(checkInbound(contract, [...modules, extra], hostConfig).join()).toContain('receiveDocusignConnect: inbound operaci implementuje modul x')
  })

  it('dva moduly s ověřovačem téže operace zastaví start', () => {
    const second = mod('y', { inboundVerifiers: [docusign] })
    expect(checkInbound(contract, [...modules, second], hostConfig).join()).toContain('receiveDocusignConnect: inbound operace má 2 ověřovačů')
  })

  it('zapnutý zdroj bez tajemství nebo bez modulu, který ho zpracuje, zastaví start', () => {
    const errors = checkInbound(contract, modules, { host: INBOUND_HOST, sources: ['docusign'], secrets: {} })
    expect(errors).toEqual(['inbound: zapnutý zdroj docusign nemá tajemství', 'inbound: zapnutý zdroj docusign nemá modul, který odebírá inbound.event_received a zdroj deklaruje'])
    expect(checkInbound(contract, [...modules, connector], { host: INBOUND_HOST, sources: ['docusign'], secrets: { docusign: ['k'] } })).toEqual([])
    expect(checkInbound(contract, modules, { host: INBOUND_HOST, sources: ['jiny'], secrets: {} })[0]).toBe('inbound: neznámý zdroj jiny')
  })

  it('konfigurace: host inbound je povinný a zapnutý zdroj potřebuje tajemství', () => {
    const base = { DATABASE_URL: 'x', OIDC_ISSUER: 'https://a', OIDC_AUDIENCE: 'a', S3_BUCKET: 'b', ERASURE_JOURNAL_S3_BUCKET: 'j', ERASURE_JOURNAL_S3_ACCESS_KEY_ID: 'jk', ERASURE_JOURNAL_S3_SECRET_ACCESS_KEY: 'js', QUOTA_BACKEND: 'local' }
    expect(() => loadConfig(base)).toThrow(/INBOUND_HOST/)
    expect(() => loadConfig({ ...base, INBOUND_HOST: 'i.example', INBOUND_SOURCES: 'docusign' })).toThrow(/tajemství/)
    expect(() => loadConfig({ ...base, INBOUND_HOST: 'i.example', INBOUND_SOURCES: 'foo' })).toThrow(/neznámý zdroj/)
    const c = loadConfig({ ...base, INBOUND_HOST: 'Inbound.Example', INBOUND_SOURCES: 'docusign', INBOUND_SECRET_DOCUSIGN: 'a, b', USER_STATUS_SYNC: 'disabled' })
    expect(c.inbound).toMatchObject({ host: 'inbound.example', sources: ['docusign'], secrets: { docusign: ['a', 'b'] } })
  })

  it('kontrakt: inbound operace s oprávněními nebo v x-authenticated-only zastaví načtení', () => {
    const doc = parse(readFileSync(CONTRACT_PATH, 'utf8'))
    expect(checkPermissionRules(doc)).toEqual([])
    const op = doc.paths['/v1/inbound/docusign'].post
    op['x-required-permissions-any'] = ['crm:accounts:read']
    op['x-scope-exception'] = {}
    doc['x-permission-rules']['x-authenticated-only'].push('receiveDocusignConnect')
    const errors = checkPermissionRules(doc)
    expect(errors).toContain('receiveDocusignConnect: inbound operace s rozšířením x-required-permissions-any')
    expect(errors).toContain('receiveDocusignConnect: inbound operace s rozšířením x-scope-exception')
    expect(errors).toContain('receiveDocusignConnect: inbound operace v x-authenticated-only')
  })

  it('porovnání v konstantním čase se chová jako rovnost', () => {
    expect(safeEqual('abc', 'abc')).toBe(true)
    expect(safeEqual('abc', 'abd')).toBe(false)
    expect(safeEqual('abc', 'abcd')).toBe(false)
  })
})

describe.skipIf(!DATABASE_URL)('příchozí webhooky: host inbound, ověření, inbox (ADR-25, ADR-141)', () => {
  let t: TestApp
  const secrets = { docusign: ['klic-1', 'klic-2'], graph: ['stav-1'], eshop: ['sdilene'] }

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!, {
      inbound: [docusign, graph, { ...graph, operationId: 'receiveGraphLifecycle' }, eshop],
      extraModules: [connector],
      inboundConfig: { sources: ['docusign', 'graph', 'eshop'], secrets, bodyLimitBytes: 2048 },
    })
  })
  afterAll(async () => {
    await t?.close()
  })

  const post = (url: string, payload: string | Buffer | undefined, headers: Record<string, string> = {}, host = INBOUND_HOST) =>
    t.app.inject({ method: 'POST', url, headers: { host, 'content-type': 'application/json', ...headers }, ...(payload !== undefined ? { payload } : {}) })
  const count = async () => Number((await sql<{ n: string }>`SELECT count(*) AS n FROM inbound.events`.execute(t.db)).rows[0]!.n)
  const outboxCount = async () => Number((await sql<{ n: string }>`SELECT count(*) AS n FROM platform.outbox WHERE type = 'inbound.event_received'`.execute(t.db)).rows[0]!.n)
  const metric = (op: string, result: string, reason: string) => t.metrics.render().includes(`crm_inbound_requests_total{operation="${op}",result="${result}",reason="${reason}"}`)
  const metricValue = (op: string, result: string, reason: string) => Number(new RegExp(`crm_inbound_requests_total\\{operation="${op}",result="${result}",reason="${reason}"\\} (\\d+)`).exec(t.metrics.render())?.[1] ?? 0)

  const body = JSON.stringify({ event: 'envelope-completed', generatedDateTime: '2026-12-01T09:30:00Z', data: { accountId: 'acc-1', envelopeId: 'env-1', recipient: 'Jan Novák' } })
  const sign = (k: string, b: string | Buffer = body) => hmac(k, b, 'base64')

  it('platný podpis uloží právě jeden řádek a jednu událost a vrátí 202, hlavička Authorization se ignoruje', async () => {
    const before = await count()
    const r = await post('/v1/inbound/docusign', body, { 'x-docusign-signature-1': sign('klic-1'), authorization: 'Bearer neplatny' })
    expect(r.statusCode).toBe(202)
    const ack = r.json()
    expect(contract.validateSchema('InboundAck', ack)).toEqual([])
    expect(ack).toMatchObject({ accepted: true, duplicate: false })
    expect(await count()).toBe(before + 1)
    const row = (await sql<{ extract: unknown; body_hash: string; source: string }>`SELECT extract, body_hash, source FROM inbound.events WHERE id = ${ack.event_id}`.execute(t.db)).rows[0]!
    expect(row.body_hash).toBe(bodyHash(Buffer.from(body)))
    expect(row.source).toBe('docusign')
    // Výtah obsahuje jen povolená pole, jméno příjemce se neukládá (ADR-142).
    expect(row.extract).toEqual({ event: 'envelope-completed', generatedDateTime: '2026-12-01T09:30:00Z', data: { accountId: 'acc-1', envelopeId: 'env-1' } })
    const events = (await sql<{ data: { inbound_event_id: string; source: string }; actor: { type: string } }>`SELECT data, actor FROM platform.outbox WHERE type = 'inbound.event_received' AND aggregate_id = ${ack.event_id}`.execute(t.db)).rows
    expect(events).toHaveLength(1)
    expect(events[0]!.data).toEqual({ inbound_event_id: ack.event_id, source: 'docusign', operation_id: 'receiveDocusignConnect' })
    expect(events[0]!.actor.type).toBe('integration')
    expect(metric('receiveDocusignConnect', 'accepted', 'none')).toBe(true)
  })

  it('opakované doručení stejného těla je 202 s duplicate true a stejným event_id, řádek je jeden', async () => {
    const own = JSON.stringify({ event: 'envelope-sent', data: { accountId: 'a', envelopeId: 'dup' } })
    const first = (await post('/v1/inbound/docusign', own, { 'x-docusign-signature-1': sign('klic-1', own) })).json()
    const before = { rows: await count(), events: await outboxCount() }
    // Druhý klíč při rotaci projde a tělo je totéž.
    const again = await post('/v1/inbound/docusign', own, { 'x-docusign-signature-1': sign('klic-2', own) })
    expect(again.statusCode).toBe(202)
    expect(again.json()).toMatchObject({ accepted: true, duplicate: true, event_id: first.event_id })
    expect({ rows: await count(), events: await outboxCount() }).toEqual(before)
    expect(metric('receiveDocusignConnect', 'duplicate', 'none')).toBe(true)
  })

  it('vypnutý konektor: webhook se uloží s 202, zpracování počká v inboxu a po zapnutí doběhne (ADR-155)', async () => {
    const admin = `Bearer ${await t.token(randomUUID(), ['admin'])}`
    const flag = (key: string, enabled: boolean, ifMatch?: string) =>
      t.app.inject({ method: 'PUT', url: `/v1/settings/features/${key}`, headers: { authorization: admin, ...(ifMatch ? { 'if-match': ifMatch } : {}) }, payload: { enabled, reason: 'test' } })
    // Modul inbound vypnout nejde.
    expect((await flag('module.inbound', false)).statusCode).toBe(422)
    expect((await flag('module.testconn', false)).statusCode).toBe(200)
    const own = JSON.stringify({ event: 'envelope-sent', data: { accountId: 'a', envelopeId: 'vypnuty-konektor' } })
    const res = await post('/v1/inbound/docusign', own, { 'x-docusign-signature-1': sign('klic-1', own) })
    expect(res.statusCode).toBe(202)
    expect(res.json()).toMatchObject({ accepted: true, duplicate: false })
    const id = res.json().event_id as string
    const eventId = (await sql<{ event_id: string }>`SELECT event_id FROM platform.outbox WHERE aggregate_id = ${id}::uuid`.execute(t.db)).rows[0]!.event_id
    const expire = () => sql`UPDATE platform.outbox SET lease_until = now() - interval '1 second' WHERE published_at IS NULL`.execute(t.db)
    const state = async () => (await sql<{ status: string; attempts: number; last_error: string | null }>`SELECT status, attempts, last_error FROM platform.inbox WHERE handler = 'testconn.inbound' AND event_id = ${eventId}::uuid`.execute(t.db)).rows[0]
    const row = async () => (await sql<{ processed_at: Date | null; result: string | null }>`SELECT processed_at, result FROM inbound.events WHERE id = ${id}::uuid`.execute(t.db)).rows[0]
    for (let i = 0; i < 6; i++) {
      await expire()
      await t.deliver()
    }
    expect(await state()).toEqual({ status: 'failed', attempts: 0, last_error: 'module_disabled' })
    expect(await row()).toEqual({ processed_at: null, result: null })
    // Úklid maže jen zpracované řádky, nezpracovaný zůstane i po 30 dnech.
    await sql`UPDATE inbound.events SET received_at = now() - interval '40 days' WHERE id = ${id}::uuid`.execute(t.db)
    await t.scheduler.run('platform.housekeeping')
    expect(await row()).toBeDefined()

    expect((await flag('module.testconn', true, '"1"')).statusCode).toBe(200)
    await expire()
    await t.deliver()
    expect(await state()).toMatchObject({ status: 'processed' })
    expect(await row()).toMatchObject({ result: 'ok', processed_at: expect.any(Date) })
  })

  it('chybějící a neplatný podpis je 401, nic se neuloží a metrika roste', async () => {
    const before = { rows: await count(), events: await outboxCount(), missing: metricValue('receiveDocusignConnect', 'rejected', 'missing_signature'), bad: metricValue('receiveDocusignConnect', 'rejected', 'bad_signature') }
    const missing = await post('/v1/inbound/docusign', body)
    expect(missing.statusCode).toBe(401)
    expect(missing.headers['content-type']).toContain('application/problem+json')
    const bad = await post('/v1/inbound/docusign', body, { 'x-docusign-signature-1': sign('cizi-klic') })
    expect(bad.statusCode).toBe(401)
    // Odpověď neprozradí důvod ani podpis.
    expect(bad.body).not.toContain('bad_signature')
    expect(bad.body).not.toContain(sign('cizi-klic'))
    expect({ rows: await count(), events: await outboxCount() }).toEqual({ rows: before.rows, events: before.events })
    expect(metricValue('receiveDocusignConnect', 'rejected', 'missing_signature')).toBe(before.missing + 1)
    expect(metricValue('receiveDocusignConnect', 'rejected', 'bad_signature')).toBe(before.bad + 1)
  })

  it('ověřuje se surové tělo bajt po bajtu: stejný JSON s jinými mezerami a původním podpisem je 401', async () => {
    const signature = sign('klic-1')
    const reformatted = JSON.stringify(JSON.parse(body), null, 2)
    expect(reformatted).not.toBe(body)
    const before = await count()
    expect((await post('/v1/inbound/docusign', reformatted, { 'x-docusign-signature-1': signature })).statusCode).toBe(401)
    expect((await post('/v1/inbound/docusign', body + '\n', { 'x-docusign-signature-1': signature })).statusCode).toBe(401)
    expect((await post('/v1/inbound/docusign', Buffer.from(body), { 'x-docusign-signature-1': signature })).statusCode).toBe(202)
    expect(await count()).toBeGreaterThanOrEqual(before)
  })

  it('platný podpis s neplatným tělem je 422 a neuloží se', async () => {
    const before = await count()
    const broken = '{"event": '
    expect((await post('/v1/inbound/docusign', broken, { 'x-docusign-signature-1': sign('klic-1', broken) })).statusCode).toBe(422)
    const noData = JSON.stringify({ event: 'x' })
    expect((await post('/v1/inbound/docusign', noData, { 'x-docusign-signature-1': sign('klic-1', noData) })).statusCode).toBe(422)
    expect(await count()).toBe(before)
    expect(metric('receiveDocusignConnect', 'rejected', 'invalid_body')).toBe(true)
  })

  it('tělo nad limit je 413 a neuloží se', async () => {
    const big = JSON.stringify({ event: 'x', data: { accountId: 'a'.repeat(4000) } })
    const before = await count()
    const r = await post('/v1/inbound/docusign', big, { 'x-docusign-signature-1': sign('klic-1', big) })
    expect(r.statusCode).toBe(413)
    expect(await count()).toBe(before)
    expect(metric('receiveDocusignConnect', 'rejected', 'too_large')).toBe(true)
  })

  it('host: inbound operace přes host crm je 404 a běžná operace přes host inbound je 404', async () => {
    const before = await count()
    const viaCrm = await post('/v1/inbound/docusign', body, { 'x-docusign-signature-1': sign('klic-1') }, 'crm.test')
    expect(viaCrm.statusCode).toBe(404)
    expect((await post('/v1/inbound/docusign', body, { 'x-docusign-signature-1': sign('klic-1') }, 'localhost')).statusCode).toBe(404)
    expect(await count()).toBe(before)
    expect(metric('receiveDocusignConnect', 'rejected', 'wrong_host')).toBe(true)
    const token = await t.token(randomUUID(), ['admin'])
    const other = await t.app.inject({ method: 'GET', url: '/v1/accounts', headers: { host: INBOUND_HOST, authorization: `Bearer ${token}` } })
    expect(other.statusCode).toBe(404)
    const unknown = await t.app.inject({ method: 'GET', url: '/v1/nic', headers: { host: INBOUND_HOST } })
    expect(unknown.statusCode).toBe(404)
    // Host s číslem portu a velkými písmeny se porovnává bez nich.
    const sameHost = await post('/v1/inbound/docusign', body, { 'x-docusign-signature-1': sign('klic-1') }, 'Inbound.Test:8443')
    expect(sameHost.statusCode).toBe(202)
  })

  it('e-shop: prošlý X-Timestamp je 401, opakované X-Event-Id je 202 s duplicate true', async () => {
    const payload = JSON.stringify({ eshopId: 7, event: 'order:create', eventCreated: '2026-12-01T09:30:00Z', zakaznik: 'Jan Novák' })
    const send = (ts: string, eventId: string, b = payload) =>
      post('/v1/inbound/eshop', b, { 'x-event-id': eventId, 'x-timestamp': ts, 'x-signature': hmac('sdilene', `${ts}.${b}`, 'hex') })
    const old = new Date(Date.now() - 3_600_000).toISOString()
    expect((await send(old, 'e-old')).statusCode).toBe(401)
    expect(metric('receiveEshopWebhook', 'rejected', 'stale_timestamp')).toBe(true)
    const now = new Date().toISOString()
    const first = await send(now, 'e-1')
    expect(first.statusCode).toBe(202)
    // Jiné tělo, stejné X-Event-Id: duplicita podle id odesílatele.
    const other = JSON.stringify({ eshopId: 7, event: 'order:update', eventCreated: '2026-12-01T09:31:00Z' })
    const dup = await send(new Date().toISOString(), 'e-1', other)
    expect(dup.statusCode).toBe(202)
    expect(dup.json()).toMatchObject({ duplicate: true, event_id: first.json().event_id })
    const row = (await sql<{ extract: unknown }>`SELECT extract FROM inbound.events WHERE id = ${first.json().event_id}`.execute(t.db)).rows[0]!
    expect(row.extract).toEqual({ eshopId: 7, event: 'order:create', eventCreated: '2026-12-01T09:30:00Z', x_event_id: 'e-1' })
  })

  it('Graph: validationToken vrátí text/plain s přesnou hodnotou a nosniff, nic se neuloží, příliš dlouhý se odmítne', async () => {
    const before = await count()
    const r = await post('/v1/inbound/m365/notifications?validationToken=Validation%3A%20abc%2B123', undefined)
    expect(r.statusCode).toBe(200)
    expect(r.headers['content-type']).toContain('text/plain')
    expect(r.headers['x-content-type-options']).toBe('nosniff')
    expect(r.body).toBe('Validation: abc+123')
    expect(await count()).toBe(before)
    const long = await post(`/v1/inbound/m365/notifications?validationToken=${'a'.repeat(1025)}`, undefined)
    expect(long.statusCode).toBe(413)
  })

  it('Graph: dávka s platnou a neplatnou položkou uloží jen platnou, neplatnou zapíše do auditu a vrátí 202', async () => {
    const batch = JSON.stringify({
      value: [
        { subscriptionId: 's1', clientState: 'stav-1', changeType: 'created', resource: 'users/u1/messages/m1', resourceData: { id: 'm1' }, tenantId: 'tt' },
        { subscriptionId: 's2', clientState: 'cizi', changeType: 'created', resource: 'users/u2/messages/m2' },
      ],
    })
    const r = await post('/v1/inbound/m365/notifications', batch)
    expect(r.statusCode).toBe(202)
    const row = (await sql<{ extract: { items: Record<string, unknown>[] } }>`SELECT extract FROM inbound.events WHERE id = ${r.json().event_id}`.execute(t.db)).rows[0]!
    expect(row.extract.items).toEqual([{ subscriptionId: 's1', changeType: 'created', resource: 'users/u1/messages/m1', resourceData: { id: 'm1' }, tenantId: 'tt' }])
    // clientState se neukládá nikdy.
    expect(JSON.stringify(row.extract)).not.toContain('stav-1')
    const audit = await sql`SELECT 1 FROM platform.audit_events WHERE action = 'inbound.item_rejected' AND actor_type = 'integration'`.execute(t.db)
    expect(audit.rows).toHaveLength(1)
    // Dávka jen s cizími položkami se neuloží, odesílatel dostane 202.
    const onlyBad = JSON.stringify({ value: [{ subscriptionId: 's3', clientState: 'cizi' }] })
    const before = await count()
    const r2 = await post('/v1/inbound/m365/lifecycle', onlyBad)
    expect(r2.statusCode).toBe(202)
    expect(r2.json()).toEqual({ accepted: false, duplicate: false })
    expect(await count()).toBe(before)
  })

  it('zdroj bez konektoru je vypnutý: telefonie odmítá vše a nic neukládá', async () => {
    const before = await count()
    const r = await post('/v1/inbound/telephony', '{}', { 'x-event-id': 'p1', 'x-timestamp': new Date().toISOString(), 'x-signature': 'abc' })
    expect(r.statusCode).toBe(401)
    expect(await count()).toBe(before)
    expect(metric('receiveTelephonyWebhook', 'rejected', 'source_disabled')).toBe(true)
  })

  it('metriky inbound jsou v textovém výstupu', () => {
    expect(t.metrics.render()).toContain('# TYPE crm_inbound_requests_total counter')
  })

  it('úklid smaže zpracované řádky starší 30 dní, nesmaže řádek s událostí v dead letter ani nezpracovaný', async () => {
    const mk = async (suffix: string) => {
      const b = JSON.stringify({ event: 'u', data: { accountId: 'a', envelopeId: suffix } })
      return (await post('/v1/inbound/docusign', b, { 'x-docusign-signature-1': sign('klic-1', b) })).json().event_id as string
    }
    const [oldDone, oldDead, fresh, pending] = [await mk('c1'), await mk('c2'), await mk('c3'), await mk('c4')]
    await sql`UPDATE inbound.events SET processed_at = now() - interval '31 days', result = 'ok' WHERE id IN (${oldDone}::uuid, ${oldDead}::uuid)`.execute(t.db)
    await sql`UPDATE inbound.events SET processed_at = now(), result = 'ok' WHERE id = ${fresh}::uuid`.execute(t.db)
    const eventId = (await sql<{ event_id: string }>`SELECT event_id FROM platform.outbox WHERE aggregate_id = ${oldDead}::uuid`.execute(t.db)).rows[0]!.event_id
    await sql`INSERT INTO platform.inbox (handler, event_id, status) VALUES ('testconn.inbound', ${eventId}::uuid, 'dead')`.execute(t.db)
    await t.scheduler.run('platform.housekeeping')
    const left = (await sql<{ id: string }>`SELECT id FROM inbound.events WHERE id IN (${oldDone}::uuid, ${oldDead}::uuid, ${fresh}::uuid, ${pending}::uuid)`.execute(t.db)).rows.map((r) => r.id)
    expect(left.sort()).toEqual([oldDead, fresh, pending].sort())
  })
})
