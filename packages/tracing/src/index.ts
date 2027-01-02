// Trasování OpenTelemetry sdílené CRM a Marketingem (ADR-330 až ADR-333). Ruční instrumentace nad SDK bez automatické
// instrumentace (ADR-161 bod 3): spany vytváří jen kód aplikace, balíček a jeho odběratel diagnostics_channel. Atributy
// jsou jen z povoleného seznamu, společné klíče vlastní balíček a vlastní klíče dodává aplikace pod svým prefixem.
export { COMMON_SPAN_ATTRIBUTES, type CommonSpanAttributeKey, type SpanAttributesOf } from './attributes.js'
export { defineTracing, type AppTracing, type ServerSpanInput, type SpanOptions, type TracingConfig } from './define.js'
export { currentTraceparent, linkFromTraceparent, traceLogFields } from './context.js'
export { markError } from './errors.js'
export { summarizeSql, type PgServer } from './pg.js'
export type { Tracing, TracingLog, TracingOptions } from './sdk.js'
// API OpenTelemetry pro kód aplikací, aby aplikace nedeklarovaly vlastní závislost a verze byla jen v tomto balíčku.
export { context, SpanKind, SpanStatusCode, trace, type Context, type Link, type Span } from '@opentelemetry/api'
