import { createServer, get, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { COMMON_SPAN_ATTRIBUTES, context, currentTraceparent, defineTracing, linkFromTraceparent, SpanKind, summarizeSql, trace, traceLogFields, type Tracing } from '../src/index.js'
import { InMemorySpanExporter, type ReadableSpan } from '../src/testing.js'

// Společná implementace trasování CRM a Marketingu (ADR-330 až ADR-333). Aplikace mají vlastní testy, které posílají
// osobní údaje skutečnými požadavky (apps/api/test/tracing.test.ts, apps/marketing-api/test/tracing.test.ts).

const EMAIL = 'zdenka.prochazkova@example.cz'
const SECRET = 'tajna-hodnota-dotazu'
const errorForLog = (e: unknown) => ({ type: (e as Error).name })
const app = defineTracing({ serviceName: 'test-app', attributePrefix: 'test.', attributes: ['test.job.name', 'test.problem'], errorForLog })

function checkSpans(spans: ReadableSpan[]) {
  const allowed = new Set<string>(app.spanAttributes)
  for (const s of spans) {
    for (const key of Object.keys(s.attributes)) expect(allowed, `atribut ${key} spanu ${s.name}`).toContain(key)
    for (const [key, value] of Object.entries(s.attributes)) expect(String(value), `atribut ${key}`).not.toMatch(/zdenka|tajna|Bearer|eyJ/i)
    expect(s.name).not.toMatch(/zdenka|tajna/i)
    expect(s.events, `události spanu ${s.name}`).toEqual([])
  }
}

describe('povolený seznam atributů', () => {
  it('spojí společné klíče balíčku s vlastními klíči aplikace', () => {
    expect(app.spanAttributes).toEqual([...COMMON_SPAN_ATTRIBUTES, 'test.job.name', 'test.problem'])
    expect(Object.isFrozen(app.spanAttributes)).toBe(true)
  })

  it('odmítne klíč bez prefixu aplikace, společný klíč, duplikát, neplatný tvar a neplatný prefix', () => {
    const def = (prefix: string, attributes: string[], serviceName = 'test-app') => () => defineTracing({ serviceName, attributePrefix: prefix, attributes, errorForLog })
    expect(def('test.', ['crm.job.name'])).toThrow(/prefixem aplikace test\./)
    expect(def('test.', ['http.route'])).toThrow(/společný klíč/)
    expect(def('test.', ['test.a', 'test.a'])).toThrow(/dvakrát/)
    expect(def('test.', ['test.Email'])).toThrow(/tvar klíče/)
    expect(def('test.', ['test.'])).toThrow(/tvar klíče/)
    expect(def('test', ['test.a'])).toThrow(/prefix atributů/)
    expect(def('test.', ['test.a'], 'Test App')).toThrow(/název služby/)
  })
})

describe('souhrn dotazu SQL bez hodnot', () => {
  it('vrací operaci a tabulku, literály a parametry vynechá', () => {
    expect(summarizeSql('select "id" from "core"."contacts" where "email" = $1')).toEqual({ operation: 'SELECT', collection: 'core.contacts' })
    expect(summarizeSql('insert into "platform"."outbox" ("event_id") values ($1)')).toEqual({ operation: 'INSERT', collection: 'platform.outbox' })
    expect(summarizeSql('update leads set "last_name" = $1')).toEqual({ operation: 'UPDATE', collection: 'leads' })
    expect(summarizeSql('delete from delivery.outgoing where id = $1')).toEqual({ operation: 'DELETE', collection: 'delivery.outgoing' })
    expect(summarizeSql(`SELECT 'from jan.novak' AS x`)).toEqual({ operation: 'SELECT' })
    expect(summarizeSql(`SELECT $tag$ from jan.novak $tag$`)).toEqual({ operation: 'SELECT' })
    expect(summarizeSql('WITH picked AS MATERIALIZED (SELECT 1) UPDATE delivery.outgoing o SET status = $1')).toEqual({ operation: 'WITH' })
    expect(summarizeSql('1')).toEqual({ operation: 'OTHER' })
  })
})

describe('konfigurace z proměnných OTEL_*', () => {
  it('bez adresy sběrače neexportuje, neplatná hodnota zastaví start, vypnuté SDK nic nekontroluje', async () => {
    const off = app.startTracing({ env: {} })
    expect(off.exporting).toBe(false)
    await off.shutdown()
    const none = app.startTracing({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:1', OTEL_TRACES_EXPORTER: 'none' } })
    expect(none.exporting).toBe(false)
    await none.shutdown()
    expect(app.startTracing({ env: { OTEL_SDK_DISABLED: 'TRUE', OTEL_TRACES_SAMPLER: 'nesmysl' } }).exporting).toBe(false)
    expect(() => app.startTracing({ env: { OTEL_TRACES_SAMPLER: 'nesmysl' } })).toThrow(/OTEL_TRACES_SAMPLER/)
    expect(() => app.startTracing({ env: { OTEL_TRACES_SAMPLER: 'traceidratio', OTEL_TRACES_SAMPLER_ARG: '2' } })).toThrow(/OTEL_TRACES_SAMPLER_ARG/)
    expect(() => app.startTracing({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://x', OTEL_EXPORTER_OTLP_PROTOCOL: 'grpc' } })).toThrow(/test-app exportuje jen http\/protobuf/)
    expect(() => app.startTracing({ env: { OTEL_TRACES_EXPORTER: 'zipkin' } })).toThrow(/OTEL_TRACES_EXPORTER/)
    expect(() => app.startTracing({ env: { OTEL_PROPAGATORS: 'tracecontext,baggage' } })).toThrow(/OTEL_PROPAGATORS/)
    expect(() => app.startTracing({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://x', OTEL_BSP_MAX_QUEUE_SIZE: '0' } })).toThrow(/OTEL_BSP_MAX_QUEUE_SIZE/)
  })

  it('chyba exportu jde do logu aplikace přes její funkci pro chyby a aplikace běží dál', async () => {
    // Sběrač, který export odmítne stavem 400. Chyba bez opakování dorazí hned, nedostupný sběrač by čekal na opakování.
    const collector = createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        res.statusCode = 400
        res.end()
      })
    })
    await new Promise<void>((r) => collector.listen(0, '127.0.0.1', r))
    const entries: unknown[] = []
    const log = { warn: (o: Record<string, unknown>, m: string) => void entries.push([m, o]), error: (o: Record<string, unknown>, m: string) => void entries.push([m, o]) }
    const on = app.startTracing({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${(collector.address() as AddressInfo).port}/`, OTEL_BSP_SCHEDULE_DELAY: '50' }, log })
    try {
      expect(on.exporting).toBe(true)
      app.tracer().startSpan('zkouška').end()
      for (let i = 0; i < 40 && !entries.length; i++) await new Promise((r) => setTimeout(r, 50))
      expect(JSON.stringify(entries)).toContain('OpenTelemetry')
    } finally {
      await on.shutdown()
      collector.close()
    }
  })
})

describe('spany a propagace traceparent', () => {
  const exporter = new InMemorySpanExporter()
  let tracing: Tracing
  let server: Server
  let port = 0
  const received: IncomingHttpHeaders[] = []

  beforeAll(async () => {
    tracing = app.startTracing({ env: {}, exporter })
    server = createServer((req, res) => {
      received.push(req.headers)
      res.statusCode = req.url?.startsWith('/chyba') ? 503 : 200
      res.end('{}')
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    port = (server.address() as AddressInfo).port
  })
  afterAll(async () => {
    server?.close()
    await tracing?.shutdown()
  })

  it('span požadavku navazuje na traceparent, baggage ignoruje a chybu 5xx označí typem problému', () => {
    exporter.reset()
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736'
    const { span, ctx } = app.startServerSpan({
      method: 'POST',
      route: '/v1/leads',
      headers: { traceparent: `00-${traceId}-00f067aa0ba902b7-01`, baggage: `email=${EMAIL}` },
      scheme: 'http',
      httpVersion: '1.1',
      attributes: { 'test.job.name': 'x' },
    })
    expect(trace.getSpan(ctx)).toBe(span)
    app.endServerSpan(span, { status: 503, problem: 'module-disabled', attributes: { 'test.problem': 'module-disabled' } })
    const unmatched = app.startServerSpan({ method: 'GET', route: undefined, headers: {}, scheme: 'http', httpVersion: '1.1' })
    app.endServerSpan(unmatched.span, { status: null })
    const ok = app.startServerSpan({ method: 'GET', route: '/v1/me', headers: {}, scheme: 'http', httpVersion: '1.1' })
    app.endServerSpan(ok.span, { status: 404, problem: 'not-found' })
    const [first, second, third] = exporter.getFinishedSpans()
    expect(first!.name).toBe('POST /v1/leads')
    expect(first!.kind).toBe(SpanKind.SERVER)
    expect(first!.spanContext().traceId).toBe(traceId)
    expect(first!.parentSpanContext?.spanId).toBe('00f067aa0ba902b7')
    expect(first!.attributes).toMatchObject({ 'http.route': '/v1/leads', 'http.response.status_code': 503, 'error.type': 'module-disabled', 'test.problem': 'module-disabled' })
    expect(first!.status.code).toBe(2)
    expect(second!.name).toBe('GET')
    expect(second!.attributes['http.route']).toBeUndefined()
    expect(second!.attributes['error.type']).toBe('aborted')
    expect(third!.attributes['error.type']).toBeUndefined()
    expect(third!.status.code).toBe(0)
    checkSpans(exporter.getFinishedSpans())
  })

  it('withSpan označí chybu typem a kódem bez textu výjimky a traceparent uložený u položky dá odkaz', async () => {
    exporter.reset()
    let stored: string | null = null
    const failure = Object.assign(new Error(`selhalo pro ${EMAIL}`), { code: '23505' })
    await expect(
      app.withSpan('zápis', { root: true }, async () => {
        stored = currentTraceparent()
        expect(traceLogFields().trace_id).toMatch(/^[0-9a-f]{32}$/)
        throw failure
      }),
    ).rejects.toBe(failure)
    const writer = exporter.getFinishedSpans()[0]!
    expect(writer.attributes['error.type']).toBe('DatabaseError:23505')
    expect(stored).toBe(`00-${writer.spanContext().traceId}-${writer.spanContext().spanId}-01`)
    await app.withSpan('process položka', { kind: SpanKind.CONSUMER, root: true, links: linkFromTraceparent(stored), attributes: { 'messaging.system': 'postgresql' } }, async () => {})
    const consumer = exporter.getFinishedSpans()[1]!
    expect(consumer.spanContext().traceId).not.toBe(writer.spanContext().traceId)
    expect(consumer.links.map((l) => l.context.spanId)).toEqual([writer.spanContext().spanId])
    // Kód s dvojtečkou nemá tvar kódu a do error.type se nedostane.
    await app.withSpan('jiná chyba', {}, async () => Promise.reject(Object.assign(new TypeError('x'), { code: 'a:b' }))).catch(() => {})
    expect(exporter.getFinishedSpans()[2]!.attributes['error.type']).toBe('TypeError')
    expect(linkFromTraceparent('nesmysl')).toEqual([])
    expect(linkFromTraceparent(null)).toEqual([])
    expect(currentTraceparent()).toBeNull()
    checkSpans(exporter.getFinishedSpans())
  })

  it('odchozí fetch i node:http pošlou traceparent a span nese jen hostitele, port a stav', async () => {
    exporter.reset()
    received.length = 0
    await app.withSpan('test', { root: true }, async () => {
      await (await fetch(`http://127.0.0.1:${port}/admin/users/${EMAIL}?q=${SECRET}`, { headers: { authorization: 'Bearer eyJtajne' } })).text()
      await new Promise<void>((resolve, reject) =>
        get(`http://127.0.0.1:${port}/chyba/${EMAIL}?X-Amz-Signature=${SECRET}`, (r) => {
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
      expect(c.attributes).toMatchObject({ 'server.address': '127.0.0.1', 'server.port': port, 'url.scheme': 'http' })
    }
    expect(clients.map((c) => c.attributes['http.response.status_code']).sort()).toEqual([200, 503])
    expect(clients.find((c) => c.attributes['http.response.status_code'] === 503)!.attributes['error.type']).toBe('503')
    for (const h of received) expect(h.traceparent).toMatch(new RegExp(`^00-${parent.spanContext().traceId}-[0-9a-f]{16}-01$`))
    checkSpans(exporter.getFinishedSpans())
    // Bez aktivního spanu odchozí volání span nevytvoří a traceparent nepošle.
    exporter.reset()
    received.length = 0
    await context.with(trace.deleteSpan(context.active()), async () => (await fetch(`http://127.0.0.1:${port}/`)).text())
    expect(exporter.getFinishedSpans()).toEqual([])
    expect(received[0]!.traceparent).toBeUndefined()
  })

  it('dotaz do Postgresu má span s operací a tabulkou jen pod aktivním spanem, chyba nese SQLSTATE', async () => {
    exporter.reset()
    const calls: unknown[][] = []
    const client = {
      query: (...args: unknown[]) => {
        calls.push(args)
        if (typeof args.at(-1) === 'function') return undefined
        return String(args[0]).startsWith('insert') ? Promise.reject(Object.assign(new Error(`duplicitní ${EMAIL}`), { code: '23505' })) : Promise.resolve({ rows: [] })
      },
    }
    app.instrumentPgClient(client, { address: 'db.local', port: 5432 })
    app.instrumentPgClient(client, { address: 'jiny', port: 1 })
    await client.query('select 1 from core.contacts where email = $1', [EMAIL])
    expect(exporter.getFinishedSpans()).toEqual([])
    await app.withSpan('úloha', { root: true }, async () => {
      await client.query('select id from "core"."contacts" where email = $1', [EMAIL])
      await (client.query('insert into core.contacts (email) values ($1)', [EMAIL]) as Promise<unknown>).catch(() => {})
      client.query('select 1', [], () => {})
    })
    const db = exporter.getFinishedSpans().filter((s) => s.attributes['db.system.name'] === 'postgresql')
    expect(db.map((s) => s.name)).toEqual(['SELECT core.contacts', 'INSERT core.contacts'])
    expect(db[0]!.attributes).toMatchObject({ 'db.operation.name': 'SELECT', 'db.collection.name': 'core.contacts', 'server.address': 'db.local', 'server.port': 5432 })
    expect(db[1]!.attributes).toMatchObject({ 'db.response.status_code': '23505', 'error.type': 'DatabaseError:23505' })
    expect(calls).toHaveLength(4)
    checkSpans(exporter.getFinishedSpans())
  })
})
