import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { InMemorySpanExporter, type ReadableSpan } from '@opentelemetry/sdk-trace'
import { SPAN_ATTRIBUTES, startTracing, summarizeSql, type Tracing } from '../src/platform/tracing.js'
import { ALLOWED_ORIGIN, createTestEnv, seedForm, solvePow, TENANT, type TestEnv } from './helpers.js'

// Trasování přes veřejný host, outbox, worker a bránu odesílání bez osobních údajů (ADR-323).
const EMAIL = 'zdenka.stopova@example.cz'
const forbidden = (s: string, extra: string[]) => [EMAIL, 'zdenka', 'example.cz', TENANT, ...extra].filter((p) => s.toLowerCase().includes(p.toLowerCase()))

function checkSpans(spans: ReadableSpan[], extra: string[]) {
  const allowed = new Set<string>(SPAN_ATTRIBUTES)
  for (const s of spans) {
    for (const key of Object.keys(s.attributes)) expect(allowed, `atribut ${key} spanu ${s.name}`).toContain(key)
    expect(forbidden(s.name, extra), `název spanu ${s.name}`).toEqual([])
    for (const [key, value] of Object.entries(s.attributes)) expect(forbidden(String(value), extra), `atribut ${key} spanu ${s.name}`).toEqual([])
    expect(s.events, `události spanu ${s.name}`).toEqual([])
  }
}

describe('souhrn dotazu SQL bez hodnot', () => {
  it('vrací operaci a tabulku, literály a parametry vynechá', () => {
    expect(summarizeSql('select "id" from "audience"."subscribers" where "email" = $1')).toEqual({ operation: 'SELECT', collection: 'audience.subscribers' })
    expect(summarizeSql(`SELECT set_config('marketing.tenant_id', $1, true)`)).toEqual({ operation: 'SELECT' })
    expect(summarizeSql('WITH picked AS MATERIALIZED (SELECT 1) UPDATE delivery.outgoing o SET status = $1')).toEqual({ operation: 'WITH' })
  })

  it('neplatná konfigurace zastaví start a bez sběrače se neexportuje', async () => {
    const off = startTracing({ env: {} })
    expect(off.exporting).toBe(false)
    await off.shutdown()
    expect(() => startTracing({ env: { OTEL_TRACES_SAMPLER: 'nesmysl' } })).toThrow(/OTEL_TRACES_SAMPLER/)
    expect(() => startTracing({ env: { OTEL_PROPAGATORS: 'tracecontext,baggage' } })).toThrow(/OTEL_PROPAGATORS/)
  })
})

describe('trasování přihlášení k odběru až po odeslání potvrzení', () => {
  const exporter = new InMemorySpanExporter()
  let tracing: Tracing
  let env: TestEnv
  beforeAll(async () => {
    tracing = startTracing({ env: {}, exporter })
    env = await createTestEnv()
  })
  afterAll(async () => {
    await env.dispose()
    await tracing.shutdown()
  })

  it('požadavek navazuje na traceparent, odeslání potvrzení je samostatná stopa s odkazem a žádný span nenese adresu ani token', async () => {
    const pub = await env.app('public')
    const form = await seedForm(env)
    await env.tx((tx) => tx.insertInto('settings.policies').values([{ tenant_id: TENANT, key: 'form_min_fill_seconds', value: '0', changed_by: null }, { tenant_id: TENANT, key: 'form_pow_difficulty', value: '8', changed_by: null }]).execute())
    const c = (await pub.inject({ method: 'GET', url: `/v1/public/forms/${form.formKey}/challenge`, headers: { origin: ALLOWED_ORIGIN } })).json()
    exporter.reset()
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736'
    const res = await pub.inject({
      method: 'POST',
      url: `/v1/public/forms/${form.formKey}/submissions`,
      headers: { origin: ALLOWED_ORIGIN, 'content-type': 'application/json', traceparent: `00-${traceId}-00f067aa0ba902b7-01` },
      payload: { email: EMAIL, purposes: ['newsletter'], token: c.token, pow: solvePow(c.token, c.pow_difficulty) },
    })
    expect(res.statusCode).toBe(202)
    await env.drain()
    expect(env.transport.sent.length).toBe(1)
    const spans = exporter.getFinishedSpans()
    checkSpans(spans, [form.formKey, c.token])

    const server = spans.find((s) => s.attributes['marketing.operation_id'] === 'submitForm')!
    expect(server.spanContext().traceId).toBe(traceId)
    expect(server.attributes['http.route']).toBe('/v1/public/forms/:form_key/submissions')
    expect(server.attributes['http.response.status_code']).toBe(202)
    expect(spans.some((s) => s.spanContext().traceId === traceId && s.attributes['db.system.name'] === 'postgresql')).toBe(true)

    const send = spans.find((s) => s.name === 'send delivery.doi_confirmation')!
    expect(send.attributes['marketing.delivery.outcome']).toBe('sent')
    expect(send.attributes['marketing.delivery.stream']).toBe('transactional')
    expect(send.spanContext().traceId).not.toBe(traceId)
    expect(send.links.map((l) => l.context.traceId)).toEqual([traceId])
    // Kontroly souhlasu a potlačení těsně před odesláním jsou potomci spanu odeslání.
    expect(spans.some((s) => s.parentSpanContext?.spanId === send.spanContext().spanId && s.attributes['db.collection.name'] === 'delivery.suppressions')).toBe(true)
  })
})
