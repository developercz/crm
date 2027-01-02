import { context, ROOT_CONTEXT, trace, type Context, type Link, type Span } from '@opentelemetry/api'
import { isTracingSuppressed, W3CTraceContextPropagator } from '@opentelemetry/core'

// Propagace traceparent přes úložiště (outbox, inbox, fronta brány odesílání) je vždy W3C bez ohledu na OTEL_PROPAGATORS,
// protože sloupec traceparent má kontrolu tvaru W3C (ADR-161 bod 4, ADR-323 bod 3).
const w3c = new W3CTraceContextPropagator()

// Hodnota traceparent aktivního spanu pro uložení k položce outboxu nebo fronty, nebo null bez aktivního spanu.
export function currentTraceparent(): string | null {
  const span = trace.getSpan(context.active())
  if (!span || !span.spanContext().traceId || !trace.isSpanContextValid(span.spanContext())) return null
  const carrier: Record<string, string> = {}
  w3c.inject(context.active(), carrier, { set: (c, k, v) => void (c[k] = v) })
  return carrier.traceparent ?? null
}

// Odkaz na span, který položku zapsal. Zpracování je asynchronní, proto odkaz a ne rodič (sémantické konvence messaging).
export function linkFromTraceparent(traceparent: string | null): Link[] {
  if (!traceparent) return []
  const ctx = w3c.extract(ROOT_CONTEXT, { traceparent }, { get: (c, k) => c[k as 'traceparent'], keys: (c) => Object.keys(c) })
  const sc = trace.getSpanContext(ctx)
  return sc && trace.isSpanContextValid(sc) ? [{ context: sc }] : []
}

// Id stopy a spanu pro JSON log. Prázdný objekt bez aktivního platného spanu.
export function traceLogFields(span: Span | undefined = trace.getSpan(context.active())): { trace_id?: string; span_id?: string } {
  const sc = span?.spanContext()
  return sc && trace.isSpanContextValid(sc) ? { trace_id: sc.traceId, span_id: sc.spanId } : {}
}

// Span dotazu a odchozího volání vzniká jen pod aktivním spanem požadavku, položky nebo úlohy. Dotazy smyček fronty
// a plánovače bez práce (každou sekundu) by jinak zahltily sběrač samostatnými stopami. Potlačené trasování (export
// spanů) se nesleduje.
export function parentContext(): Context | null {
  const active = context.active()
  if (isTracingSuppressed(active) || !trace.getSpan(active)) return null
  return active
}
