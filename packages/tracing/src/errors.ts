import { SpanStatusCode, type Span } from '@opentelemetry/api'

// Typ a kód chyby pro atribut error.type bez textu výjimky (ADR-128, ADR-142). Text výjimky i detail chyby Postgresu
// mohou nést hodnoty řádku, proto se čte jen vlastnost code a název třídy ve tvaru kódu.
const SQLSTATE = /^[0-9A-Z]{5}$/
const CODE = /^[A-Za-z0-9_.-]{1,64}$/

// Kód chyby: SQLSTATE nebo vlastnost code ve tvaru kódu, jinak prázdný řetězec.
export function errorCode(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code
  return typeof code === 'string' && CODE.test(code) ? code : ''
}

// Typ chyby: DatabaseError u chyby Postgresu, jinak název třídy ve tvaru kódu.
export function errorType(e: unknown): string {
  const err = (e ?? {}) as { name?: unknown; code?: unknown }
  if (typeof err.code === 'string' && SQLSTATE.test(err.code)) return 'DatabaseError'
  return typeof err.name === 'string' && CODE.test(err.name) ? err.name : 'Error'
}

// Stav ERROR a error.type z typu a kódu chyby. Text výjimky se do spanu nezapisuje a výjimka se nezaznamenává jako
// událost spanu, protože nese zprávu a zásobník.
export function markError(span: Span, e: unknown) {
  const code = errorCode(e)
  span.setAttribute('error.type', code ? `${errorType(e)}:${code}` : errorType(e))
  span.setStatus({ code: SpanStatusCode.ERROR })
}
