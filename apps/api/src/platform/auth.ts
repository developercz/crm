import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose'
import { problems } from './problem.js'

export const ROLES = ['admin', 'sales', 'manager', 'service', 'readonly', 'bi'] as const
export type Role = (typeof ROLES)[number]

export type User = { id: string; roles: Role[]; displayName: string; email: string | null }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type Authenticator = (authorization: string | undefined) => Promise<User>

// Token z Keycloaku nese jen role (ADR-23, ADR-56). Oprávnění odvozuje CRM.
export function createAuthenticator(opts: { issuer: string; audience: string; jwks?: JWTVerifyGetKey; jwksUrl?: string }): Authenticator {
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
