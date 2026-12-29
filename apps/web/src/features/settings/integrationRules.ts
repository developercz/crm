import type { IntegrationClient, WebhookDelivery, WebhookEventType, WebhookSubscription } from '../../api/types'

// Pravidla obrazovky Integrace (ADR-214 až ADR-219) se stejnými kódy chyb jako API. Konečné slovo má API, které navíc
// ověří allowlist domén a překlad DNS, web jen dá okamžitou zpětnou vazbu.

export type UrlProblem = 'invalid_url' | 'scheme_not_https' | 'port_not_allowed' | 'credentials_in_url' | 'fragment_in_url' | 'ip_literal'

export function urlProblem(raw: string): UrlProblem | null {
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    return 'invalid_url'
  }
  if (url.protocol !== 'https:') return 'scheme_not_https'
  if (url.username || url.password) return 'credentials_in_url'
  if (url.hash || raw.includes('#')) return 'fragment_in_url'
  if (url.port && url.port !== '443') return 'port_not_allowed'
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (/^[0-9.]+$/.test(host) || host.includes(':') || /^0x/i.test(host)) return 'ip_literal'
  return null
}

// Typy událostí, které klient smí odebírat: jen ty, k jejichž záznamům má oprávnění ke čtení. Události výmazu jen účastník
// výmazu (ADR-232).
export const allowedEventTypes = (types: WebhookEventType[], client: Pick<IntegrationClient, 'permissions' | 'erasure_participant'>) =>
  types.filter((e) => client.permissions.includes(e.permission) && (e.record_type !== 'erasure_notice' || client.erasure_participant))

// Účastník výmazu potřebuje oprávnění crm:privacy:participate, stejně jako API (ADR-232).
export const PARTICIPATE = 'crm:privacy:participate'
export const participantProblem = (participant: boolean, permissions: string[]): 'missing_permission' | null => (participant && !permissions.includes(PARTICIPATE) ? 'missing_permission' : null)

// Oprávnění seřazená podle oblasti (accounts, contacts, ...) pro zaškrtávací seznam.
export const groupedPermissions = (perms: string[]) => [...perms].sort((a, b) => a.localeCompare(b))

// Ruční opakování jde jen u doručení v dead letter nebo už doručeného a ne u archivovaného odběru.
export const canRetry = (d: Pick<WebhookDelivery, 'status'>, sub: Pick<WebhookSubscription, 'status'>) => sub.status !== 'archived' && (d.status === 'dead' || d.status === 'succeeded')

// Další ruční stavy odběru: aktivní jde pozastavit, pozastavený i automaticky pozastavený obnovit, archivovat každý kromě archivovaného.
export function nextStatuses(s: WebhookSubscription['status']): ('active' | 'paused' | 'archived')[] {
  if (s === 'archived') return []
  if (s === 'active') return ['paused', 'archived']
  return ['active', 'archived']
}

// Adresa odběru může v cestě nést tajný token příjemce, v přehledu se proto ukáže jen hostitel a začátek cesty.
export function maskedUrl(raw: string): string {
  try {
    const u = new URL(raw)
    const path = u.pathname.length > 12 ? `${u.pathname.slice(0, 12)}…` : u.pathname
    return `${u.host}${path}${u.search ? '?…' : ''}`
  } catch {
    return '…'
  }
}
