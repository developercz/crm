import { context, SpanKind, trace, type Attributes } from '@opentelemetry/api'
import type { CommonSpanAttributeKey, SpanAttributesOf } from './attributes.js'
import { parentContext } from './context.js'
import { errorCode, markError } from './errors.js'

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

const instrumented = Symbol('crm.tracing.pg')
type QueryFn = (...args: unknown[]) => unknown
export type PgClient = { query: QueryFn; [instrumented]?: boolean }
export type PgServer = { address?: string; port?: number }

// Obalí query klienta poolu spanem. Volá se z události connect poolu, takže pokryje každé spojení. Volání s callbackem
// nebo s objektem dotazu (kurzor) projde beze změny, Kysely používá query(text, parametry) s Promise.
export function instrumentPg(tracerName: string, client: PgClient, server: PgServer) {
  if (client[instrumented]) return
  client[instrumented] = true
  const original = client.query.bind(client)
  client.query = (...args: unknown[]) => {
    const parent = parentContext()
    if (!parent || typeof args[0] !== 'string' || args.some((a) => typeof a === 'function')) return original(...args)
    const { operation, collection } = summarizeSql(args[0])
    const attributes: SpanAttributesOf<CommonSpanAttributeKey> = { 'db.system.name': 'postgresql', 'db.operation.name': operation }
    if (collection) attributes['db.collection.name'] = collection
    if (server.address) attributes['server.address'] = server.address
    if (server.port) attributes['server.port'] = server.port
    const span = trace.getTracer(tracerName).startSpan(collection ? `${operation} ${collection}` : operation, { kind: SpanKind.CLIENT, attributes: attributes as Attributes }, parent)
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
