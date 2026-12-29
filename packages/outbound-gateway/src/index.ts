// Brána odchozích volání sdílená aplikacemi monorepa (ADR-163, ADR-246). CRM ji používá pro všechny odchozí systémy,
// Marketing ji zapojí s M6 pro bránu odesílání (plan-marketing.md oddíl 14).
export * from './buckets.js'
export * from './gateway.js'
export * from './target.js'
