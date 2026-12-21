import { randomUUID } from 'node:crypto'
import { createServer, get, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { context, trace } from '@opentelemetry/api'
import { InMemorySpanExporter, type ReadableSpan } from '@opentelemetry/sdk-trace'
import { SPAN_ATTRIBUTES, startTracing, summarizeSql, tracer, withSpan, type Tracing } from '../src/platform/tracing.js'
import { createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL

// Osobní údaje a tajemství, která požadavky nesou v dotazu, těle, cestě a hlavičkách. Žádný atribut ani název spanu
// je nesmí obsahovat (docs/provoz/observabilita-slo.md, docs/bezpecnost/threat-model.md).
const EMAIL = 'zdenka.prochazkova@example.cz'
const LAST_NAME = 'Procházková'
const PHONE = '+420777123456'
const SECRET_QUERY = 'tajna-hodnota-dotazu'

const forbidden = (s: string) => [EMAIL, LAST_NAME, PHONE, SECRET_QUERY, 'Bearer', 'eyJ', 'zdenka'].filter((p) => s.toLowerCase().includes(p.toLowerCase()))

function checkSpans(spans: ReadableSpan[]) {
  const allowed = new Set<string>(SPAN_ATTRIBUTES)
  for (const s of spans) {
    for (const key of Object.keys(s.attributes)) expect(allowed, `atribut ${key} spanu ${s.name}`).toContain(key)
    expect(forbidden(s.name), `název spanu ${s.name}`).toEqual([])
    for (const [key, value] of Object.entries(s.attributes)) expect(forbidden(String(value)), `atribut ${key} spanu ${s.name}`).toEqual([])
    expect(s.events, `události spanu ${s.name}`).toEqual([])
  }
}

describe('souhrn dotazu SQL bez hodnot', () => {
  it('vrací operaci a tabulku, literály a parametry vynechá', () => {
    expect(summarizeSql('select "id" from "core"."contacts" where "email" = $1')).toEqual({ operation: 'SELECT', collection: 'core.contacts' })
    expect(summarizeSql('insert into "platform"."outbox" ("event_id") values ($1)')).toEqual({ operation: 'INSERT', collection: 'platform.outbox' })
    expect(summarizeSql('update "leads"."leads" set "last_name" = $1')).toEqual({ operation: 'UPDATE', collection: 'leads.leads' })
    expect(summarizeSql(`SELECT 'from jan.novak' AS x`)).toEqual({ operation: 'SELECT' })
    expect(summarizeSql(`SELECT $$ from jan.novak $$`)).toEqual({ operation: 'SELECT' })
    expect(summarizeSql('BEGIN')).toEqual({ operation: 'BEGIN' })
  })
})

describe('konfigurace trasování z proměnných OTEL_*', () => {
  it('bez adresy sběrače neexportuje, neplatná hodnota zastaví start', async () => {
    const off = startTracing({ env: {} })
    expect(off.exporting).toBe(false)
    await off.shutdown()
    // Nedostupný sběrač: chyba exportu jde do logu aplikace a aplikace běží dál.
    const errors: unknown[] = []
    const log = { warn: (o: Record<string, unknown>, m: string) => void errors.push([m, o]), error: (o: Record<string, unknown>, m: string) => void errors.push([m, o]) }
    const on = startTracing({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:1', OTEL_EXPORTER_OTLP_TIMEOUT: '500', OTEL_BSP_SCHEDULE_DELAY: '50' }, log })
    expect(on.exporting).toBe(true)
    tracer().startSpan('zkouška').end()
    for (let i = 0; i < 150 && !errors.length; i++) await new Promise((r) => setTimeout(r, 100))
    expect(JSON.stringify(errors)).toContain('OpenTelemetry')
    expect(JSON.stringify(errors)).toContain('ECONNREFUSED')
    await on.shutdown()
    expect(startTracing({ env: { OTEL_SDK_DISABLED: 'true', OTEL_TRACES_SAMPLER: 'nesmysl' } }).exporting).toBe(false)
    expect(() => startTracing({ env: { OTEL_TRACES_SAMPLER: 'nesmysl' } })).toThrow(/OTEL_TRACES_SAMPLER/)
    expect(() => startTracing({ env: { OTEL_TRACES_SAMPLER: 'traceidratio', OTEL_TRACES_SAMPLER_ARG: '2' } })).toThrow(/OTEL_TRACES_SAMPLER_ARG/)
    expect(() => startTracing({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://x', OTEL_EXPORTER_OTLP_PROTOCOL: 'grpc' } })).toThrow(/http\/protobuf/)
    expect(() => startTracing({ env: { OTEL_TRACES_EXPORTER: 'zipkin' } })).toThrow(/OTEL_TRACES_EXPORTER/)
    expect(() => startTracing({ env: { OTEL_PROPAGATORS: 'tracecontext,baggage' } })).toThrow(/OTEL_PROPAGATORS/)
    expect(() => startTracing({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://x', OTEL_BSP_MAX_QUEUE_SIZE: '-1' } })).toThrow(/OTEL_BSP_MAX_QUEUE_SIZE/)
  })
})

describe.skipIf(!DATABASE_URL)('trasování požadavků, databáze, odchozího HTTP, událostí a úloh', () => {
  const exporter = new InMemorySpanExporter()
  let tracing: Tracing
  let t: TestApp
  let sales: string
  let salesId: string
  const logs: Record<string, unknown>[] = []
  let logApp: Awaited<ReturnType<TestApp['instance']>>
  let server: Server
  let port = 0
  const received: IncomingHttpHeaders[] = []

  beforeAll(async () => {
    tracing = startTracing({ env: {}, exporter })
    t = await createTestApp(DATABASE_URL!)
    salesId = randomUUID()
    sales = await t.signIn(salesId, ['sales'])
    logApp = await t.instance({ logStream: { write: (line) => void logs.push(JSON.parse(line)) } })
    server = createServer((req, res) => {
      received.push(req.headers)
      res.end('{}')
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    port = (server.address() as AddressInfo).port
  })
  afterAll(async () => {
    await t?.close()
    server?.close()
    await tracing?.shutdown()
  })

  const spansOf = (traceId: string) => exporter.getFinishedSpans().filter((s) => s.spanContext().traceId === traceId)

  it('span požadavku navazuje na traceparent, nese šablonu trasy a má potomky dotazů do Postgresu', async () => {
    exporter.reset()
    const traceId = randomUUID().replaceAll('-', '')
    const parentSpanId = 'a1b2c3d4e5f60718'
    const res = await t.app.inject({
      method: 'POST',
      url: `/v1/leads?utm=${SECRET_QUERY}`,
      headers: { authorization: sales, 'idempotency-key': randomUUID(), traceparent: `00-${traceId}-${parentSpanId}-01`, baggage: `email=${EMAIL}` },
      payload: { first_name: 'Zdenka', last_name: LAST_NAME, email: EMAIL, phone: PHONE, source: 'web', owner_id: salesId },
    })
    expect(res.statusCode).toBe(201)
    const spans = spansOf(traceId)
    const root = spans.find((s) => s.name === 'POST /v1/leads')!
    expect(root).toBeDefined()
    expect(root.parentSpanContext?.spanId).toBe(parentSpanId)
    expect(root.attributes).toMatchObject({ 'http.route': '/v1/leads', 'crm.operation_id': 'createLead', 'http.response.status_code': 201, 'crm.correlation_id': expect.any(String) })
    const db = spans.filter((s) => s.attributes['db.system.name'] === 'postgresql')
    expect(db.length).toBeGreaterThan(0)
    expect(db.some((s) => s.attributes['db.collection.name'] === 'leads.leads' && s.attributes['db.operation.name'] === 'INSERT')).toBe(true)
    expect(db.some((s) => s.attributes['db.collection.name'] === 'platform.outbox')).toBe(true)
    checkSpans(spans)
  })

  it('hledání s e-mailem v dotazu a chyba 4xx nenesou hodnoty, 404 mimo kontrakt nemá trasu ani URL', async () => {
    exporter.reset()
    expect((await t.app.inject({ method: 'GET', url: `/v1/search?q=${encodeURIComponent(EMAIL)}`, headers: { authorization: sales } })).statusCode).toBe(200)
    expect((await t.app.inject({ method: 'GET', url: `/v1/accounts/${EMAIL}`, headers: { authorization: sales } })).statusCode).toBe(422)
    expect((await t.app.inject({ method: 'GET', url: `/v1/kontakt/${EMAIL}?q=${SECRET_QUERY}` })).statusCode).toBe(404)
    const spans = exporter.getFinishedSpans()
    expect(spans.find((s) => s.name === 'GET /v1/search')).toBeDefined()
    const unmatched = spans.find((s) => s.name === 'GET')!
    expect(unmatched.attributes['http.route']).toBeUndefined()
    expect(unmatched.attributes['crm.problem']).toBe('not-found')
    checkSpans(spans)
  })

  it('doručení události odkazuje na stopu požadavku, odběratel má vlastní span', async () => {
    exporter.reset()
    const traceId = randomUUID().replaceAll('-', '')
    await t.app.inject({
      method: 'POST',
      url: '/v1/leads',
      headers: { authorization: sales, 'idempotency-key': randomUUID(), traceparent: `00-${traceId}-0102030405060708-01` },
      payload: { last_name: LAST_NAME, email: EMAIL, source: 'web', owner_id: salesId },
    })
    await t.deliver()
    const consumer = exporter.getFinishedSpans().filter((s) => s.name === 'process lead.created')
    expect(consumer.length).toBeGreaterThan(0)
    const linked = consumer.find((s) => s.links.some((l) => l.context.traceId === traceId))!
    expect(linked).toBeDefined()
    expect(linked.spanContext().traceId).not.toBe(traceId)
    expect(linked.attributes).toMatchObject({ 'messaging.destination.name': 'lead.created', 'messaging.system': 'crm.outbox' })
    const handlers = exporter.getFinishedSpans().filter((s) => s.parentSpanContext?.spanId === linked.spanContext().spanId && s.attributes['crm.event.handler'])
    expect(handlers.length).toBeGreaterThan(0)
    checkSpans(exporter.getFinishedSpans())
  })

  it('běh úlohy plánovače je stopa s dotazy, relay bez práce spany nevytváří', async () => {
    exporter.reset()
    await t.deliver()
    expect(exporter.getFinishedSpans()).toEqual([])
    await t.scheduler.run('platform.housekeeping')
    const job = exporter.getFinishedSpans().find((s) => s.name === 'job platform.housekeeping')!
    expect(job.attributes['crm.job.name']).toBe('platform.housekeeping')
    expect(typeof job.attributes['crm.job.items']).toBe('number')
    expect(exporter.getFinishedSpans().some((s) => s.parentSpanContext?.spanId === job.spanContext().spanId && s.attributes['db.operation.name'] === 'DELETE')).toBe(true)
    checkSpans(exporter.getFinishedSpans())
  })

  it('odchozí fetch i node:http pošlou traceparent, span nese jen hostitele, port a stav', async () => {
    exporter.reset()
    received.length = 0
    await withSpan('test', { root: true }, async () => {
      const res = await fetch(`http://127.0.0.1:${port}/admin/users/${EMAIL}?email=${SECRET_QUERY}`, { headers: { authorization: 'Bearer eyJtajne' } })
      await res.text()
      await new Promise<void>((resolve, reject) =>
        get(`http://127.0.0.1:${port}/bucket/${EMAIL}?X-Amz-Signature=${SECRET_QUERY}`, { headers: { authorization: 'Bearer eyJtajne' } }, (r) => {
          r.resume()
          r.on('end', resolve)
        }).on('error', reject),
      )
    })
    const parent = exporter.getFinishedSpans().find((s) => s.name === 'test')!
    const clients = exporter.getFinishedSpans().filter((s) => s.name === 'GET')
    expect(clients).toHaveLength(2)
    for (const c of clients) {
      expect(c.parentSpanContext?.spanId).toBe(parent.spanContext().spanId)
      expect(c.attributes).toMatchObject({ 'server.address': '127.0.0.1', 'server.port': port, 'http.response.status_code': 200, 'url.scheme': 'http' })
    }
    expect(received).toHaveLength(2)
    for (const h of received) expect(h.traceparent).toMatch(new RegExp(`^00-${parent.spanContext().traceId}-[0-9a-f]{16}-01$`))
    checkSpans(exporter.getFinishedSpans())
    // Bez aktivního spanu odchozí volání span nevytvoří a traceparent nepošle.
    exporter.reset()
    received.length = 0
    await context.with(trace.deleteSpan(context.active()), async () => (await fetch(`http://127.0.0.1:${port}/`)).text())
    expect(exporter.getFinishedSpans()).toEqual([])
    expect(received[0]!.traceparent).toBeUndefined()
  })

  it('JSON log požadavku i logu mimo požadavek nese trace_id a span_id aktivního spanu', async () => {
    logs.length = 0
    const traceId = randomUUID().replaceAll('-', '')
    await logApp.app.inject({ method: 'GET', url: '/v1/users/me', headers: { authorization: sales, traceparent: `00-${traceId}-0102030405060708-01` } })
    const completed = logs.find((l) => l.msg === 'request completed')!
    expect(completed.trace_id).toBe(traceId)
    expect(completed.span_id).toMatch(/^[0-9a-f]{16}$/)
    logs.length = 0
    const span = tracer().startSpan('mimo požadavek')
    context.with(trace.setSpan(context.active(), span), () => logApp.app.log.info('zpráva úlohy'))
    span.end()
    expect(logs[0]).toMatchObject({ msg: 'zpráva úlohy', trace_id: span.spanContext().traceId, span_id: span.spanContext().spanId })
    logApp.app.log.info('bez spanu')
    expect(logs[1]!.trace_id).toBeUndefined()
  })
})
