import { context, propagation, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace, type Attributes, type Context, type Link, type Span, type Tracer } from '@opentelemetry/api'
import { checkAppAttributes, type CommonSpanAttributeKey, type SpanAttributesOf } from './attributes.js'
import { markError } from './errors.js'
import { instrumentPg, type PgServer } from './pg.js'
import { startSdk, type Tracing, type TracingOptions } from './sdk.js'

export type TracingConfig<K extends string> = {
  // Název traceru a výchozí service.name (crm-api, marketing-api).
  serviceName: string
  // Prefix vlastních klíčů aplikace, například crm. nebo marketing. (ADR-331).
  attributePrefix: string
  // Vlastní klíče atributů aplikace. Společné klíče dodává balíček.
  attributes: readonly K[]
  // Chyba SDK do logu bez osobních údajů, logError aplikace (ADR-128).
  errorForLog: (e: unknown) => Record<string, unknown>
}

export type SpanOptions<A> = { kind?: SpanKind; attributes?: A; links?: Link[]; root?: boolean }

export type ServerSpanInput<A> = {
  method: string
  // Šablona trasy z kontraktu, nikdy URL. Bez šablony (trasa mimo kontrakt) se do spanu nedává.
  route?: string | undefined
  headers: Record<string, string | string[] | undefined>
  scheme: string
  httpVersion: string
  attributes?: A
}

export type AppTracing<K extends string> = {
  // Povolený seznam: společné klíče balíčku a vlastní klíče aplikace.
  spanAttributes: readonly (CommonSpanAttributeKey | K)[]
  serviceName: string
  tracer(): Tracer
  startTracing(opts?: TracingOptions): Tracing
  withSpan<T>(name: string, opts: SpanOptions<SpanAttributesOf<CommonSpanAttributeKey | K>>, fn: (span: Span) => Promise<T>): Promise<T>
  startServerSpan(input: ServerSpanInput<SpanAttributesOf<CommonSpanAttributeKey | K>>): { span: Span; ctx: Context }
  endServerSpan(span: Span, end: { status: number | null; problem?: string | undefined; attributes?: SpanAttributesOf<CommonSpanAttributeKey | K> }): void
  instrumentPgClient(client: { query: (...args: unknown[]) => unknown }, server: PgServer): void
}

// Trasování aplikace nad společnou implementací (ADR-330). Aplikace dodá název služby, prefix a vlastní klíče atributů,
// balíček ověří jejich tvar a vrátí funkce s typy omezenými na povolený seznam. Chyba v seznamu zastaví start.
export function defineTracing<const K extends string>(config: TracingConfig<K>): AppTracing<K> {
  const spanAttributes = checkAppAttributes(config.attributePrefix, config.attributes) as (CommonSpanAttributeKey | K)[]
  const name = config.serviceName
  if (!/^[a-z][a-z0-9-]{1,62}$/.test(name)) throw new Error(`název služby ${name} musí být malými písmeny s pomlčkou`)
  const tracer = () => trace.getTracer(name)
  return {
    spanAttributes: Object.freeze(spanAttributes),
    serviceName: name,
    tracer,
    startTracing: (opts) => startSdk({ serviceName: name, errorForLog: config.errorForLog }, opts),
    // Span s aktivním kontextem po dobu fn. Chyba nastaví stav ERROR a error.type z typu a kódu chyby, text výjimky se
    // do spanu nezapisuje (může nést osobní údaje, ADR-128).
    async withSpan(spanName, opts, fn) {
      const parent = opts.root ? ROOT_CONTEXT : context.active()
      const span = tracer().startSpan(spanName, { kind: opts.kind ?? SpanKind.INTERNAL, attributes: opts.attributes as Attributes, links: opts.links ?? [] }, parent)
      try {
        return await context.with(trace.setSpan(parent, span), () => fn(span))
      } catch (e) {
        markError(span, e)
        throw e
      } finally {
        span.end()
      }
    },
    // Span požadavku s rodičem z hlavičky traceparent (W3C). Název a atributy jen ze šablony trasy, ne z URL, dotazu,
    // těla ani hlaviček.
    startServerSpan(input) {
      const parent = propagation.extract(ROOT_CONTEXT, input.headers)
      const attributes: Record<string, string | number | boolean> = {
        'http.request.method': input.method,
        'url.scheme': input.scheme,
        'network.protocol.version': input.httpVersion,
        ...(input.attributes as Record<string, string | number | boolean> | undefined),
      }
      if (input.route) attributes['http.route'] = input.route
      const span = tracer().startSpan(input.route ? `${input.method} ${input.route}` : input.method, { kind: SpanKind.SERVER, attributes }, parent)
      return { span, ctx: trace.setSpan(parent, span) }
    },
    // Konec spanu požadavku. Přerušený požadavek (status null) je chyba aborted, 5xx chyba s typem problému nebo kódem
    // stavu, 4xx chybou serveru není.
    endServerSpan(span, end) {
      for (const [k, v] of Object.entries(end.attributes ?? {})) if (v !== undefined) span.setAttribute(k, v)
      if (end.status === null) {
        span.setAttribute('error.type', 'aborted')
        span.setStatus({ code: SpanStatusCode.ERROR })
      } else {
        span.setAttribute('http.response.status_code', end.status)
        if (end.status >= 500) {
          span.setAttribute('error.type', end.problem ?? String(end.status))
          span.setStatus({ code: SpanStatusCode.ERROR })
        }
      }
      span.end()
    },
    instrumentPgClient: (client, server) => instrumentPg(name, client, server),
  }
}
