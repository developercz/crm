import { defineTracing, type SpanAttributesOf } from '@crm/tracing'
import { logError } from './errors.js'

// Trasování OpenTelemetry Marketingu nad sdíleným balíčkem @crm/tracing (ADR-323, ADR-330 až ADR-333). Spany vytváří
// jen kód Marketingu: požadavek API, veřejného hostu a hostu inbound (app.ts), dotaz do Postgresu (instrumentPgClient),
// odchozí HTTP přes diagnostics_channel Node.js (fetch do CRM a Keycloaku, node:https brány odchozích volání k SES
// a SNS), zpracování položky inboxu a outboxu (queue.ts), odeslání zprávy bránou odesílání (delivery) a běh úlohy
// plánovače. Atributy jsou jen ze společného povoleného seznamu balíčku a vlastních klíčů níže a nikdy nenesou těla,
// adresy příjemců, tokeny, hodnoty parametrů dotazu, hlavičky ani text výjimky. Hlídá to test/tracing.test.ts.

export const TRACER_NAME = 'marketing-api'

// Vlastní klíče atributů Marketingu. Nový klíč se přidává sem a do testu, hodnota nesmí být osobní údaj ani
// identifikátor odběratele.
export const MARKETING_SPAN_ATTRIBUTES = [
  // Brána odesílání: proud, druh zprávy a výsledek jako kód (sent, skipped_suppressed, deferred, failed_throttled).
  'marketing.delivery.stream',
  'marketing.delivery.kind',
  'marketing.delivery.outcome',
  // Úloha plánovače.
  'marketing.job.name',
  // Proces, operace kontraktu, id korelace z auditu (volí server) a typ problému.
  'marketing.process',
  'marketing.operation_id',
  'marketing.correlation_id',
  'marketing.problem',
] as const

const tracing = defineTracing({ serviceName: TRACER_NAME, attributePrefix: 'marketing.', attributes: MARKETING_SPAN_ATTRIBUTES, errorForLog: logError })

// Jediné klíče atributů, které spany Marketingu nesou.
export const SPAN_ATTRIBUTES = tracing.spanAttributes
export type SpanAttributeKey = (typeof SPAN_ATTRIBUTES)[number]
export type SpanAttributes = SpanAttributesOf<SpanAttributeKey>

export const { tracer, startTracing, withSpan, startServerSpan, endServerSpan, instrumentPgClient } = tracing
export { context, currentTraceparent, linkFromTraceparent, markError, SpanKind, summarizeSql, trace, traceLogFields, type Context, type Span, type Tracing, type TracingOptions } from '@crm/tracing'
