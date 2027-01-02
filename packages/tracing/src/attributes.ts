// Povolený seznam atributů spanů (ADR-161, ADR-323, ADR-331). Společné klíče podle sémantických konvencí OpenTelemetry
// vlastní balíček, vlastní klíče dodává aplikace pod svým prefixem. Hodnota atributu nesmí být osobní údaj, tělo,
// adresa příjemce, token, hodnota parametru dotazu, hlavička ani text výjimky.

export const COMMON_SPAN_ATTRIBUTES = [
  // Požadavek: šablona trasy z kontraktu, ne URL.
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
  // Položka outboxu, inboxu nebo fronty: druh a technické id položky bez osobních údajů (ADR-61, ADR-142).
  'messaging.system',
  'messaging.operation.type',
  'messaging.operation.name',
  'messaging.destination.name',
  'messaging.message.id',
  // Typ chyby jako kód, nikdy text výjimky.
  'error.type',
] as const

export type CommonSpanAttributeKey = (typeof COMMON_SPAN_ATTRIBUTES)[number]

export type SpanAttributesOf<K extends string> = Partial<Record<K, string | number | boolean>>

const PREFIX = /^[a-z][a-z0-9_]*\.$/
const KEY = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/

// Ověří vlastní klíče aplikace: tvar klíče, prefix aplikace, žádná kolize se společnými klíči a žádný duplikát.
// Chyba zastaví start aplikace, protože seznam se čte při načtení modulu trasování.
export function checkAppAttributes(prefix: string, keys: readonly string[]): string[] {
  if (!PREFIX.test(prefix)) throw new Error(`prefix atributů ${prefix} musí mít tvar nazev. (malá písmena, číslice, podtržítko a tečka na konci)`)
  const common = new Set<string>(COMMON_SPAN_ATTRIBUTES)
  const seen = new Set<string>()
  for (const key of keys) {
    if (!KEY.test(key)) throw new Error(`atribut ${key} nemá tvar klíče sémantických konvencí`)
    if (common.has(key)) throw new Error(`atribut ${key} je společný klíč balíčku, aplikace ho nedodává`)
    if (!key.startsWith(prefix)) throw new Error(`atribut ${key} musí začínat prefixem aplikace ${prefix}`)
    if (seen.has(key)) throw new Error(`atribut ${key} je v seznamu dvakrát`)
    seen.add(key)
  }
  return [...COMMON_SPAN_ATTRIBUTES, ...keys]
}
