import diagnostics from 'node:diagnostics_channel'
import type { ClientRequest, IncomingMessage } from 'node:http'
import { propagation, SpanKind, SpanStatusCode, trace, type Attributes, type Context, type Span } from '@opentelemetry/api'
import type { CommonSpanAttributeKey, SpanAttributesOf } from './attributes.js'
import { parentContext } from './context.js'
import { markError } from './errors.js'

type UndiciRequest = { origin?: string | URL; method?: string; addHeader?(name: string, value: string): unknown }

const outgoing = new WeakMap<object, Span>()

function startClientSpan(tracerName: string, method: string, url: URL | null): { span: Span; ctx: Context } | null {
  const parent = parentContext()
  if (!parent) return null
  const attributes: SpanAttributesOf<CommonSpanAttributeKey> = { 'http.request.method': method.toUpperCase() }
  if (url) {
    attributes['server.address'] = url.hostname
    attributes['server.port'] = Number(url.port || (url.protocol === 'https:' ? 443 : 80))
    attributes['url.scheme'] = url.protocol.replace(':', '')
  }
  const span = trace.getTracer(tracerName).startSpan(method.toUpperCase(), { kind: SpanKind.CLIENT, attributes: attributes as Attributes }, parent)
  return { span, ctx: trace.setSpan(parent, span) }
}

function endClientSpan(request: object, status: number | null, error?: unknown) {
  const span = outgoing.get(request)
  if (!span) return
  outgoing.delete(request)
  if (status !== null) {
    span.setAttribute('http.response.status_code', status)
    if (status >= 400) {
      span.setAttribute('error.type', String(status))
      span.setStatus({ code: SpanStatusCode.ERROR })
    }
  }
  if (error !== undefined) markError(span, error)
  span.end()
}

const originUrl = (origin: string | URL | undefined): URL | null => {
  try {
    return origin ? new URL(String(origin)) : null
  } catch {
    return null
  }
}

// Odchozí volání přes fetch (undici: Keycloak, CRM, adaptéry importu) a přes node:http a node:https (AWS SDK pro S3,
// transport brány odchozích volání @crm/outbound-gateway k SES, SNS a příjemcům webhooků) přes diagnostics_channel
// Node.js, bez nahrazování modulů. Do požadavku se přidá traceparent, do spanu jen metoda, hostitel, port a stavový kód.
// Odběratel nesmí vyhodit chybu, protože by shodil proces, proto vše kontroluje předem. Vrací zrušení odběru.
export function subscribeOutgoingHttp(tracerName: string): () => void {
  const unsubscribers: (() => void)[] = []
  const sub = (name: string, fn: (message: unknown) => void) => {
    diagnostics.subscribe(name, fn)
    unsubscribers.push(() => diagnostics.unsubscribe(name, fn))
  }
  sub('undici:request:create', (message) => {
    const request = (message as { request: UndiciRequest }).request
    const started = startClientSpan(tracerName, request.method ?? 'GET', originUrl(request.origin))
    if (!started) return
    outgoing.set(request, started.span)
    if (typeof request.addHeader === 'function') propagation.inject(started.ctx, request, { set: (r, k, v) => void r.addHeader!(k, v) })
  })
  sub('undici:request:headers', (message) => {
    const m = message as { request: object; response: { statusCode: number } }
    endClientSpan(m.request, m.response.statusCode)
  })
  sub('undici:request:error', (message) => {
    const m = message as { request: object; error: unknown }
    endClientSpan(m.request, null, m.error)
  })
  sub('http.client.request.created', (message) => {
    const request = (message as { request: ClientRequest }).request
    // Hlavička Host nese port, pokud není výchozí pro protokol. Cesta a dotaz se nečtou.
    const host = request.getHeader('host')
    const started = startClientSpan(tracerName, request.method, originUrl(`${request.protocol}//${typeof host === 'string' ? host : request.host}`))
    if (!started) return
    outgoing.set(request, started.span)
    if (!request.headersSent) propagation.inject(started.ctx, request, { set: (r, k, v) => void r.setHeader(k, v) })
  })
  sub('http.client.response.finish', (message) => {
    const m = message as { request: ClientRequest; response: IncomingMessage }
    endClientSpan(m.request, m.response.statusCode ?? null)
  })
  sub('http.client.request.error', (message) => {
    const m = message as { request: ClientRequest; error: unknown }
    endClientSpan(m.request, null, m.error)
  })
  return () => {
    for (const u of unsubscribers.splice(0)) u()
  }
}
