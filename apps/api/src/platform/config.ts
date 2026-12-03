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
  // Texty UI dodané nasazením a jejich zdrojový jazyk (ADR-96, ADR-108).
  messagesDir: string
  sourceLocale: string
  validateEvents: boolean
  logLevel: string
  permissionCacheSeconds: number
  s3: { endpoint?: string; region: string; bucket: string; forcePathStyle: boolean; accessKeyId?: string; secretAccessKey?: string }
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
    contractPath: resolve(env.CONTRACT_PATH ?? '../../docs/api/crm-openapi-v1.12.yaml'),
    eventsSchemaDir: resolve(env.EVENTS_SCHEMA_DIR ?? '../../docs/events/schemas'),
    messagesDir: resolve(env.MESSAGES_DIR ?? '../../i18n/messages'),
    sourceLocale: env.SOURCE_LOCALE ?? 'cs-CZ',
    validateEvents: env.VALIDATE_EVENTS === 'true',
    logLevel: env.LOG_LEVEL ?? 'info',
    permissionCacheSeconds: int(env, 'PERMISSION_CACHE_SECONDS', 60),
    // Úložiště příloh S3 (ADR-106). Přístupové klíče přichází jen ze správce tajemství.
    s3: {
      ...(env.S3_ENDPOINT ? { endpoint: env.S3_ENDPOINT } : {}),
      region: env.S3_REGION ?? 'eu-central-1',
      bucket: required(env, 'S3_BUCKET'),
      forcePathStyle: env.S3_FORCE_PATH_STYLE === 'true',
      ...(env.S3_ACCESS_KEY_ID ? { accessKeyId: env.S3_ACCESS_KEY_ID } : {}),
      ...(env.S3_SECRET_ACCESS_KEY ? { secretAccessKey: env.S3_SECRET_ACCESS_KEY } : {}),
    },
  }
}
