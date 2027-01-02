import { defineTracing, type SpanAttributesOf } from '@crm/tracing'
import { logError } from './errors.js'

// Trasování OpenTelemetry CRM nad sdíleným balíčkem @crm/tracing (ADR-161, ADR-330 až ADR-333). Spany vytváří jen kód
// CRM: požadavek API (app.ts), dotaz do Postgresu (instrumentPgClient), odchozí HTTP přes diagnostics_channel Node.js
// (fetch i node:http), doručení události z outboxu (events.ts) a běh úlohy plánovače (scheduler.ts). Atributy jsou jen
// ze společného povoleného seznamu balíčku a vlastních klíčů níže a nikdy nenesou těla, hodnoty parametrů dotazu,
// hlavičky, e-maily, jména ani text výjimky. Hlídá to test/tracing.test.ts.

export const TRACER_NAME = 'crm-api'

// Vlastní klíče atributů CRM. Nový klíč se přidává sem a do testu, hodnota nesmí být osobní údaj.
export const CRM_SPAN_ATTRIBUTES = [
  // Doručení události: odběratel (ADR-61).
  'crm.event.handler',
  // Úloha plánovače.
  'crm.job.name',
  'crm.job.items',
  // Operace kontraktu, id korelace z auditu a událostí (volí server, ADR-130) a typ problému.
  'crm.operation_id',
  'crm.correlation_id',
  'crm.problem',
] as const

const tracing = defineTracing({ serviceName: TRACER_NAME, attributePrefix: 'crm.', attributes: CRM_SPAN_ATTRIBUTES, errorForLog: logError })

// Jediné klíče atributů, které spany CRM nesou.
export const SPAN_ATTRIBUTES = tracing.spanAttributes
export type SpanAttributeKey = (typeof SPAN_ATTRIBUTES)[number]
export type SpanAttributes = SpanAttributesOf<SpanAttributeKey>

export const { tracer, startTracing, withSpan, startServerSpan, endServerSpan, instrumentPgClient } = tracing
export { context, currentTraceparent, linkFromTraceparent, markError, SpanKind, summarizeSql, trace, traceLogFields, type Context, type Span, type Tracing, type TracingOptions } from '@crm/tracing'
