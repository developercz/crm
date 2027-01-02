import { PROCESS_ROLES, type ProcessRole } from './contract.js'

// Konfigurace procesu z proměnných prostředí. Tajemství přichází z ExternalSecrets pod marketing/ (ADR-30), nikdy z gitu.
// Neplatná nebo chybějící hodnota zastaví start.

export const ENVIRONMENTS = ['dev', 'test', 'staging', 'prod'] as const
export type Environment = (typeof ENVIRONMENTS)[number]

export type S3JournalConfig = { endpoint: string | null; region: string; bucket: string; accessKeyId: string; secretAccessKey: string; forcePathStyle: boolean }

// Klíče tenanta: podpis odkazů a klíčů formulářů (první podepisuje, ostatní ověřují kvůli rotaci) a klíč otisku adresy.
// Klíč otisku se nerotuje, protože podle otisku se hledá v potlačovacím seznamu (ADR-241).
export type TenantSecrets = { linkKeys: Buffer[]; emailHashKey: Buffer }

// Adresy From po tenantech: transakční zprávy (potvrzení odběru) a obchodní sdělení z oddělené subdomény (ADR-226 bod 4).
// Obchodní adresu potřebuje testovací odeslání šablony a později kampaně, bez ní testovací odeslání vrátí 409.
export type Senders = { transactional: string; bulk?: string }

export type CrmConnection = { tenantId: string; baseUrl: string; tokenUrl: string; clientId: string; clientSecret: string; webhookSecrets: string[]; timeoutMs: number }

export type Config = {
  process: ProcessRole
  environment: Environment
  databaseUrl: string
  contractPath: string
  messagesDir: string
  sourceLocale: string
  journalSchemaDir: string
  port: number
  managementPort: number
  logLevel: string
  oidc: { issuer: string; audience: string; jwksUrl: string; maxLifetimeSeconds: number }
  publicBaseUrl: string
  tenantSecrets: Map<string, TenantSecrets>
  quota: { backend: 'valkey' | 'local'; url: string | null; ca: string | null }
  crm: CrmConnection[]
  email: { transport: 'disabled' | 'memory' | 'ses'; providerWebhookSecrets: Map<string, string[]>; senders: Map<string, Senders> }
  // Dispečer brány odesílání v procesu worker: souběh v podu, rozpočet průchodu a velikost dávky (ADR-276).
  dispatch: { concurrency: number; budgetMs: number; batch: number }
  // Počet běhů řad, které plánovač kroků zabere v jednom průchodu po tenantech (ADR-300).
  sequenceSteps: { batch: number }
  // Nejvyšší počet podů procesu. Při výpadku Valkey dostane pod jen díl limitu transakčních zpráv (ADR-163 bod 4).
  maxReplicas: number
  // Strop spojení poolu Postgresu v podu, metrika marketing_db_pool_connections ukazuje vytížení (ADR-321).
  databasePoolMax: number
  journals: { consent: S3JournalConfig; erasure: S3JournalConfig } | null
}

type Env = Record<string, string | undefined>

function required(env: Env, name: string): string {
  const v = env[name]
  if (!v) throw new Error(`Chybí proměnná prostředí ${name}`)
  return v
}

function integer(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]
  const v = raw === undefined || raw === '' ? fallback : Number(raw)
  if (!Number.isInteger(v) || v < min || v > max) throw new Error(`${name} musí být celé číslo ${min} až ${max}`)
  return v
}

function json<T>(env: Env, name: string, fallback: T): T {
  const raw = env[name]
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    throw new Error(`${name} není platný JSON`)
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function key(raw: unknown, name: string): Buffer {
  if (typeof raw !== 'string') throw new Error(`${name}: klíč musí být base64`)
  const b = Buffer.from(raw, 'base64')
  if (b.length < 32) throw new Error(`${name}: klíč musí mít aspoň 32 bajtů`)
  return b
}

export function parseTenantSecrets(raw: unknown): Map<string, TenantSecrets> {
  const out = new Map<string, TenantSecrets>()
  if (!raw || typeof raw !== 'object') throw new Error('MARKETING_TENANT_SECRETS musí být objekt podle tenantů')
  for (const [tenant, v] of Object.entries(raw as Record<string, { link_keys?: unknown; email_hash_key?: unknown }>)) {
    if (!UUID.test(tenant)) throw new Error(`MARKETING_TENANT_SECRETS: ${tenant} není id tenanta`)
    if (!Array.isArray(v.link_keys) || !v.link_keys.length) throw new Error(`MARKETING_TENANT_SECRETS: tenant ${tenant} nemá link_keys`)
    out.set(tenant, { linkKeys: v.link_keys.map((k, i) => key(k, `link_keys[${i}]`)), emailHashKey: key(v.email_hash_key, 'email_hash_key') })
  }
  return out
}

function s3(env: Env, prefix: string): S3JournalConfig {
  return {
    endpoint: env[`${prefix}_S3_ENDPOINT`] || env.S3_ENDPOINT || null,
    region: env[`${prefix}_S3_REGION`] || env.S3_REGION || 'eu-central-1',
    bucket: required(env, `${prefix}_S3_BUCKET`),
    accessKeyId: required(env, `${prefix}_S3_ACCESS_KEY_ID`),
    secretAccessKey: required(env, `${prefix}_S3_SECRET_ACCESS_KEY`),
    forcePathStyle: (env.S3_FORCE_PATH_STYLE ?? 'true') === 'true',
  }
}

export function parseSenders(raw: unknown): Map<string, Senders> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('MARKETING_SENDERS musí být objekt podle tenantů')
  const out = new Map<string, Senders>()
  for (const [tenant, v] of Object.entries(raw as Record<string, Record<string, unknown>>)) {
    if (!UUID.test(tenant)) throw new Error(`MARKETING_SENDERS: ${tenant} není id tenanta`)
    if (typeof v?.transactional !== 'string' || !v.transactional) throw new Error(`MARKETING_SENDERS: tenant ${tenant} nemá transactional`)
    if (v.bulk !== undefined && (typeof v.bulk !== 'string' || !v.bulk)) throw new Error(`MARKETING_SENDERS: tenant ${tenant} má neplatné bulk`)
    for (const k of Object.keys(v)) if (k !== 'transactional' && k !== 'bulk') throw new Error(`MARKETING_SENDERS: neznámá adresa ${k}`)
    out.set(tenant, { transactional: v.transactional, ...(typeof v.bulk === 'string' ? { bulk: v.bulk } : {}) })
  }
  return out
}

export function loadConfig(env: Env = process.env): Config {
  const proc = required(env, 'MARKETING_PROCESS') as ProcessRole
  if (!PROCESS_ROLES.includes(proc)) throw new Error(`MARKETING_PROCESS musí být ${PROCESS_ROLES.join(', ')}`)
  const environment = required(env, 'MARKETING_ENVIRONMENT') as Environment
  if (!ENVIRONMENTS.includes(environment)) throw new Error(`MARKETING_ENVIRONMENT musí být ${ENVIRONMENTS.join(', ')}`)
  const transport = (env.EMAIL_TRANSPORT ?? 'disabled') as Config['email']['transport']
  if (!['disabled', 'memory', 'ses'].includes(transport)) throw new Error('EMAIL_TRANSPORT musí být disabled, memory nebo ses (ADR-272)')
  // Náhradní transport v paměti nic neodešle. Ve staging a produkci by tiše ztrácel potvrzovací zprávy, proto tam nesmí běžet.
  if (transport === 'memory' && (environment === 'staging' || environment === 'prod')) throw new Error('EMAIL_TRANSPORT=memory je jen pro dev a test')
  const quotaBackend = (env.QUOTA_BACKEND ?? 'valkey') as 'valkey' | 'local'
  if (!['valkey', 'local'].includes(quotaBackend)) throw new Error('QUOTA_BACKEND musí být valkey nebo local')
  const crm = json<Record<string, unknown>[]>(env, 'CRM_CONNECTIONS', []).map((c, i) => {
    const s = (k: string) => {
      const v = c[k]
      if (typeof v !== 'string' || !v) throw new Error(`CRM_CONNECTIONS[${i}].${k} chybí`)
      return v
    }
    const tenantId = s('tenant_id')
    if (!UUID.test(tenantId)) throw new Error(`CRM_CONNECTIONS[${i}].tenant_id není id tenanta`)
    const secrets = c.webhook_secrets
    if (!Array.isArray(secrets) || !secrets.every((x) => typeof x === 'string' && x.startsWith('whsec_'))) throw new Error(`CRM_CONNECTIONS[${i}].webhook_secrets musí být seznam whsec_`)
    return { tenantId, baseUrl: s('base_url').replace(/\/$/, ''), tokenUrl: s('token_url'), clientId: s('client_id'), clientSecret: s('client_secret'), webhookSecrets: secrets as string[], timeoutMs: integer(env, 'CRM_TIMEOUT_MS', 10000, 1000, 60000) }
  })
  const writesJournals = proc !== 'inbound'
  return {
    process: proc,
    environment,
    databaseUrl: required(env, 'DATABASE_URL'),
    contractPath: required(env, 'CONTRACT_PATH'),
    messagesDir: required(env, 'MESSAGES_DIR'),
    sourceLocale: env.SOURCE_LOCALE ?? 'cs-CZ',
    journalSchemaDir: required(env, 'JOURNAL_SCHEMA_DIR'),
    port: integer(env, 'PORT', 8080, 1, 65535),
    managementPort: integer(env, 'MANAGEMENT_PORT', 9000, 1, 65535),
    logLevel: env.LOG_LEVEL ?? 'info',
    oidc: {
      issuer: proc === 'api' ? required(env, 'OIDC_ISSUER') : (env.OIDC_ISSUER ?? ''),
      audience: env.OIDC_AUDIENCE ?? 'marketing-api',
      jwksUrl: proc === 'api' ? (env.OIDC_JWKS_URL ?? `${required(env, 'OIDC_ISSUER')}/protocol/openid-connect/certs`) : '',
      maxLifetimeSeconds: integer(env, 'ACCESS_TOKEN_MAX_SECONDS', 300, 1, 300),
    },
    publicBaseUrl: required(env, 'PUBLIC_BASE_URL').replace(/\/$/, ''),
    tenantSecrets: parseTenantSecrets(json(env, 'MARKETING_TENANT_SECRETS', null)),
    quota: { backend: quotaBackend, url: quotaBackend === 'valkey' ? required(env, 'VALKEY_URL') : null, ca: env.VALKEY_CA ?? null },
    crm,
    email: {
      transport,
      providerWebhookSecrets: new Map(Object.entries(json<Record<string, string[]>>(env, 'PROVIDER_WEBHOOK_SECRETS', {}))),
      senders: parseSenders(json<unknown>(env, 'MARKETING_SENDERS', {})),
    },
    journals: writesJournals ? { consent: s3(env, 'CONSENT_JOURNAL'), erasure: s3(env, 'ERASURE_JOURNAL') } : null,
    dispatch: { concurrency: integer(env, 'DELIVERY_CONCURRENCY', 4, 1, 64), budgetMs: integer(env, 'DELIVERY_BUDGET_MS', 10000, 1000, 60000), batch: integer(env, 'DELIVERY_BATCH', 50, 1, 500) },
    sequenceSteps: { batch: integer(env, 'SEQUENCE_STEP_BATCH', 50, 1, 500) },
    maxReplicas: integer(env, 'MAX_REPLICAS', 4, 1, 100),
    databasePoolMax: integer(env, 'DATABASE_POOL_MAX', 10, 1, 100),
  }
}
