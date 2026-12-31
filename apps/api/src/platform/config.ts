import { createPrivateKey } from 'node:crypto'
import { resolve } from 'node:path'
import { INBOUND_SOURCE_NAMES } from './inbound.js'
import { MAX_ACCESS_TOKEN_SECONDS } from './auth.js'
import { SecretBox } from './secret-box.js'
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
  // Schéma balíčku konfigurace a název prostředí v exportovaném balíčku, například staging (ADR-211). Název je jen popisek
  // pro náhled rozdílů, ne id ani adresa prostředí.
  configPackageSchemaPath: string
  environmentName: string | null
  // Sandbox s kopií produkčních dat: API nenastartuje nad databází bez ověřené anonymizace (ADR-213).
  requireAnonymized: boolean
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
  // Klíče šifrování tajemství odběrů webhooků ze správce klíčů (WEBHOOK_SECRET_KEYS, ADR-30, ADR-218). Bez nich nejde odběr založit.
  webhookSecretKeys: SecretBox | null
  s3: S3Config
  // Samostatný bucket deníku výmazů s vlastními klíči (ADR-133, ADR-148). API má klíč zapisovače, reapply-erasures klíč čtenáře.
  erasureJournal: ErasureJournalConfig
  // Stav uživatelů z Keycloaku přes Admin API s účtem služby jen s view-users (ADR-138). Vypnout jde jen výslovně.
  userStatusSync: UserStatusSyncConfig
  // Zdroje importu dat z jiných CRM (ADR-143). Token zdroje přichází ze správce klíčů přes ExternalSecret (ADR-30).
  import: ImportConfig
  // Prostředí DocuSign (ADR-144). V pilotu demo, konektor zapíná až C3 spolu s tajemstvím ze správce klíčů (ADR-30).
  docusign: DocusignConfig
  // Kvóty (ADR-163): Redis (Valkey) a klienti poolu realtime. Limity jsou politiky, ne konfigurace.
  quota: QuotaConfig
  // Konektor kurzů ČNB (ADR-177). Zapíná a vypíná ho kill switch modulu fx, konfigurace nese jen adresu a časový limit.
  fx: FxConfig
  // Konektor marketing pro stav souhlasů z Marketingu (ADR-237). Zapíná ho komponenta deploy/components/marketing.
  marketing: MarketingConfig
  // Reporty (ADR-185): čtecí replika a velikost samostatného poolu. Bez repliky čtou reporty z primární databáze
  // přes vlastní malý pool, aby těžký report nevyčerpal spojení běžných operací.
  reports: ReportsConfig
}

export type ReportsConfig = { databaseUrl: string | null; poolMax: number }

export function reportsConfig(env: NodeJS.ProcessEnv): ReportsConfig {
  const poolMax = int(env, 'REPORTS_POOL_MAX', 3)
  if (poolMax < 1 || poolMax > 20) throw new Error('REPORTS_POOL_MAX musí být 1 až 20')
  const raw = env.REPORTS_DATABASE_URL?.trim() || null
  if (raw && !/^postgres(ql)?:\/\//.test(raw)) throw new Error('REPORTS_DATABASE_URL musí být adresa postgres://')
  return { databaseUrl: raw, poolMax }
}

// Adresa textového výstupu kurzovního lístku ČNB (adresář s denni_kurz.txt a rok.txt) a limit jednoho volání.
export type FxConfig = { cnbBaseUrl: string; requestTimeoutMs: number }

// Konektor marketing (ADR-237). Adresa API Marketingu končí lomítkem, aby k ní šla připojit cesta operace. Token vydává
// realm marketing důvěrnému klientovi crm (ADR-223), tajemství přichází ze správce klíčů přes ExternalSecret (ADR-30).
export type MarketingConfig = { enabled: false } | { enabled: true; apiUrl: string; tokenUrl: string; clientId: string; clientSecret: string; timeoutMs: number }

export function marketingConfig(env: NodeJS.ProcessEnv): MarketingConfig {
  const flag = env.MARKETING_ENABLED
  if (flag !== undefined && flag !== '' && flag !== 'true' && flag !== 'false') throw new Error('Proměnná MARKETING_ENABLED musí být true nebo false')
  if (flag !== 'true') return { enabled: false }
  const missing = ['MARKETING_API_URL', 'MARKETING_TOKEN_URL', 'MARKETING_CLIENT_ID', 'MARKETING_CLIENT_SECRET'].filter((n) => !env[n])
  if (missing.length) throw new Error(`Zapnutý konektor marketing nemá kompletní konfiguraci, chybí ${missing.join(', ')}`)
  const https = (name: string, slash: boolean) => {
    let url: URL
    try {
      url = new URL(env[name]!)
    } catch {
      throw new Error(`Proměnná ${name} není platná adresa`)
    }
    if (url.protocol !== 'https:' || url.search || url.username || url.hash || (slash && !url.pathname.endsWith('/'))) throw new Error(`Proměnná ${name} musí být adresa https${slash ? ' končící lomítkem' : ''}`)
    return url.toString()
  }
  const timeoutMs = int(env, 'MARKETING_TIMEOUT_MS', 3000)
  if (timeoutMs < 100 || timeoutMs > 10000) throw new Error('MARKETING_TIMEOUT_MS musí být 100 až 10000')
  return { enabled: true, apiUrl: https('MARKETING_API_URL', true), tokenUrl: https('MARKETING_TOKEN_URL', false), clientId: env.MARKETING_CLIENT_ID!, clientSecret: env.MARKETING_CLIENT_SECRET!, timeoutMs }
}
export const CNB_DEFAULT_BASE_URL = 'https://www.cnb.cz/cs/financni-trhy/devizovy-trh/kurzy-devizoveho-trhu/kurzy-devizoveho-trhu/'

// Adresa musí být https a končit lomítkem, aby k ní šly připojit názvy souborů ČNB.
export function fxConfig(env: NodeJS.ProcessEnv): FxConfig {
  const raw = env.FX_CNB_BASE_URL || CNB_DEFAULT_BASE_URL
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('FX_CNB_BASE_URL není platná adresa')
  }
  if (url.protocol !== 'https:' || url.search || url.username || !url.pathname.endsWith('/')) throw new Error('FX_CNB_BASE_URL musí být adresa https končící lomítkem')
  const requestTimeoutMs = int(env, 'FX_REQUEST_TIMEOUT_MS', 15000)
  if (requestTimeoutMs < 1000) throw new Error('FX_REQUEST_TIMEOUT_MS musí být aspoň 1000')
  return { cnbBaseUrl: url.toString(), requestTimeoutMs }
}

// redisUrl null znamená výslovně vypnutý Redis (QUOTA_BACKEND=local), jen pro lokální vývoj a testy. Kvóty pak běží
// jen lokálním bucketem v podu. Adresa s uživatelem a heslem a CA přichází ze správce klíčů (crm/redis, ADR-30).
// maxReplicas je maxReplicas HPA API (API_MAX_REPLICAS). Při výpadku Redisu dostane každý pod jen tento díl limitu
// odchozích volání realtime, aby pody dohromady nepřekročily limit zdroje (zadání kvót 3.5).
export type QuotaConfig = { redisUrl: string | null; redisCa: string | null; realtimeClients: string[]; maxReplicas: number }

// Bez REDIS_URL aplikace nenaběhne. Vypnutí musí prostředí nastavit výslovně přes QUOTA_BACKEND=local, tiché přeskočení
// kvót kvůli chybějící konfiguraci by byla obezlička (zadání kvót 3.10). Adresa musí být redis:// nebo rediss://.
export function quotaConfig(env: NodeJS.ProcessEnv): QuotaConfig {
  const backend = env.QUOTA_BACKEND ?? 'redis'
  if (backend !== 'redis' && backend !== 'local') throw new Error('QUOTA_BACKEND musí být redis nebo local')
  const realtimeClients = (env.QUOTA_REALTIME_CLIENTS ?? 'crm-web').split(',').map((x) => x.trim()).filter(Boolean)
  const maxReplicas = int(env, 'API_MAX_REPLICAS', 1)
  if (maxReplicas < 1) throw new Error('API_MAX_REPLICAS musí být aspoň 1')
  if (backend === 'local') {
    if (env.REDIS_URL) throw new Error('QUOTA_BACKEND=local nejde kombinovat s REDIS_URL')
    return { redisUrl: null, redisCa: null, realtimeClients, maxReplicas }
  }
  const raw = required(env, 'REDIS_URL')
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('REDIS_URL není platná adresa')
  }
  if (url.protocol !== 'redis:' && url.protocol !== 'rediss:') throw new Error('REDIS_URL musí začínat redis:// nebo rediss://')
  const ca = env.REDIS_CA || null
  if (ca && url.protocol !== 'rediss:') throw new Error('REDIS_CA se použije jen s adresou rediss://')
  return { redisUrl: raw, redisCa: ca, realtimeClients, maxReplicas }
}

// Známé zdroje importu. Zdroj přibude spolu s adaptérem v modulu import (C6 HubSpot, C7 Salesforce).
export const IMPORT_SOURCE_NAMES = ['hubspot', 'salesforce'] as const
export type ImportSourceName = (typeof IMPORT_SOURCE_NAMES)[number]

// HubSpot: token aplikace jen pro čtení a adresa API (C6).
export type HubSpotSourceConfig = { token: string; baseUrl: string }
// Salesforce: tok JWT bearer aplikace pro externí klienty nebo propojené aplikace s certifikátem (C7). loginUrl je My Domain
// organizace pro koncový bod tokenu, audience je https://login.salesforce.com pro produkci nebo https://test.salesforce.com
// pro sandbox. Id klienta, uživatelské jméno integračního uživatele a soukromý klíč v PEM přichází ze správce klíčů (ADR-30).
export type SalesforceSourceConfig = { loginUrl: string; audience: string; apiVersion: string; clientId: string; username: string; privateKey: string }
export type ImportSourcesConfig = { hubspot?: HubSpotSourceConfig; salesforce?: SalesforceSourceConfig }

// Rezervu limitu zdroje pro jiné integrace zákazníka určuje politika outbound_partner_reserve_percent (ADR-163).
// timeBudgetSeconds omezuje jeden průchod pracovníka, aby lease úlohy pokryl celý průchod. requestTimeoutMs je limit
// jednoho volání zdroje.
export type ImportConfig = {
  enabled: ImportSourceName[]
  sources: ImportSourcesConfig
  timeBudgetSeconds: number
  requestTimeoutMs: number
}

// Verze API Salesforce, kterou adaptér připne. Winter '27 vydal verzi 68.0 (ověřeno 21. 12. 2026, docs/provoz/import-dat.md).
export const SALESFORCE_DEFAULT_API_VERSION = '68.0'
const SALESFORCE_AUDIENCES = ['https://login.salesforce.com', 'https://test.salesforce.com']

function httpsUrl(env: NodeJS.ProcessEnv, name: string, fallback?: string): string {
  const raw = env[name] || fallback
  if (!raw) throw new Error(`Chybí proměnná ${name}`)
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`Proměnná ${name} není platná adresa`)
  }
  if (url.protocol !== 'https:' || url.pathname.replace(/\/$/, '') !== '' || url.search || url.username) throw new Error(`Proměnná ${name} musí být adresa https bez cesty`)
  return url.origin
}

// Zdroj zapíná proměnná IMPORT_<ZDROJ>_ENABLED=true, kterou nastaví komponenta zdroje v overlay. Každá komponenta tak
// zapíná jen svůj zdroj a dvě komponenty se v jedné proměnné nepřepíšou. Zapnutý zdroj bez tajemství zastaví start,
// jinak by běh selhal až za provozu. Tajemství se do chybových hlášek nedostanou.
export function importConfig(env: NodeJS.ProcessEnv): ImportConfig {
  if (env.IMPORT_SOURCES) throw new Error('IMPORT_SOURCES už neplatí, zdroj zapíná IMPORT_<ZDROJ>_ENABLED=true')
  // Pravidlo, které se může měnit, nepatří do proměnné prostředí. Zapomenutá proměnná by tiše nic neřídila (ADR-163).
  if (env.IMPORT_RATE_RESERVE !== undefined) throw new Error('IMPORT_RATE_RESERVE už neplatí, rezervu pro jiné integrace určuje politika outbound_partner_reserve_percent')
  const flag = (name: string) => {
    const v = env[name]
    if (v === undefined || v === '' || v === 'false') return false
    if (v === 'true') return true
    throw new Error(`Proměnná ${name} musí být true nebo false`)
  }
  const sources: ImportSourcesConfig = {}
  if (env.IMPORT_HUBSPOT_TOKEN) sources.hubspot = { token: env.IMPORT_HUBSPOT_TOKEN, baseUrl: (env.IMPORT_HUBSPOT_BASE_URL ?? 'https://api.hubapi.com').replace(/\/$/, '') }
  const sf = { clientId: env.IMPORT_SALESFORCE_CLIENT_ID, username: env.IMPORT_SALESFORCE_USERNAME, privateKey: env.IMPORT_SALESFORCE_PRIVATE_KEY }
  if (sf.clientId && sf.username && sf.privateKey) {
    try {
      createPrivateKey(sf.privateKey)
    } catch {
      throw new Error('IMPORT_SALESFORCE_PRIVATE_KEY není platný soukromý klíč PEM')
    }
    const audience = (env.IMPORT_SALESFORCE_AUDIENCE || SALESFORCE_AUDIENCES[0]!).replace(/\/$/, '')
    if (!SALESFORCE_AUDIENCES.includes(audience)) throw new Error(`IMPORT_SALESFORCE_AUDIENCE musí být ${SALESFORCE_AUDIENCES.join(' nebo ')}`)
    const apiVersion = env.IMPORT_SALESFORCE_API_VERSION || SALESFORCE_DEFAULT_API_VERSION
    if (!/^\d{2,3}\.0$/.test(apiVersion)) throw new Error('IMPORT_SALESFORCE_API_VERSION musí mít tvar 68.0')
    sources.salesforce = { loginUrl: httpsUrl(env, 'IMPORT_SALESFORCE_LOGIN_URL'), audience, apiVersion, clientId: sf.clientId, username: sf.username, privateKey: sf.privateKey }
  } else if (sf.clientId || sf.username || sf.privateKey) throw new Error('Zdroj importu salesforce potřebuje IMPORT_SALESFORCE_CLIENT_ID, IMPORT_SALESFORCE_USERNAME a IMPORT_SALESFORCE_PRIVATE_KEY')
  const enabled: ImportSourceName[] = []
  for (const name of IMPORT_SOURCE_NAMES) {
    const upper = name.toUpperCase()
    if (!flag(`IMPORT_${upper}_ENABLED`)) continue
    if (!sources[name]) throw new Error(`Zapnutý zdroj importu ${name} nemá tajemství, chybí ${name === 'hubspot' ? 'IMPORT_HUBSPOT_TOKEN' : 'IMPORT_SALESFORCE_CLIENT_ID, IMPORT_SALESFORCE_USERNAME nebo IMPORT_SALESFORCE_PRIVATE_KEY'}`)
    enabled.push(name)
  }
  const timeBudgetSeconds = int(env, 'IMPORT_TIME_BUDGET_SECONDS', 60)
  if (timeBudgetSeconds < 1) throw new Error('IMPORT_TIME_BUDGET_SECONDS musí být aspoň 1')
  return {
    enabled,
    sources,
    timeBudgetSeconds,
    requestTimeoutMs: int(env, 'IMPORT_REQUEST_TIMEOUT_MS', 20000),
  }
}

// Prostředí DocuSign (ADR-51, ADR-144). demo je vývojové prostředí bez právní závaznosti podpisů, production produkční
// účet po schválení přechodu u DocuSign. Hostitel OAuth je pro prostředí pevný, základní URI REST API patří účtu
// a zjišťuje se z userinfo (demo má jediné https://demo.docusign.net). Nesoulad prostředí a hostitelů zastaví start,
// aby se skutečná smlouva nemohla odeslat do demo prostředí ani testovací do produkce.
export const DOCUSIGN_ENVIRONMENTS = ['demo', 'production'] as const
export type DocusignEnvironment = (typeof DOCUSIGN_ENVIRONMENTS)[number]
export const DOCUSIGN_OAUTH_HOSTS: Record<DocusignEnvironment, string> = { demo: 'account-d.docusign.com', production: 'account.docusign.com' }
const DOCUSIGN_DEMO_API_HOST = 'demo.docusign.net'

// Konektor vypnutý nemá účet ani tajemství, podpis smlouvy přes CRM pak není k dispozici (requestSignature 503,
// definice právní kontroly s fází signature 422 a spuštění podle takové definice 503, ADR-144). Zapnutý konektor
// potřebuje účet, integrační klíč, uživatele služby, soukromý klíč a klíč HMAC pro Connect, který sdílí s ověřovačem
// zdroje docusign na hostu inbound (INBOUND_SECRET_DOCUSIGN, ADR-141). Způsob přihlášení služby dodá konektor C3.
export type DocusignConfig =
  | { enabled: false; environment: DocusignEnvironment; oauthHost: string }
  | {
      enabled: true
      environment: DocusignEnvironment
      oauthHost: string
      baseUri: string
      accountId: string
      integrationKey: string
      userId: string
      privateKey: string
    }

export function docusignConfig(env: NodeJS.ProcessEnv, inboundSecrets: Record<string, string[]> = {}): DocusignConfig {
  const environment = (env.DOCUSIGN_ENVIRONMENT || 'demo') as DocusignEnvironment
  if (!DOCUSIGN_ENVIRONMENTS.includes(environment)) throw new Error(`DOCUSIGN_ENVIRONMENT musí být ${DOCUSIGN_ENVIRONMENTS.join(' nebo ')}`)
  const expectedOauth = DOCUSIGN_OAUTH_HOSTS[environment]
  const oauthHost = (env.DOCUSIGN_OAUTH_HOST || expectedOauth).toLowerCase()
  if (oauthHost !== expectedOauth) throw new Error(`DOCUSIGN_OAUTH_HOST ${oauthHost} nepatří prostředí ${environment}, očekává se ${expectedOauth} (ADR-144)`)
  const baseUri = env.DOCUSIGN_BASE_URI ? httpsUrl(env, 'DOCUSIGN_BASE_URI') : undefined
  if (baseUri) {
    const host = new URL(baseUri).hostname
    if (environment === 'demo' && host !== DOCUSIGN_DEMO_API_HOST) throw new Error(`DOCUSIGN_BASE_URI v prostředí demo musí být https://${DOCUSIGN_DEMO_API_HOST} (ADR-144)`)
    if (environment === 'production' && (host === DOCUSIGN_DEMO_API_HOST || !host.endsWith('.docusign.net'))) throw new Error('DOCUSIGN_BASE_URI v prostředí production musí být produkční adresa účtu *.docusign.net (ADR-144)')
  }
  const enabledRaw = env.DOCUSIGN_ENABLED
  if (enabledRaw !== undefined && enabledRaw !== '' && enabledRaw !== 'true' && enabledRaw !== 'false') throw new Error('Proměnná DOCUSIGN_ENABLED musí být true nebo false')
  if (enabledRaw !== 'true') return { enabled: false, environment, oauthHost }
  const missing = ['DOCUSIGN_BASE_URI', 'DOCUSIGN_ACCOUNT_ID', 'DOCUSIGN_INTEGRATION_KEY', 'DOCUSIGN_USER_ID', 'DOCUSIGN_PRIVATE_KEY'].filter((n) => !env[n])
  if (!inboundSecrets.docusign?.length) missing.push('INBOUND_SECRET_DOCUSIGN')
  if (missing.length) throw new Error(`Zapnutý konektor DocuSign nemá kompletní konfiguraci, chybí ${missing.join(', ')}`)
  try {
    createPrivateKey(env.DOCUSIGN_PRIVATE_KEY!)
  } catch {
    throw new Error('DOCUSIGN_PRIVATE_KEY není platný soukromý klíč PEM')
  }
  return {
    enabled: true,
    environment,
    oauthHost,
    baseUri: baseUri!,
    accountId: env.DOCUSIGN_ACCOUNT_ID!,
    integrationKey: env.DOCUSIGN_INTEGRATION_KEY!,
    userId: env.DOCUSIGN_USER_ID!,
    privateKey: env.DOCUSIGN_PRIVATE_KEY!,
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

// Název prostředí pro balíček konfigurace (ADR-211): krátký kód, například dev, staging nebo prod.
function environmentName(env: NodeJS.ProcessEnv): string | null {
  const v = env.CRM_ENVIRONMENT?.trim()
  if (!v) return null
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(v)) throw new Error('CRM_ENVIRONMENT musí být krátký kód prostředí z malých písmen, číslic a pomlček')
  return v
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
    contractPath: resolve(env.CONTRACT_PATH ?? '../../docs/api/crm-openapi-v1.56.yaml'),
    eventsSchemaDir: resolve(env.EVENTS_SCHEMA_DIR ?? '../../docs/events/schemas'),
    configPackageSchemaPath: resolve(env.CONFIG_PACKAGE_SCHEMA_PATH ?? '../../docs/config/config-package.v1.schema.json'),
    environmentName: environmentName(env),
    requireAnonymized: env.CRM_REQUIRE_ANONYMIZED === 'true',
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
    docusign: docusignConfig(env, secrets),
    quota: quotaConfig(env),
    fx: fxConfig(env),
    marketing: marketingConfig(env),
    reports: reportsConfig(env),
    webhookSecretKeys: SecretBox.fromEnv(env.WEBHOOK_SECRET_KEYS),
  }
}
