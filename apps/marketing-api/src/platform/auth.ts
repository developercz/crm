import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose'
import { msg, ProblemError, problems } from './problem.js'

// Přihlášení přes realm marketing (ADR-223). Token nese jen role, oprávnění odvozuje Marketing z katalogu v kontraktu.
// Token s platností exp minus iat delší než 300 s nebo bez iat se odmítne s 401 (ADR-152, ADR-156, ADR-242).

export const MAX_ACCESS_TOKEN_SECONDS = 300

export type Identity = {
  subject: string
  issuer: string
  // Organizace Keycloaku z nároku organization, pro budoucí tenanty (ADR-223 bod 3). Bez organizace prázdný řetězec.
  organization: string
  roles: string[]
  displayName: string
  // Klient, který token vydal (azp). Účet služby klienta crm čte stav souhlasu (ADR-224 bod 5).
  clientId: string | null
  // Ověřená e-mailová adresa uživatele z nároků email a email_verified, jinak null. Jen na ni jde testovací odeslání
  // šablony (ADR-263).
  verifiedEmail: string | null
}

export type Authenticator = (authorization: string | undefined) => Promise<Identity>

export class TokenLifetimeRejected extends ProblemError {
  constructor(readonly subject: string) {
    super(401, 'unauthorized', msg('api.platform.platnost_tokenu_nad_limit', { seconds: MAX_ACCESS_TOKEN_SECONDS }))
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// Organizace z tokenu Keycloaku: nárok organization jako řetězec, seznam s jedním prvkem nebo objekt s jedním klíčem.
// Více organizací v jednom tokenu se odmítne, protože tenant musí být jednoznačný.
function organizationOf(claim: unknown): string | null {
  if (claim === undefined || claim === null) return ''
  if (typeof claim === 'string') return claim
  if (Array.isArray(claim)) return claim.length === 0 ? '' : claim.length === 1 && typeof claim[0] === 'string' ? claim[0] : null
  if (typeof claim === 'object') {
    const keys = Object.keys(claim)
    return keys.length === 0 ? '' : keys.length === 1 ? keys[0]! : null
  }
  return null
}

export function createAuthenticator(opts: { issuer: string; audience: string; roles: readonly string[]; jwks?: JWTVerifyGetKey; jwksUrl?: string; maxLifetimeSeconds?: number }): Authenticator {
  const maxLifetime = opts.maxLifetimeSeconds ?? MAX_ACCESS_TOKEN_SECONDS
  if (!Number.isInteger(maxLifetime) || maxLifetime < 1 || maxLifetime > MAX_ACCESS_TOKEN_SECONDS) throw new Error(`Platnost přístupového tokenu musí být 1 až ${MAX_ACCESS_TOKEN_SECONDS} s`)
  const keys = opts.jwks ?? createRemoteJWKSet(new URL(opts.jwksUrl!))
  return async (authorization) => {
    if (!authorization?.startsWith('Bearer ')) throw problems.unauthorized()
    const payload = await jwtVerify(authorization.slice(7), keys, { issuer: opts.issuer, audience: opts.audience, algorithms: ['RS256', 'ES256'] }).then(
      (r) => r.payload,
      () => {
        throw problems.unauthorized()
      },
    )
    if (typeof payload.sub !== 'string' || !UUID.test(payload.sub)) throw problems.unauthorized()
    if (typeof payload.exp !== 'number' || typeof payload.iat !== 'number' || payload.exp - payload.iat > maxLifetime) throw new TokenLifetimeRejected(payload.sub.toLowerCase())
    const organization = organizationOf((payload as { organization?: unknown }).organization)
    if (organization === null) throw problems.unauthorized()
    const raw = (payload as { realm_access?: { roles?: unknown } }).realm_access?.roles
    const roles = (Array.isArray(raw) ? raw : []).filter((r): r is string => typeof r === 'string' && opts.roles.includes(r))
    const claim = (k: string) => (typeof payload[k] === 'string' ? (payload[k] as string) : null)
    const email = claim('email')
    const verifiedEmail = email && payload.email_verified === true ? email : null
    return { subject: payload.sub.toLowerCase(), issuer: opts.issuer, organization, roles, displayName: claim('name') ?? claim('preferred_username') ?? payload.sub, clientId: claim('azp'), verifiedEmail }
  }
}
