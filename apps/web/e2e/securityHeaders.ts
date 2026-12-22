import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// Bezpečnostní hlavičky z konfigurace nginx, kterou image webu vydává (ADR-116).
// Testy je čtou přímo ze souboru, aby ověřovaly stejné hlavičky jako produkce, ne jejich kopii.
export const BASE_SECURITY_CONF = join(import.meta.dirname, '../nginx/security.conf')

export function securityHeaders(file = BASE_SECURITY_CONF): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const m of readFileSync(file, 'utf8').matchAll(/^add_header\s+(\S+)\s+"([^"]*)"\s+always\s*;/gm)) headers[m[1]!] = m[2]!
  return headers
}

// Zdroje jedné direktivy CSP, například style-src.
export function cspDirective(csp: string, name: string): string[] {
  const directive = csp.split(';').map((d) => d.trim().split(/\s+/)).find(([n]) => n === name)
  if (!directive) throw new Error(`CSP nemá direktivu ${name}`)
  return directive.slice(1)
}

// Adresa úložiště příloh v CSP prostředí: connect-src bez vlastního původu a bez Keycloaku, který je ve frame-src.
// media-src prostředí musí být media-src image a tato adresa, jinak přehrávač hlasové poznámky nenačte zvuk (ADR-169).
export function storageOrigins(csp: string): string[] {
  const keycloak = cspDirective(csp, 'frame-src')
  return cspDirective(csp, 'connect-src').filter((s) => s !== "'self'" && !keycloak.includes(s))
}

// Hodnota jedné funkce z hlavičky Permissions-Policy, například microphone=(self).
export function permission(policy: string, feature: string): string | undefined {
  return policy.split(',').map((p) => p.trim()).find((p) => p.startsWith(`${feature}=`))
}
