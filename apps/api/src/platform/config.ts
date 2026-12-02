import { resolve } from 'node:path'

export type Config = {
  port: number
  managementPort: number
  databaseUrl: string
  oidcIssuer: string
  oidcAudience: string
  oidcJwksUrl: string
  contractPath: string
  eventsSchemaDir: string
  validateEvents: boolean
  logLevel: string
  permissionCacheSeconds: number
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]
  if (!value) throw new Error(`Chybí proměnná prostředí ${name}`)
  return value
}

function int(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0) throw new Error(`Proměnná ${name} musí být nezáporné celé číslo`)
  return value
}

// Konfigurace jen z prostředí. Tajemství přichází přes ExternalSecrets, nikdy z gitu (ADR-30).
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const oidcIssuer = required(env, 'OIDC_ISSUER').replace(/\/$/, '')
  return {
    port: int(env, 'PORT', 8080),
    managementPort: int(env, 'MANAGEMENT_PORT', 9000),
    databaseUrl: required(env, 'DATABASE_URL'),
    oidcIssuer,
    oidcAudience: required(env, 'OIDC_AUDIENCE'),
    oidcJwksUrl: env.OIDC_JWKS_URL ?? `${oidcIssuer}/protocol/openid-connect/certs`,
    contractPath: resolve(env.CONTRACT_PATH ?? '../../docs/api/crm-openapi-v1.3.yaml'),
    eventsSchemaDir: resolve(env.EVENTS_SCHEMA_DIR ?? '../../docs/events/schemas'),
    validateEvents: env.VALIDATE_EVENTS === 'true',
    logLevel: env.LOG_LEVEL ?? 'info',
    permissionCacheSeconds: int(env, 'PERMISSION_CACHE_SECONDS', 60),
  }
}
