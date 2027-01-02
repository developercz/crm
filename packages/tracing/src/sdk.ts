import { context, diag, DiagLogLevel, propagation, trace } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { W3CTraceContextPropagator } from '@opentelemetry/core'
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
import { subscribeOutgoingHttp } from './http.js'

type Env = Record<string, string | undefined>

export type TracingLog = { warn(obj: Record<string, unknown>, msg: string): void; error(obj: Record<string, unknown>, msg: string): void }

export type TracingOptions = {
  env?: Env
  // Exportér místo OTLP z proměnných prostředí, jen pro testy. Spany se pak předávají hned (SimpleSpanProcessor).
  exporter?: SpanExporter
  // Log chyb a varování SDK, například nedostupného sběrače. Bez něj SDK chyby exportu zahodí.
  log?: TracingLog
}

export type Tracing = {
  // Zda se spany někam exportují. Bez exportu běží kontext a propagace traceparent, id jsou v logu.
  exporting: boolean
  shutdown(): Promise<void>
}

// Nastavení aplikace, které startTracing dostane z defineTracing.
export type SdkSettings = {
  serviceName: string
  // Chyba SDK do logu bez osobních údajů (logError aplikace, ADR-128).
  errorForLog: (e: unknown) => Record<string, unknown>
}

const SAMPLERS = ['always_on', 'always_off', 'traceidratio', 'parentbased_always_on', 'parentbased_always_off', 'parentbased_traceidratio'] as const

// Vzorkovač podle OTEL_TRACES_SAMPLER a OTEL_TRACES_SAMPLER_ARG. Neznámá hodnota zastaví start, aby překlep tiše
// nevypnul nebo nezapnul vzorkování.
function samplerFrom(env: Env): Sampler {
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
function exporterFrom(env: Env, serviceName: string): SpanExporter | null {
  const kind = (env.OTEL_TRACES_EXPORTER ?? 'otlp').trim()
  if (kind === 'none') return null
  if (kind !== 'otlp') throw new Error(`OTEL_TRACES_EXPORTER=${kind} není podporovaný, povolené jsou otlp a none`)
  const specific = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT
  const generic = env.OTEL_EXPORTER_OTLP_ENDPOINT
  if (!specific && !generic) return null
  const protocol = (env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL || env.OTEL_EXPORTER_OTLP_PROTOCOL || 'http/protobuf').trim()
  if (protocol !== 'http/protobuf') throw new Error(`OTEL_EXPORTER_OTLP_PROTOCOL=${protocol} není podporovaný, ${serviceName} exportuje jen http/protobuf`)
  // Adresa podle specifikace: proměnná pro stopy platí, jak je, obecná adresa dostane cestu /v1/traces.
  const url = specific || `${generic!.replace(/\/+$/, '')}/v1/traces`
  return new OTLPTraceExporter({ url })
}

// Propagátor podle OTEL_PROPAGATORS. Podporuje jen tracecontext (W3C traceparent) a none. Baggage se nepřijímá ani
// neposílá, protože by z internetu přenášela libovolné hodnoty do logů a k dalším službám.
function propagatorEnabled(env: Env): boolean {
  const list = (env.OTEL_PROPAGATORS ?? 'tracecontext').split(',').map((p) => p.trim()).filter(Boolean)
  for (const p of list) if (p !== 'tracecontext' && p !== 'none') throw new Error(`OTEL_PROPAGATORS=${p} není podporovaný, povolené jsou tracecontext a none`)
  return list.includes('tracecontext')
}

// Nastavení dávkového exportu podle OTEL_BSP_*. SDK 3 proměnné prostředí samo nečte. Neplatná hodnota zastaví start.
function batchOptions(env: Env) {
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

// Spustí trasování a zaregistruje globální poskytovatele, kontext a propagátor. OTEL_SDK_DISABLED=true nechá API
// OpenTelemetry bez SDK: spany jsou neaktivní a aplikace běží beze změny.
export function startSdk(settings: SdkSettings, opts: TracingOptions = {}): Tracing {
  const env = opts.env ?? process.env
  if ((env.OTEL_SDK_DISABLED ?? '').trim().toLowerCase() === 'true') return { exporting: false, shutdown: async () => {} }
  const sampler = samplerFrom(env)
  const exporter = opts.exporter ?? exporterFrom(env, settings.serviceName)
  const propagate = propagatorEnabled(env)
  // service.name je výchozí název aplikace, OTEL_SERVICE_NAME a OTEL_RESOURCE_ATTRIBUTES ho přepíší (proces Marketingu).
  const resource = defaultResource()
    .merge(resourceFromAttributes({ 'service.name': settings.serviceName }))
    .merge(detectResources({ detectors: [envDetector] }))
  const spanProcessors: SpanProcessor[] = exporter ? [opts.exporter ? new SimpleSpanProcessor({ exporter }) : new BatchSpanProcessor({ exporter, ...batchOptions(env) })] : []
  const provider = new TracerProvider({ resource, sampler, spanProcessors })
  if (opts.log) {
    const log = opts.log
    // Argumenty SDK jsou chyby exportu a stavové kódy sběrače. Chyba jde do logu jen přes logError aplikace (ADR-128).
    const fields = (args: unknown[]) => ({ otel: args.map((a) => (a instanceof Error ? settings.errorForLog(a) : typeof a === 'object' ? '[objekt]' : String(a))) })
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
  const unsubscribe = subscribeOutgoingHttp(settings.serviceName)
  return {
    exporting: exporter !== null,
    async shutdown() {
      unsubscribe()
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
