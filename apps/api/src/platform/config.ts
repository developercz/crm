import { resolve } from 'node:path'
import { INBOUND_SOURCE_NAMES } from './inbound.js'
import { MAX_ACCESS_TOKEN_SECONDS } from './auth.js'
import type { ErasureJournalStorageConfig, S3Config } from './storage.js'

export type ErasureJournalConfig = ErasureJournalStorageConfig & { schemaPath: string }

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
  // Nejdelší povolená platnost přístupového tokenu, delší token CRM odmítne s 401 (ADR-152, ADR-156).
  accessTokenMaxSeconds: number
  // Odstup kontrolního dotazu posluchače změn nastavení na čítač verze (ADR-136).
  settingsCheckSeconds: number
  // Host inbound pro příchozí webhooky, zapnuté zdroje a jejich tajemství ze správce klíčů (ADR-30, ADR-141).
  inbound: { host: string; sources: string[]; bodyLimitBytes: number; secrets: Record<string, string[]> }
  s3: S3Config
  // Samostatný bucket deníku výmazů s vlastními klíči (ADR-133, ADR-148). API má klíč zapisovače, reapply-erasures klíč čtenáře.
  erasureJournal: ErasureJournalConfig
  // Stav uživatelů z Keycloaku přes Admin API s účtem služby jen s view-users (ADR-138). Vypnout jde jen výslovně.
  userStatusSync: UserStatusSyncConfig
  // Zdroje importu dat z jiných CRM (ADR-143). Token zdroje přichází ze správce klíčů přes ExternalSecret (ADR-30).
  import: ImportConfig
}

// Známé zdroje importu. Zdroj přibude spolu s adaptérem v modulu import (C6 HubSpot, C7 Salesforce).
export const IMPORT_SOURCE_NAMES = ['hubspot'] as const
export type ImportSourceName = (typeof IMPORT_SOURCE_NAMES)[number]

// Zapnutý zdroj má token jen pro čtení a adresu API. rateReserve je počet volání v okně limitu zdroje, který import
// nechá jiným integracím zákazníka (zadání C6, R4). timeBudgetSeconds omezuje jeden průchod pracovníka, aby lease
// úlohy pokryl celý průchod. requestTimeoutMs je limit jednoho volání zdroje.
export type ImportSourceConfig = { token: string; baseUrl: string }
export type ImportConfig = {
  enabled: ImportSourceName[]
  sources: Partial<Record<ImportSourceName, ImportSourceConfig>>
  rateReserve: number
  timeBudgetSeconds: number
  requestTimeoutMs: number
}

const IMPORT_DEFAULT_BASE_URL: Record<ImportSourceName, string> = { hubspot: 'https://api.hubapi.com' }

// Zapnutý zdroj bez tokenu zastaví start, jinak by běh selhal až za provozu.
export function importConfig(env: NodeJS.ProcessEnv): ImportConfig {
  const enabled = (env.IMPORT_SOURCES ?? '').split(',').map((x) => x.trim()).filter(Boolean)
  const sources: Partial<Record<ImportSourceName, ImportSourceConfig>> = {}
  for (const name of IMPORT_SOURCE_NAMES) {
    const token = env[`IMPORT_${name.toUpperCase()}_TOKEN`]
    if (token) sources[name] = { token, baseUrl: (env[`IMPORT_${name.toUpperCase()}_BASE_URL`] ?? IMPORT_DEFAULT_BASE_URL[name]).replace(/\/$/, '') }
  }
  for (const s of enabled) {
    if (!(IMPORT_SOURCE_NAMES as readonly string[]).includes(s)) throw new Error(`IMPORT_SOURCES obsahuje neznámý zdroj ${s}`)
    if (!sources[s as ImportSourceName]) throw new Error(`Zapnutý zdroj importu ${s} nemá tajemství IMPORT_${s.toUpperCase()}_TOKEN`)
  }
  const timeBudgetSeconds = int(env, 'IMPORT_TIME_BUDGET_SECONDS', 60)
  if (timeBudgetSeconds < 1) throw new Error('IMPORT_TIME_BUDGET_SECONDS musí být aspoň 1')
  return {
    enabled: enabled as ImportSourceName[],
    sources,
    rateReserve: int(env, 'IMPORT_RATE_RESERVE', 10),
    timeBudgetSeconds,
    requestTimeoutMs: int(env, 'IMPORT_REQUEST_TIMEOUT_MS', 20000),
  }
}

export type UserStatusSyncConfig =
  | { enabled: false }
  | { enabled: true; baseUrl: string; realm: string; clientId: string; clientSecret: string; intervalSeconds: number; batchSize: number; timeoutMs: number }

// Bez konfigurace účtu služby aplikace nenastartuje. Vypnutí musí prostředí nastavit výslovně přes USER_STATUS_SYNC=disabled,
// jen pro lokální vývoj a testy. Tiché přeskočení by nechalo zakázané uživatele aktivní (ADR-138).
// Adresa a realm se odvodí z OIDC_ISSUER a KEYCLOAK_URL je přepíše interní adresou Keycloaku v clusteru.
function userStatusSync(env: NodeJS.ProcessEnv, issuer: string): UserStatusSyncConfig {
  const mode = env.USER_STATUS_SYNC ?? 'enabled'
  if (mode === 'disabled') return { enabled: false }
  if (mode !== 'enabled') throw new Error('USER_STATUS_SYNC musí být enabled nebo disabled')
  const m = /^(.*)\/realms\/([^/]+)$/.exec(issuer)
  const baseUrl = (env.KEYCLOAK_URL ?? m?.[1] ?? '').replace(/\/$/, '')
  const realm = env.KEYCLOAK_REALM ?? m?.[2] ?? ''
  if (!baseUrl || !realm) throw new Error('Adresu a realm Keycloaku nejde odvodit z OIDC_ISSUER, nastavte KEYCLOAK_URL a KEYCLOAK_REALM')
  const batchSize = int(env, 'USER_STATUS_SYNC_BATCH', 50)
  if (batchSize < 1) throw new Error('USER_STATUS_SYNC_BATCH musí být aspoň 1')
  return {
    enabled: true,
    baseUrl,
    realm,
    clientId: required(env, 'KEYCLOAK_SYNC_CLIENT_ID'),
    clientSecret: required(env, 'KEYCLOAK_SYNC_CLIENT_SECRET'),
    intervalSeconds: int(env, 'USER_STATUS_SYNC_INTERVAL_SECONDS', 300),
    batchSize,
    timeoutMs: int(env, 'USER_STATUS_SYNC_TIMEOUT_MS', 5000),
  }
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

// Nejdelší platnost přístupového tokenu, nad ní CRM token odmítne (ADR-156). Je to konfigurace, ne politika,
// aby ji admin nemohl za běhu oslabit. Hodnota nad 300 s zastaví start.
function accessTokenMaxSeconds(env: NodeJS.ProcessEnv): number {
  const value = int(env, 'ACCESS_TOKEN_MAX_SECONDS', MAX_ACCESS_TOKEN_SECONDS)
  if (value < 1 || value > MAX_ACCESS_TOKEN_SECONDS) throw new Error(`ACCESS_TOKEN_MAX_SECONDS musí být 1 až ${MAX_ACCESS_TOKEN_SECONDS} (ADR-156)`)
  return value
}

// Úložiště příloh S3 (ADR-106). Přístupové klíče přichází jen ze správce tajemství.
function s3Config(env: NodeJS.ProcessEnv): S3Config {
  return {
    ...(env.S3_ENDPOINT ? { endpoint: env.S3_ENDPOINT } : {}),
    region: env.S3_REGION ?? 'eu-central-1',
    bucket: required(env, 'S3_BUCKET'),
    forcePathStyle: env.S3_FORCE_PATH_STYLE === 'true',
    ...(env.S3_ACCESS_KEY_ID ? { accessKeyId: env.S3_ACCESS_KEY_ID } : {}),
    ...(env.S3_SECRET_ACCESS_KEY ? { secretAccessKey: env.S3_SECRET_ACCESS_KEY } : {}),
  }
}

// Bucket deníku výmazů (ADR-148). Bucket i oba klíče jsou povinné, bez nich aplikace ani nástroje nenaběhnou.
// Výchozí přihlašovací řetězec SDK se nepoužije, protože by mohl vrátit stejnou identitu jako pro přílohy.
// Endpoint, region a styl adres převezme z úložiště příloh, pokud je prostředí nezadá. Stejný bucket nebo stejný klíč
// jako u příloh zastaví start, protože by deník nebyl oddělený.
function erasureJournalConfig(env: NodeJS.ProcessEnv, s3: S3Config): ErasureJournalConfig {
  const endpoint = env.ERASURE_JOURNAL_S3_ENDPOINT || s3.endpoint
  const cfg: ErasureJournalConfig = {
    ...(endpoint ? { endpoint } : {}),
    region: env.ERASURE_JOURNAL_S3_REGION || s3.region,
    bucket: required(env, 'ERASURE_JOURNAL_S3_BUCKET'),
    forcePathStyle: env.ERASURE_JOURNAL_S3_FORCE_PATH_STYLE ? env.ERASURE_JOURNAL_S3_FORCE_PATH_STYLE === 'true' : s3.forcePathStyle,
    accessKeyId: required(env, 'ERASURE_JOURNAL_S3_ACCESS_KEY_ID'),
    secretAccessKey: required(env, 'ERASURE_JOURNAL_S3_SECRET_ACCESS_KEY'),
    schemaPath: resolve(env.ERASURE_JOURNAL_SCHEMA_PATH ?? '../../docs/provoz/schemas/erasure-journal-entry.v1.json'),
  }
  if (cfg.bucket === s3.bucket && cfg.endpoint === s3.endpoint) throw new Error('ERASURE_JOURNAL_S3_BUCKET musí být jiný bucket než S3_BUCKET (ADR-148)')
  if (cfg.accessKeyId === s3.accessKeyId) throw new Error('ERASURE_JOURNAL_S3_ACCESS_KEY_ID musí být jiný klíč než S3_ACCESS_KEY_ID (ADR-148)')
  return cfg
}

// Konfigurace nástrojů pro deník výmazů (reapply-erasures, erasure-journal). Potřebují jen databázi, texty, úložiště příloh
// a deník, ne přihlášení ani Keycloak, takže běží s vlastním tajemstvím bez klíčů API (ADR-148).
export type ErasureToolConfig = Pick<Config, 'databaseUrl' | 'messagesDir' | 'sourceLocale' | 's3' | 'erasureJournal'>

export function loadErasureToolConfig(env: NodeJS.ProcessEnv = process.env): ErasureToolConfig {
  const s3 = s3Config(env)
  return {
    databaseUrl: required(env, 'DATABASE_URL'),
    messagesDir: resolve(env.MESSAGES_DIR ?? '../../i18n/messages'),
    sourceLocale: env.SOURCE_LOCALE ?? 'cs-CZ',
    s3,
    erasureJournal: erasureJournalConfig(env, s3),
  }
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
  const s3 = s3Config(env)
  return {
    port: int(env, 'PORT', 8080),
    managementPort: int(env, 'MANAGEMENT_PORT', 9000),
    databaseUrl: required(env, 'DATABASE_URL'),
    oidcIssuer,
    oidcAudience: required(env, 'OIDC_AUDIENCE'),
    oidcJwksUrl: env.OIDC_JWKS_URL ?? `${oidcIssuer}/protocol/openid-connect/certs`,
    contractPath: resolve(env.CONTRACT_PATH ?? '../../docs/api/crm-openapi-v1.27.yaml'),
    eventsSchemaDir: resolve(env.EVENTS_SCHEMA_DIR ?? '../../docs/events/schemas'),
    messagesDir: resolve(env.MESSAGES_DIR ?? '../../i18n/messages'),
    sourceLocale: env.SOURCE_LOCALE ?? 'cs-CZ',
    validateEvents: env.VALIDATE_EVENTS === 'true',
    logLevel: env.LOG_LEVEL ?? 'info',
    permissionCacheSeconds: int(env, 'PERMISSION_CACHE_SECONDS', 60),
    accessTokenMaxSeconds: accessTokenMaxSeconds(env),
    settingsCheckSeconds: int(env, 'SETTINGS_CHECK_SECONDS', 30),
    inbound: {
      host: required(env, 'INBOUND_HOST').toLowerCase(),
      sources,
      bodyLimitBytes: int(env, 'INBOUND_BODY_LIMIT_BYTES', 256 * 1024),
      secrets,
    },
    s3,
    erasureJournal: erasureJournalConfig(env, s3),
    userStatusSync: userStatusSync(env, oidcIssuer),
    import: importConfig(env),
  }
}
