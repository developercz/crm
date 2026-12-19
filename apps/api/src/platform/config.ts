import { resolve } from 'node:path'
import { INBOUND_SOURCE_NAMES } from './inbound.js'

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
  // Odstup kontrolního dotazu posluchače změn nastavení na čítač verze (ADR-136).
  settingsCheckSeconds: number
  // Host inbound pro příchozí webhooky, zapnuté zdroje a jejich tajemství ze správce klíčů (ADR-30, ADR-141).
  inbound: { host: string; sources: string[]; bodyLimitBytes: number; secrets: Record<string, string[]> }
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
  const sources = (env.INBOUND_SOURCES ?? '').split(',').map((x) => x.trim()).filter(Boolean)
  const secrets: Record<string, string[]> = {}
  for (const name of INBOUND_SOURCE_NAMES) {
    const values = (env[`INBOUND_SECRET_${name.toUpperCase()}`] ?? '').split(',').map((x) => x.trim()).filter(Boolean)
    if (values.length) secrets[name] = values
  }
  for (const s of sources) {
    if (!(INBOUND_SOURCE_NAMES as readonly string[]).includes(s)) throw new Error(`INBOUND_SOURCES obsahuje neznámý zdroj ${s}`)
    if (!secrets[s]) throw new Error(`Zapnutý zdroj ${s} nemá tajemství INBOUND_SECRET_${s.toUpperCase()}`)
  }
  return {
    port: int(env, 'PORT', 8080),
    managementPort: int(env, 'MANAGEMENT_PORT', 9000),
    databaseUrl: required(env, 'DATABASE_URL'),
    oidcIssuer,
    oidcAudience: required(env, 'OIDC_AUDIENCE'),
    oidcJwksUrl: env.OIDC_JWKS_URL ?? `${oidcIssuer}/protocol/openid-connect/certs`,
    contractPath: resolve(env.CONTRACT_PATH ?? '../../docs/api/crm-openapi-v1.23.yaml'),
    eventsSchemaDir: resolve(env.EVENTS_SCHEMA_DIR ?? '../../docs/events/schemas'),
    messagesDir: resolve(env.MESSAGES_DIR ?? '../../i18n/messages'),
    sourceLocale: env.SOURCE_LOCALE ?? 'cs-CZ',
    validateEvents: env.VALIDATE_EVENTS === 'true',
    logLevel: env.LOG_LEVEL ?? 'info',
    permissionCacheSeconds: int(env, 'PERMISSION_CACHE_SECONDS', 60),
    settingsCheckSeconds: int(env, 'SETTINGS_CHECK_SECONDS', 30),
    // Úložiště příloh S3 (ADR-106). Přístupové klíče přichází jen ze správce tajemství.
    inbound: {
      host: required(env, 'INBOUND_HOST').toLowerCase(),
      sources,
      bodyLimitBytes: int(env, 'INBOUND_BODY_LIMIT_BYTES', 256 * 1024),
      secrets,
    },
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
