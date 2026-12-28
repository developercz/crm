import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose'
import { msg, ProblemError, problems } from './problem.js'

// Nová role se přidává na konec, pořadí určuje stálé id agregátu role v modulu access. Role legal je fronta právní kontroly (ADR-174).
export const ROLES = ['admin', 'sales', 'manager', 'service', 'readonly', 'bi', 'legal'] as const
export type Role = (typeof ROLES)[number]

// clientId je klient, který token vydal (azp). Určuje pool příchozí kvóty, token bez azp patří do poolu bulk (ADR-163).
// serviceClientId je nárok client_id, který Keycloak dává jen tokenu účtu služby (grant client credentials). Podle něj
// a podle azp pozná platforma integračního klienta (ADR-214).
export type User = { id: string; roles: Role[]; displayName: string; email: string | null; clientId: string | null; serviceClientId?: string | null }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type Authenticator = (authorization: string | undefined) => Promise<User>

// Nejdelší povolená platnost přístupového tokenu (ADR-152, ADR-156). Konfigurace ji smí jen zkrátit.
export const MAX_ACCESS_TOKEN_SECONDS = 300

// Odmítnutí tokenu s platností delší než limit nebo bez iat či exp (ADR-156). Odpověď je běžná 401,
// subject slouží jen pro audit odmítnutí a metriku, do odpovědi se nedostane.
export class TokenLifetimeRejected extends ProblemError {
  constructor(readonly subject: string) {
    super(401, 'unauthorized', msg('api.platform.platnost_tokenu_nad_limit', { seconds: MAX_ACCESS_TOKEN_SECONDS }))
  }
}

// Token z Keycloaku nese jen role (ADR-23, ADR-56). Oprávnění odvozuje CRM.
// CRM samo vynucuje ADR-152: token s platností exp minus iat delší než maxLifetimeSeconds, nebo bez iat či exp,
// odmítne s 401, takže změna nastavení realmu tiše neprodlouží relace (ADR-156).
export function createAuthenticator(opts: {
  issuer: string
  audience: string
  jwks?: JWTVerifyGetKey
  jwksUrl?: string
  maxLifetimeSeconds?: number
}): Authenticator {
  const maxLifetime = opts.maxLifetimeSeconds ?? MAX_ACCESS_TOKEN_SECONDS
  if (!Number.isInteger(maxLifetime) || maxLifetime < 1 || maxLifetime > MAX_ACCESS_TOKEN_SECONDS) {
    throw new Error(`Platnost přístupového tokenu musí být 1 až ${MAX_ACCESS_TOKEN_SECONDS} s (ADR-156)`)
  }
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
    if (typeof payload.exp !== 'number' || typeof payload.iat !== 'number' || payload.exp - payload.iat > maxLifetime) {
      throw new TokenLifetimeRejected(payload.sub.toLowerCase())
    }
    const raw = (payload as { realm_access?: { roles?: unknown } }).realm_access?.roles
    const roles = (Array.isArray(raw) ? raw : []).filter((r): r is Role => (ROLES as readonly string[]).includes(r))
    const claim = (k: string) => (typeof payload[k] === 'string' ? (payload[k] as string) : null)
    return {
      id: payload.sub.toLowerCase(),
      roles,
      displayName: claim('name') ?? claim('preferred_username') ?? payload.sub,
      email: claim('email'),
      clientId: claim('azp'),
      serviceClientId: claim('client_id') ?? claim('clientId'),
    }
  }
}
