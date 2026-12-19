import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose'
import { problems } from './problem.js'

export const ROLES = ['admin', 'sales', 'manager', 'service', 'readonly', 'bi'] as const
export type Role = (typeof ROLES)[number]

export type User = { id: string; roles: Role[]; displayName: string; email: string | null }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type Authenticator = (authorization: string | undefined) => Promise<User>

// Token z Keycloaku nese jen role (ADR-23, ADR-56). Oprávnění odvozuje CRM.
// Přístupový token má platit 5 minut (ADR-152). Delší platnost znamená chybné nastavení realmu, token se přijme
// a oznámí přes onLongLifetime do metriky s alertem. Odmítnutí by bez rozhodnutí vlastníka zablokovalo všechny uživatele.
export function createAuthenticator(opts: {
  issuer: string
  audience: string
  jwks?: JWTVerifyGetKey
  jwksUrl?: string
  maxLifetimeSeconds?: number
  onLongLifetime?: () => void
}): Authenticator {
  const keys = opts.jwks ?? createRemoteJWKSet(new URL(opts.jwksUrl!))
  return async (authorization) => {
    if (!authorization?.startsWith('Bearer ')) throw problems.unauthorized()
    const payload = await jwtVerify(authorization.slice(7), keys, {
      issuer: opts.issuer,
      audience: opts.audience,
      algorithms: ['RS256', 'ES256'],
    }).then(
      (r) => r.payload,
      () => {
        throw problems.unauthorized()
      },
    )
    if (typeof payload.sub !== 'string' || !UUID.test(payload.sub)) throw problems.unauthorized()
    if (opts.maxLifetimeSeconds !== undefined && typeof payload.exp === 'number' && typeof payload.iat === 'number' && payload.exp - payload.iat > opts.maxLifetimeSeconds) {
      opts.onLongLifetime?.()
    }
    const raw = (payload as { realm_access?: { roles?: unknown } }).realm_access?.roles
    const roles = (Array.isArray(raw) ? raw : []).filter((r): r is Role => (ROLES as readonly string[]).includes(r))
    const claim = (k: string) => (typeof payload[k] === 'string' ? (payload[k] as string) : null)
    return {
      id: payload.sub.toLowerCase(),
      roles,
      displayName: claim('name') ?? claim('preferred_username') ?? payload.sub,
      email: claim('email'),
    }
  }
}
