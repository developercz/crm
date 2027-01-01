import diagnostics from 'node:diagnostics_channel'
import type { ClientRequest, IncomingMessage } from 'node:http'
import {
  context,
  diag,
  DiagLogLevel,
  propagation,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
  type Context,
  type Link,
  type Span,
} from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { isTracingSuppressed, W3CTraceContextPropagator } from '@opentelemetry/core'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto'
import { defaultResource, envDetector, detectResources, resourceFromAttributes } from '@opentelemetry/resources'
import {
  AlwaysOffSampler,
  AlwaysOnSampler,
  BatchSpanProcessor,
  ParentBasedSampler,
  SimpleSpanProcessor,
  TraceIdRatioBasedSampler,
  TracerProvider,
  type Sampler,
  type SpanExporter,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace'
import { logError } from './errors.js'

// Trasování OpenTelemetry Marketingu bez automatické instrumentace (ADR-323). Stejný způsob jako v CRM
// (apps/api/src/platform/tracing.ts, návrh ADR v docs/provoz/observabilita-slo.md), vlastní kopie, protože aplikace
// nesmí importovat jedna druhou (ADR-222, ADR-246). Spany vytváří jen kód Marketingu: požadavek API, veřejného hostu
// a hostu inbound (app.ts), dotaz do Postgresu (instrumentPgClient), odchozí HTTP přes diagnostics_channel Node.js
// (fetch do CRM a Keycloaku, node:https brány odchozích volání k SES a SNS), zpracování položky inboxu a outboxu
// (queue.ts), odeslání zprávy bránou odesílání (delivery) a běh úlohy plánovače. Atributy jsou jen z povoleného
// seznamu níže a nikdy nenesou těla, adresy příjemců, tokeny, hodnoty parametrů dotazu, hlavičky ani text výjimky.
// Hlídá to test/tracing.test.ts.

export const TRACER_NAME = 'marketing-api'

// Jediné klíče atributů, které spany Marketingu nesou. Nový klíč se přidává sem a do testu, hodnota nesmí být osobní
// údaj ani identifikátor odběratele.
export const SPAN_ATTRIBUTES = [
  // Požadavek: šablona trasy z kontraktu, ne URL (veřejný host má token v dotazu).
  'http.request.method',
  'http.route',
  'http.response.status_code',
  'url.scheme',
  'network.protocol.version',
  // Odchozí HTTP: jen cílový hostitel a port, ne cesta ani dotaz.
  'server.address',
  'server.port',
  // Postgres: operace a tabulka z textu SQL po odstranění literálů, ne text dotazu ani parametry.
  'db.system.name',
  'db.operation.name',
  'db.collection.name',
  'db.response.status_code',
  // Položka inboxu, outboxu nebo fronty brány odesílání: druh a technické id položky bez osobních údajů (ADR-142).
  'messaging.system',
  'messaging.operation.type',
  'messaging.operation.name',
  'messaging.destination.name',
  'messaging.message.id',
  // Brána odesílání: proud, druh zprávy a výsledek jako kód (sent, skipped_suppressed, deferred, failed_throttled).
  'marketing.delivery.stream',
  'marketing.delivery.kind',
  'marketing.delivery.outcome',
  // Úloha plánovače.
  'marketing.job.name',
  // Společné: proces, operace kontraktu, id korelace z auditu (volí server), typ problému a chyby.
  'marketing.process',
  'marketing.operation_id',
  'marketing.correlation_id',
  'marketing.problem',
  'error.type',
] as const

export type SpanAttributeKey = (typeof SPAN_ATTRIBUTES)[number]
export type SpanAttributes = Partial<Record<SpanAttributeKey, string | number | boolean>>

export const tracer = () => trace.getTracer(TRACER_NAME)

export type TracingOptions = {
  env?: Record<string, string | undefined>
  // Exportér místo OTLP z proměnných prostředí, jen pro testy. Spany se pak předávají hned (SimpleSpanProcessor).
  exporter?: SpanExporter
  // Log chyb a varování SDK, například nedostupného sběrače. Bez něj SDK chyby exportu zahodí.
  log?: { warn(obj: Record<string, unknown>, msg: string): void; error(obj: Record<string, unknown>, msg: string): void }
}

export type Tracing = {
  // Zda se spany někam exportují. Bez exportu běží kontext a propagace traceparent, id jsou v logu.
  exporting: boolean
  shutdown(): Promise<void>
}

const SAMPLERS = ['always_on', 'always_off', 'traceidratio', 'parentbased_always_on', 'parentbased_always_off', 'parentbased_traceidratio'] as const

// Vzorkovač podle OTEL_TRACES_SAMPLER a OTEL_TRACES_SAMPLER_ARG. Neznámá hodnota zastaví start, aby překlep tiše
// nevypnul nebo nezapnul vzorkování.
function samplerFrom(env: Record<string, string | undefined>): Sampler {
  const name = (env.OTEL_TRACES_SAMPLER ?? 'parentbased_always_on').trim()
  if (!(SAMPLERS as readonly string[]).includes(name)) throw new Error(`OTEL_TRACES_SAMPLER=${name} není podporovaný, povolené jsou ${SAMPLERS.join(', ')}`)
  const ratio = () => {
    const raw = env.OTEL_TRACES_SAMPLER_ARG
    const value = raw === undefined || raw === '' ? 1 : Number(raw)
    if (!Number.isFinite(value) || value < 0 || value > 1) throw new Error(`OTEL_TRACES_SAMPLER_ARG=${raw} musí být číslo od 0 do 1`)
    return new TraceIdRatioBasedSampler(value)
  }
  const root = name.endsWith('always_on') ? new AlwaysOnSampler() : name.endsWith('always_off') ? new AlwaysOffSampler() : ratio()
  return name.startsWith('parentbased_') ? new ParentBasedSampler({ root }) : root
}

// Export OTLP podle standardních proměnných OTEL_*. Bez OTEL_EXPORTER_OTLP_TRACES_ENDPOINT a OTEL_EXPORTER_OTLP_ENDPOINT
// se nic neexportuje, to je výslovná konfigurace prostředí bez sběrače, ne chyba. Exportér sám čte adresu, hlavičky,
// časový limit, kompresi a certifikáty. Podporovaný protokol je http/protobuf, jiný zastaví start.
function exporterFrom(env: Record<string, string | undefined>): SpanExporter | null {
  const kind = (env.OTEL_TRACES_EXPORTER ?? 'otlp').trim()
  if (kind === 'none') return null
  if (kind !== 'otlp') throw new Error(`OTEL_TRACES_EXPORTER=${kind} není podporovaný, povolené jsou otlp a none`)
  const specific = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT
  const generic = env.OTEL_EXPORTER_OTLP_ENDPOINT
  if (!specific && !generic) return null
  const protocol = (env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL || env.OTEL_EXPORTER_OTLP_PROTOCOL || 'http/protobuf').trim()
  if (protocol !== 'http/protobuf') throw new Error(`OTEL_EXPORTER_OTLP_PROTOCOL=${protocol} není podporovaný, Marketing exportuje jen http/protobuf`)
  // Adresa podle specifikace: proměnná pro stopy platí, jak je, obecná adresa dostane cestu /v1/traces.
  const url = specific || `${generic!.replace(/\/+$/, '')}/v1/traces`
  return new OTLPTraceExporter({ url })
}

// Propagátor podle OTEL_PROPAGATORS. Podporuje jen tracecontext (W3C traceparent) a none. Baggage se nepřijímá ani
// neposílá, protože by z internetu přenášela libovolné hodnoty do logů a k dalším službám.
function propagatorEnabled(env: Record<string, string | undefined>): boolean {
  const list = (env.OTEL_PROPAGATORS ?? 'tracecontext').split(',').map((p) => p.trim()).filter(Boolean)
  for (const p of list) if (p !== 'tracecontext' && p !== 'none') throw new Error(`OTEL_PROPAGATORS=${p} není podporovaný, povolené jsou tracecontext a none`)
  return list.includes('tracecontext')
}

// Nastavení dávkového exportu podle OTEL_BSP_*. SDK 3 proměnné prostředí samo nečte. Neplatná hodnota zastaví start.
function batchOptions(env: Record<string, string | undefined>) {
  const num = (name: string) => {
    const raw = env[name]
    if (raw === undefined || raw.trim() === '') return undefined
    const value = Number(raw)
    if (!Number.isInteger(value) || value <= 0) throw new Error(`${name}=${raw} musí být kladné celé číslo`)
    return value
  }
  const options = {
    scheduledDelayMillis: num('OTEL_BSP_SCHEDULE_DELAY'),
    exportTimeoutMillis: num('OTEL_BSP_EXPORT_TIMEOUT'),
    maxQueueSize: num('OTEL_BSP_MAX_QUEUE_SIZE'),
    maxExportBatchSize: num('OTEL_BSP_MAX_EXPORT_BATCH_SIZE'),
  }
  return Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined))
}

const unsubscribers: (() => void)[] = []

// Spustí trasování a zaregistruje globální poskytovatele, kontext a propagátor. OTEL_SDK_DISABLED=true nechá API
// OpenTelemetry bez SDK: spany jsou neaktivní a aplikace běží beze změny.
export function startTracing(opts: TracingOptions = {}): Tracing {
  const env = opts.env ?? process.env
  if ((env.OTEL_SDK_DISABLED ?? '').trim().toLowerCase() === 'true') return { exporting: false, shutdown: async () => {} }
  const sampler = samplerFrom(env)
  const exporter = opts.exporter ?? exporterFrom(env)
  const propagate = propagatorEnabled(env)
  const resource = defaultResource()
    .merge(resourceFromAttributes({ 'service.name': TRACER_NAME }))
    .merge(detectResources({ detectors: [envDetector] }))
  const spanProcessors: SpanProcessor[] = exporter ? [opts.exporter ? new SimpleSpanProcessor({ exporter }) : new BatchSpanProcessor({ exporter, ...batchOptions(env) })] : []
  const provider = new TracerProvider({ resource, sampler, spanProcessors })
  if (opts.log) {
    const log = opts.log
    // Argumenty SDK jsou chyby exportu a stavové kódy sběrače. Chyba jde do logu jen přes logError (ADR-128).
    const fields = (args: unknown[]) => ({ otel: args.map((a) => (a instanceof Error ? logError(a) : typeof a === 'object' ? '[objekt]' : String(a))) })
    const noop = () => {}
    diag.setLogger(
      { error: (m, ...a) => log.error(fields(a), `OpenTelemetry: ${m}`), warn: (m, ...a) => log.warn(fields(a), `OpenTelemetry: ${m}`), info: noop, debug: noop, verbose: noop },
      { logLevel: DiagLogLevel.WARN, suppressOverrideMessage: true },
    )
  }
  const contextManager = new AsyncLocalStorageContextManager().enable()
  context.setGlobalContextManager(contextManager)
  trace.setGlobalTracerProvider(provider)
  if (propagate) propagation.setGlobalPropagator(new W3CTraceContextPropagator())
  subscribeOutgoingHttp()
  return {
    exporting: exporter !== null,
    async shutdown() {
      for (const u of unsubscribers.splice(0)) u()
      // Chyba odeslání zbylých spanů se vrátí volajícímu, globální registrace se zruší vždy.
      try {
        await provider.shutdown()
      } finally {
        trace.disable()
        propagation.disable()
        diag.disable()
        context.disable()
      }
    },
  }
}

// Span s aktivním kontextem po dobu fn. Chyba nastaví stav ERROR a error.type z typu a kódu chyby, text výjimky se
// do spanu nezapisuje (může nést osobní údaje, ADR-128).
export async function withSpan<T>(
  name: string,
  opts: { kind?: SpanKind; attributes?: SpanAttributes; links?: Link[]; root?: boolean },
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  const parent = opts.root ? ROOT_CONTEXT : context.active()
  const span = tracer().startSpan(name, { kind: opts.kind ?? SpanKind.INTERNAL, attributes: opts.attributes as Attributes, links: opts.links ?? [] }, parent)
  try {
    return await context.with(trace.setSpan(parent, span), () => fn(span))
  } catch (e) {
    markError(span, e)
    throw e
  } finally {
    span.end()
  }
}

const CODE = /^[A-Za-z0-9_.:-]{1,64}$/
const errorCode = (e: unknown): string => {
  const code = (e as { code?: unknown } | null)?.code
  return typeof code === 'string' && CODE.test(code) ? code : ''
}
const errorType = (e: unknown): string => {
  const err = (e ?? {}) as { name?: unknown; code?: unknown }
  if (typeof err.code === 'string' && /^[0-9A-Z]{5}$/.test(err.code)) return 'DatabaseError'
  return typeof err.name === 'string' && CODE.test(err.name) ? err.name : 'Error'
}

export function markError(span: Span, e: unknown) {
  const code = errorCode(e)
  span.setAttribute('error.type', code ? `${errorType(e)}:${code}` : errorType(e))
  span.setStatus({ code: SpanStatusCode.ERROR })
}

// Hodnota traceparent aktivního spanu pro uložení k události v outboxu, nebo null bez aktivního spanu.
export function currentTraceparent(): string | null {
  const span = trace.getSpan(context.active())
  if (!span || !span.spanContext().traceId || !trace.isSpanContextValid(span.spanContext())) return null
  const carrier: Record<string, string> = {}
  new W3CTraceContextPropagator().inject(context.active(), carrier, { set: (c, k, v) => void (c[k] = v) })
  return carrier.traceparent ?? null
}

// Odkaz na span, který událost zapsal. Doručení je asynchronní, proto odkaz a ne rodič (sémantické konvence messaging).
export function linkFromTraceparent(traceparent: string | null): Link[] {
  if (!traceparent) return []
  const ctx = new W3CTraceContextPropagator().extract(ROOT_CONTEXT, { traceparent }, { get: (c, k) => c[k as 'traceparent'], keys: (c) => Object.keys(c) })
  const sc = trace.getSpanContext(ctx)
  return sc && trace.isSpanContextValid(sc) ? [{ context: sc }] : []
}

// Id stopy a spanu pro JSON log. Prázdný objekt bez aktivního platného spanu.
export function traceLogFields(span: Span | undefined = trace.getSpan(context.active())): { trace_id?: string; span_id?: string } {
  const sc = span?.spanContext()
  return sc && trace.isSpanContextValid(sc) ? { trace_id: sc.traceId, span_id: sc.spanId } : {}
}

// Span vzniká jen pod aktivním spanem požadavku, události nebo úlohy. Dotazy relay a plánovače bez práce (každou
// sekundu) by jinak zahltily sběrač samostatnými stopami. Potlačené trasování (export spanů) se nesleduje.
function parentContext(): Context | null {
  const active = context.active()
  if (isTracingSuppressed(active) || !trace.getSpan(active)) return null
  return active
}

// --- Postgres ---

const SQL_LITERAL = /'(?:[^']|'')*'|\$([A-Za-z_]*)\$[\s\S]*?\$\1\$/g
const IDENT = '"?([a-z_][a-z0-9_]*)"?'
const TARGET: Record<string, RegExp> = {
  select: new RegExp(`\\bfrom\\s+${IDENT}(?:\\.${IDENT})?`, 'i'),
  delete: new RegExp(`\\bfrom\\s+${IDENT}(?:\\.${IDENT})?`, 'i'),
  insert: new RegExp(`\\binto\\s+${IDENT}(?:\\.${IDENT})?`, 'i'),
  update: new RegExp(`^\\s*update\\s+${IDENT}(?:\\.${IDENT})?`, 'i'),
}

// Operace a první tabulka dotazu. Literály se nejdřív odstraní, takže výsledek tvoří jen klíčové slovo a identifikátory
// tvaru [a-z_][a-z0-9_]*, ne hodnoty. Kysely posílá hodnoty jako parametry $1, ty se do spanu nedostanou vůbec.
export function summarizeSql(text: string): { operation: string; collection?: string } {
  const sqlText = text.replace(SQL_LITERAL, "''")
  const first = /^\s*([a-z]+)/i.exec(sqlText)?.[1]?.toLowerCase() ?? 'other'
  const operation = /^[a-z]{2,16}$/.test(first) ? first.toUpperCase() : 'OTHER'
  const m = TARGET[first]?.exec(sqlText)
  if (!m) return { operation }
  return { operation, collection: m[2] ? `${m[1]}.${m[2]}` : m[1] }
}

const instrumented = Symbol('marketing.tracing.pg')
type QueryFn = (...args: unknown[]) => unknown

// Obalí query klienta poolu spanem. Volá se z události connect poolu, takže pokryje každé spojení. Volání s callbackem
// nebo s objektem dotazu (kurzor) projde beze změny, Kysely používá query(text, parametry) s Promise.
export function instrumentPgClient(client: { query: QueryFn; [instrumented]?: boolean }, server: { address?: string; port?: number }) {
  if (client[instrumented]) return
  client[instrumented] = true
  const original = client.query.bind(client)
  client.query = (...args: unknown[]) => {
    const parent = parentContext()
    if (!parent || typeof args[0] !== 'string' || args.some((a) => typeof a === 'function')) return original(...args)
    const { operation, collection } = summarizeSql(args[0])
    const attributes: SpanAttributes = { 'db.system.name': 'postgresql', 'db.operation.name': operation }
    if (collection) attributes['db.collection.name'] = collection
    if (server.address) attributes['server.address'] = server.address
    if (server.port) attributes['server.port'] = server.port
    const span = tracer().startSpan(collection ? `${operation} ${collection}` : operation, { kind: SpanKind.CLIENT, attributes: attributes as Attributes }, parent)
    const result = context.with(trace.setSpan(parent, span), () => original(...args)) as Promise<unknown>
    return result.then(
      (r) => {
        span.end()
        return r
      },
      (e: unknown) => {
        const code = errorCode(e)
        if (code) span.setAttribute('db.response.status_code', code)
        markError(span, e)
        span.end()
        throw e
      },
    )
  }
}

// --- Odchozí HTTP ---

type UndiciRequest = { origin?: string | URL; method?: string; addHeader?(name: string, value: string): unknown }

const outgoing = new WeakMap<object, Span>()

function startClientSpan(method: string, url: URL | null): { span: Span; ctx: Context } | null {
  const parent = parentContext()
  if (!parent) return null
  const attributes: SpanAttributes = { 'http.request.method': method.toUpperCase() }
  if (url) {
    attributes['server.address'] = url.hostname
    attributes['server.port'] = Number(url.port || (url.protocol === 'https:' ? 443 : 80))
    attributes['url.scheme'] = url.protocol.replace(':', '')
  }
  const span = tracer().startSpan(method.toUpperCase(), { kind: SpanKind.CLIENT, attributes: attributes as Attributes }, parent)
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

// Odchozí volání přes fetch (undici: CRM, Keycloak) a přes node:https (brána odchozích volání k SES a SNS, S3 deníků) přes
// diagnostics_channel Node.js, bez nahrazování modulů. Do požadavku se přidá traceparent, do spanu jen metoda,
// hostitel, port a stavový kód. Odběratel nesmí vyhodit chybu, protože by shodil proces, proto vše kontroluje předem.
function subscribeOutgoingHttp() {
  const sub = (name: string, fn: (message: unknown) => void) => {
    diagnostics.subscribe(name, fn)
    unsubscribers.push(() => diagnostics.unsubscribe(name, fn))
  }
  sub('undici:request:create', (message) => {
    const request = (message as { request: UndiciRequest }).request
    const started = startClientSpan(request.method ?? 'GET', originUrl(request.origin))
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
    const started = startClientSpan(request.method, originUrl(`${request.protocol}//${typeof host === 'string' ? host : request.host}`))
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
}
