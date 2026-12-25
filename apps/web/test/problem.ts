import { IntlMessageFormat } from 'intl-messageformat'
import { ApiError } from '../src/api/client'
import catalog from '../../../i18n/messages/cs-CZ.json'

// Import JSON místo čtení souboru, aby testovací API běželo i v prohlížeči v ukázkovém režimu.
export const MESSAGES: Record<string, string> = catalog

export type Text = { key: string; params?: Record<string, unknown> }
export type FieldText = { field: string } & Text

// Text katalogu zdrojového jazyka s parametry ICU. Chybějící klíč je chyba ukázky, ne prázdný text.
export function text(key: string, params: Record<string, unknown> = {}): string {
  const source = MESSAGES[key]
  if (source === undefined) throw new Error(`Klíč ${key} chybí v i18n/messages/cs-CZ.json`)
  // Seznam vyjmenuje jako API (icuParams v apps/api/src/platform/problem.ts), ne pevným oddělovačem.
  const list = new Intl.ListFormat('cs-CZ', { type: 'conjunction' })
  const values = Object.fromEntries(Object.entries(params).map(([k, v]) => [k, Array.isArray(v) ? list.format(v.map(String)) : v]))
  return String(new IntlMessageFormat(source, 'cs-CZ').format(values as never))
}

// Chyba jako z API (apps/api/src/platform/problem.ts, ADR-110): titulek z api.problem.<slug>, detail a texty polí
// z katalogu textů. Ukázka ani testy proto nemají žádný titulek ani detail chyby napevno.
export function apiProblem(status: number, slug: string, detail?: Text, errors?: FieldText[], retryAfterSeconds?: number): ApiError {
  return new ApiError(
    status,
    {
      type: `https://crm.example.cz/problems/${slug}`,
      title: text(`api.problem.${slug.replaceAll('-', '_')}`),
      status,
      ...(detail ? { detail: text(detail.key, detail.params) } : {}),
      ...(errors ? { errors: errors.map((e) => ({ field: e.field, message: text(e.key, e.params) })) } : {}),
    },
    false,
    retryAfterSeconds,
  )
}

// Odmítnutí 429 a 503 upstream-throttled s Retry-After jako z API (ADR-163).
export const rateLimited = (seconds: number) => apiProblem(429, 'rate-limited', { key: 'api.platform.limit_prekrocen', params: { seconds } }, undefined, seconds)
export const upstreamThrottled = (seconds: number) => apiProblem(503, 'upstream-throttled', { key: 'api.platform.externi_system_pretizen', params: { seconds } }, undefined, seconds)
export const moduleDisabled = (module: string) => apiProblem(503, 'module-disabled', { key: 'api.platform.modul_je_vypnuty', params: { module } })
export const forbidden = (...permissions: string[]) => apiProblem(403, 'forbidden', { key: 'api.platform.missing_permissions', params: { permissions: permissions.join(', ') } })
