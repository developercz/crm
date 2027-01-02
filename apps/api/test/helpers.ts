import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import pg from 'pg'
import { SignJWT, exportJWK, generateKeyPair, createLocalJWKSet } from 'jose'
import { loadContract } from '../src/platform/contract.js'
import { createDb, type Db } from '../src/platform/db.js'
import { createAuthenticator, type Role } from '../src/platform/auth.js'
import { PermissionService } from '../src/platform/permissions.js'
import { EventSchemas, EventWriter, OutboxRelay } from '../src/platform/events.js'
import { eventHandlersOf, journalValidator, type ErasureJournalDeps, type ErasureJournalReader } from '../src/platform/erasure.js'
import { CreateBucketCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { grantRuntime, migrate, readMigrations } from '../src/platform/migrate.js'
import { migrationOrder, portsOf } from '../src/platform/modules.js'
import { createModules, noErasureJournal, noStorage, type ModuleDeps } from '../src/modules/index.js'
import { createLocalization } from '../src/modules/i18n/index.js'
import { legacyErasureJournal, s3ErasureJournalReader, s3ErasureJournalWriter, s3Storage, type ErasureJournalStorageConfig } from '../src/platform/storage.js'
import { loadShippedMessages } from '@crm/i18n-runtime/node'
import { buildApp } from '../src/app.js'
import { policyStorePort, storedPolicies, type PolicyReader } from '../src/platform/policies.js'
import { Scheduler, jobsOf } from '../src/platform/scheduler.js'
import { UserRegistry } from '../src/platform/users.js'
import { Metrics } from '../src/platform/metrics.js'
import type { Config, ImportConfig } from '../src/platform/config.js'
import type { InboundSource } from '../src/platform/inbound.js'
import type { AnalyticsDb, ModuleDefinition } from '../src/platform/modules.js'
import { SettingsListener, type SettingsListenerOptions } from '../src/platform/settings-listener.js'
import { FeatureFlags, featureDefinitions } from '../src/platform/features.js'
import { userStatusJob } from '../src/platform/user-status.js'
import type { UserDirectory } from '../src/platform/keycloak.js'
import { InboundQuota, RedisQuotaStore } from '../src/platform/quota.js'
import { OutboundGateway, type OutboundDeps } from '../src/platform/outbound.js'
import { redisUrl } from './redis-helpers.js'
import { CustomFieldCache } from '../src/platform/custom-fields.js'
import { packageValidator } from '../src/platform/config-package.js'

export const ROOT = resolve(import.meta.dirname, '../../..')
export const CONTRACT_PATH = resolve(ROOT, 'docs/api/crm-openapi-v1.57.yaml')
export const EVENTS_DIR = resolve(ROOT, 'docs/events/schemas')
export const MIGRATIONS_DIR = resolve(import.meta.dirname, '../migrations')
// Výchozí právní subjekt, který zakládá migrace jádra (ADR-176).
export const DEFAULT_LEGAL_ENTITY = 'e0000000-0000-4000-8000-000000000001'

const ISSUER = 'https://auth.test/realms/crm'
const AUDIENCE = 'crm-api'

export const contract = loadContract(CONTRACT_PATH)

// Každý běh dostane vlastní databázi, aby testy nesdílely stav.
export async function createTestDatabase(adminUrl: string) {
  const name = `crm_test_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  const admin = new pg.Client({ connectionString: adminUrl })
  await admin.connect()
  await admin.query(`CREATE DATABASE ${name}`)
  await admin.end()
  const url = new URL(adminUrl)
  url.pathname = `/${name}`
  return {
    url: url.toString(),
    async dispose() {
      const c = new pg.Client({ connectionString: adminUrl })
      await c.connect()
      // Pool po destroy odešle ukončení spojení, ale server ho zpracuje až po chvíli. DROP WITH FORCE by takové spojení
      // ukončil s 57P01 a klient, který už se zavírá, by chybu vyhodil jako neobslouženou. Proto se počká, až se odpojí
      // všechna spojení testovací databáze. Spojení, které nikdo nezavřel, ukončí až FORCE.
      for (let i = 0; i < 100; i++) {
        const open = await c.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()', [name])
        if (open.rows[0].n === 0) break
        await new Promise((r) => setTimeout(r, 20))
      }
      await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
      await c.end()
    },
  }
}

// Role API pro testovací databázi s právy, které nastaví migrace (ADR-131). Role patří celému clusteru, proto se po testu smaže.
export async function createRuntimeRole(databaseUrl: string) {
  const role = `crm_rt_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  const password = randomUUID()
  const admin = new pg.Client({ connectionString: databaseUrl })
  await admin.connect()
  await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`)
  await admin.end()
  await grantRuntime(databaseUrl, role)
  const url = new URL(databaseUrl)
  url.username = role
  url.password = password
  return {
    url: url.toString(),
    async dispose() {
      const c = new pg.Client({ connectionString: databaseUrl.replace(/\/[^/]*$/, '/postgres') })
      await c.connect()
      await c.query(`DROP ROLE IF EXISTS ${role}`)
      await c.end()
    },
  }
}

// S3Mock v testech, pokud je k dispozici (ADR-106). S3Mock zakládá jen bucket příloh crm, ostatní buckety zakládají testy.
const S3_ENDPOINT = process.env.TEST_S3_ENDPOINT
export const testBucket = (bucket: string) => s3Storage({ endpoint: S3_ENDPOINT!, region: 'eu-central-1', bucket, forcePathStyle: true, accessKeyId: 'test', secretAccessKey: 'test' })
export const testStorage = S3_ENDPOINT ? testBucket('crm') : noStorage

const s3Client = () => new S3Client({ endpoint: S3_ENDPOINT!, region: 'eu-central-1', forcePathStyle: true, credentials: { accessKeyId: 'test', secretAccessKey: 'test' } })

// Objekt zapsaný bez kontrolního součtu, jak deník zapisovalo API před ADR-148.
export async function putRawObject(bucket: string, key: string, body: string) {
  const client = s3Client()
  try {
    await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: 'application/json' }))
  } finally {
    client.destroy()
  }
}

// Založí bucket v S3Mock. Existující bucket nevadí.
export async function createTestBucket(bucket: string) {
  const client = s3Client()
  try {
    await client.send(new CreateBucketCommand({ Bucket: bucket }))
  } catch (e) {
    const name = (e as { name?: string }).name
    if (name !== 'BucketAlreadyOwnedByYou' && name !== 'BucketAlreadyExists') throw e
  } finally {
    client.destroy()
  }
}

// Deník výmazů v samostatném bucketu s vlastními klíči (ADR-148). Starý prefix erasure-journal/ čte modul z vlastního
// testovacího bucketu, ne z crm, aby převod nesahal na položky jiných běhů testů nad stejným S3Mock.
export const JOURNAL_SCHEMA = resolve(ROOT, 'docs/provoz/schemas/erasure-journal-entry.v1.json')
export const TEST_JOURNAL_BUCKET = 'crm-erasure-journal'
export const TEST_LEGACY_BUCKET = 'crm-erasure-legacy'
export const journalConfig = (bucket: string): ErasureJournalStorageConfig => ({ endpoint: S3_ENDPOINT!, region: 'eu-central-1', bucket, forcePathStyle: true, accessKeyId: 'test-journal', secretAccessKey: 'test-journal' })
export const testJournal = (journalBucket = TEST_JOURNAL_BUCKET, legacyBucket = TEST_LEGACY_BUCKET): ErasureJournalDeps => ({
  writer: s3ErasureJournalWriter(journalConfig(journalBucket)),
  legacy: legacyErasureJournal(testBucket(legacyBucket)),
  validate: journalValidator(JOURNAL_SCHEMA),
})
export const testErasureJournal = S3_ENDPOINT ? testJournal() : noErasureJournal
export const testJournalReader = (bucket = TEST_JOURNAL_BUCKET): ErasureJournalReader => s3ErasureJournalReader(journalConfig(bucket))
export const MESSAGES_DIR = resolve(ROOT, 'i18n/messages')
export const MESSAGES = loadShippedMessages(MESSAGES_DIR, 'cs-CZ')
export const CONFIG_SCHEMA = resolve(ROOT, 'docs/config/config-package.v1.schema.json')
export const configPackage = { validate: packageValidator(CONFIG_SCHEMA), contractVersion: contract.version, environment: 'test' }
export const modules = createModules({ storage: testStorage, erasureJournal: testErasureJournal, messages: MESSAGES, recordFields: contract.recordFields, configPackage })
export const ports = portsOf(modules)

export const INBOUND_HOST = 'inbound.test'

// inbound nahrazuje výchozí ověřovače testovacími, extraModules přidá modul konektoru, inboundConfig upraví konfiguraci hostu inbound.
// cacheSeconds nastaví dobu platnosti cache oprávnění a politik (výchozí 0, bez cache). settingsListener zapne posluchače
// změn nastavení jako v běžícím podu (ADR-136).
// redis zapne kvóty v Redisu z TEST_REDIS_URL jako v nasazení, bez něj běží kvóty lokálně jako s QUOTA_BACKEND=local (ADR-163).
type InstanceOptions = { cacheSeconds?: number; settingsListener?: SettingsListenerOptions; logStream?: { write(line: string): void }; redis?: boolean }

// Limity příchozí kvóty v testech. Testy posílají za jednoho uživatele stovky požadavků rychle za sebou, výchozí limity
// pro lidi u webu by je zastavily. Testy kvót si limity nastaví samy přes policies.
export const TEST_QUOTA_POLICIES = { api_quota_realtime_per_minute: 6000, api_quota_realtime_burst: 1000, api_quota_bulk_per_minute: 6000, api_quota_bulk_burst: 1000 }
// userDirectory zapne úlohu platform.user_status_sync s náhradou adresáře Keycloaku (ADR-138).
// importConfig zapne zdroje importu, například adaptér HubSpot proti falešnému serveru (ADR-143).
// docusignEnabled zapne konektor DocuSign, podprocesy pak přijmou fázi podpisu (ADR-144).
// testQuotaLimits false nechá limity kvót z uložených politik, například pro test změny politiky přes API (ADR-163).
// fx zapne konektor kurzů ČNB (ADR-177) s náhradou fetch brány odchozích volání a volitelně vlastními hodinami.
// analytics nahradí pool reportů, například samostatným poolem jako čtecí replikou nebo poolem se záznamem dotazů (ADR-185).
// webhooks zapne odchozí webhooky s klíči tajemství a náhradou transportu nebo překladu DNS jen pro test (ADR-218).
// marketing zapne konektor stavu souhlasů z Marketingu s náhradou fetch brány odchozích volání (ADR-237).
type TestOptions = InstanceOptions & { marketing?: { fetch: typeof fetch }; webhooks?: ModuleDeps['webhooks']; analytics?: (databaseUrl: string) => AnalyticsDb; fx?: { fetch: typeof fetch; now?: () => number; limits?: OutboundDeps['limits'] }; testQuotaLimits?: boolean; policies?: Record<string, unknown>; inbound?: InboundSource[]; extraModules?: ModuleDefinition[]; inboundConfig?: Partial<Config['inbound']>; userDirectory?: UserDirectory; importConfig?: ImportConfig; erasureJournal?: ErasureJournalDeps; docusignEnabled?: boolean }

export async function createTestApp(adminUrl: string, opts: TestOptions = {}) {
  const database = await createTestDatabase(adminUrl)
  if (S3_ENDPOINT) await Promise.all([createTestBucket(TEST_JOURNAL_BUCKET), createTestBucket(TEST_LEGACY_BUCKET)])
  await migrate(database.url, readMigrations(MIGRATIONS_DIR, migrationOrder(modules)), 'test')
  // Aplikace v testech běží pod rolí jen s právy k datům jako v produkci (ADR-131).
  const runtime = await createRuntimeRole(database.url)
  // Brána odchozích volání pro zdroje importu bez Redisu, s politikami testu (ADR-163).
  const outbound = new OutboundGateway({
    store: null,
    policies: { get: async <T,>(key: string) => (key in (opts.policies ?? {}) ? opts.policies![key] : contract.policyDefault(key)) as T },
    maxReplicas: 1,
    ...(opts.fx ? { fetch: opts.fx.fetch, ...(opts.fx.limits ? { limits: opts.fx.limits } : {}) } : {}),
    ...(opts.marketing ? { fetch: opts.marketing.fetch } : {}),
  })
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const jwk = { ...(await exportJWK(publicKey)), kid: 'test', alg: 'RS256' }
  const appModules =
    opts.inbound || opts.extraModules || opts.importConfig || opts.erasureJournal || opts.docusignEnabled || opts.fx || opts.webhooks || opts.marketing
      ? [
          ...createModules({
            storage: testStorage,
            erasureJournal: opts.erasureJournal ?? testErasureJournal,
            messages: MESSAGES,
            recordFields: contract.recordFields,
            configPackage,
            ...(opts.inbound ? { inbound: opts.inbound } : {}),
            ...(opts.importConfig ? { import: opts.importConfig, outbound } : {}),
            ...(opts.fx ? { outbound, fx: { cnbBaseUrl: 'https://cnb.test/kurzy/', requestTimeoutMs: 2000 }, ...(opts.fx.now ? { fxNow: opts.fx.now } : {}) } : {}),
            ...(opts.docusignEnabled ? { docusign: { enabled: true } } : {}),
            ...(opts.webhooks ? { webhooks: opts.webhooks, outbound } : {}),
            ...(opts.marketing ? { outbound, marketing: { enabled: true, apiUrl: 'https://marketing.test/api/', tokenUrl: 'https://auth.test/realms/marketing/protocol/openid-connect/token', clientId: 'crm', clientSecret: 'tajne', timeoutMs: 2000 } } : {}),
          }),
          ...(opts.extraModules ?? []),
        ]
      : modules
  const events = new EventWriter('crm', new EventSchemas(EVENTS_DIR))
  const appPorts = appModules === modules ? ports : portsOf(appModules)

  // Jedna instance aplikace jako jeden pod: vlastní pool, cache oprávnění a politik a volitelně posluchač.
  const instance = async (o: InstanceOptions) => {
    const { db } = createDb(runtime.url)
    const metrics = new Metrics()
    const cacheSeconds = o.cacheSeconds ?? 0
    const permissions = new PermissionService(db, contract, cacheSeconds)
    const stored = storedPolicies(contract, db, appPorts.get(policyStorePort), cacheSeconds)
    const policies = withOverrides(stored, { ...(opts.testQuotaLimits === false ? {} : TEST_QUOTA_POLICIES), ...opts.policies })
    const quotaStore = o.redis ? new RedisQuotaStore({ url: redisUrl(), metrics }) : null
    const quota = new InboundQuota({ store: quotaStore, policies, realtimeClients: ['crm-web'], metrics })
    const features = new FeatureFlags(db, featureDefinitions(appModules, contract.featureCatalog), cacheSeconds)
    const analytics = opts.analytics?.(runtime.url)
    const customFields = new CustomFieldCache(db, cacheSeconds)
    const app = await buildApp({
      contract,
      db,
      authenticate: createAuthenticator({ issuer: ISSUER, audience: AUDIENCE, jwks: createLocalJWKSet({ keys: [jwk] }) }),
      permissions,
      events,
      policies,
      features,
      users: new UserRegistry(db, contract, events),
      modules: appModules,
      ports: appPorts,
      metrics,
      localization: createLocalization(db, MESSAGES, policies, 0),
      logLevel: o.logStream ? 'info' : (process.env.TEST_LOG_LEVEL ?? 'silent'),
      ...(o.logStream ? { logStream: o.logStream } : {}),
      inbound: { host: INBOUND_HOST, sources: [], bodyLimitBytes: 4096, secrets: {}, ...(opts.inboundConfig ?? {}) },
      quota,
      ...(analytics ? { analytics } : {}),
      customFields,
    })
    const listener = o.settingsListener ? new SettingsListener(runtime.url, { metrics, ...o.settingsListener }).register(permissions, stored, features, customFields) : null
    await listener?.start()
    return {
      app,
      db,
      metrics,
      permissions,
      policies,
      features,
      listener,
      quotaStore,
      async close() {
        await app.close()
        await listener?.stop()
        await quotaStore?.close()
        await analytics?.db.destroy()
        await db.destroy()
      },
    }
  }

  const main = await instance(opts)
  const { app, db, metrics, permissions, policies, features } = main
  const extra: Awaited<ReturnType<typeof instance>>[] = []
  const userStatusFailures: string[] = []
  const platformJobs = opts.userDirectory
    ? [
        userStatusJob({
          directory: opts.userDirectory,
          intervalSeconds: 300,
          batchSize: 50,
          onFailure: (code) => {
            userStatusFailures.push(code)
            metrics.userStatusCheckFailed(code)
          },
        }),
      ]
    : []
  const scheduler = new Scheduler(db, jobsOf(appModules, platformJobs, { onDeleted: (table, count) => metrics.retentionDeleted(table, count) }), events, policies, features)
  // iat a exp z jednoho času, platnost přesně 300 s podle ADR-152. Dvě čtení hodin by na přelomu sekundy
  // daly 301 s a token by CRM odmítlo (ADR-156).
  // lifetimeSeconds jen pro testy odmítnutí delšího tokenu.
  const token = (sub: string, roles: Role[], claims: Record<string, unknown> = {}, lifetimeSeconds = 300) => {
    const now = Math.floor(Date.now() / 1000)
    return new SignJWT({ realm_access: { roles }, ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: 'test' })
      .setSubject(sub)
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt(now)
      .setExpirationTime(now + lifetimeSeconds)
      .sign(privateKey)
  }
  // Záznamy relay o chybách odběratelů, jak by šly do logu podu (ADR-142).
  const relayErrors: Record<string, unknown>[] = []
  const relayLog = { error: (obj: Record<string, unknown>) => void relayErrors.push(obj) }
  return {
    app,
    db,
    outbound,
    modules: appModules,
    relayLog,
    relayErrors,
    // Připojení role API a vlastníka schémat k testovací databázi, například pro posluchače nebo pg_terminate_backend.
    databaseUrl: runtime.url,
    ownerDatabaseUrl: database.url,
    metrics,
    token,
    // Přihlášení uživatele: požadavek ho zapíše do registru uživatelů jako aktivního (ADR-90, ADR-138).
    async signIn(sub: string, roles: Role[], claims: Record<string, unknown> = {}) {
      const authorization = `Bearer ${await token(sub, roles, claims)}`
      const res = await app.inject({ method: 'GET', url: '/v1/users/me', headers: { authorization } })
      if (res.statusCode !== 200) throw new Error(`přihlášení selhalo: ${res.statusCode}`)
      return authorization
    },
    scheduler,
    // Kódy neúspěšných kontrol stavu uživatele z úlohy platform.user_status_sync.
    userStatusFailures,
    events,
    policies,
    features,
    listener: main.listener,
    // Další instance nad stejnou databází se stejnými klíči tokenů, jako další pod (ADR-136).
    async instance(o: InstanceOptions = {}) {
      const i = await instance(o)
      extra.push(i)
      return i
    },
    // Jeden průchod outboxem se všemi odběrateli modulů, jako v běžící aplikaci.
    async deliver() {
      const relay = new OutboxRelay(db, eventHandlersOf(appModules), events, policies, features, relayLog, permissions)
      while ((await relay.tick()) > 0) {}
    },
    async close() {
      for (const i of extra) await i.close()
      await main.close()
      await database.dispose()
      await runtime.dispose()
    },
  }
}

export type TestApp = Awaited<ReturnType<typeof createTestApp>>
export type { Db }

// Přepsání politik v testu, dokud neexistuje modul nastavení politik.
function withOverrides(base: PolicyReader, overrides: Record<string, unknown>): PolicyReader {
  const reader: PolicyReader = {
    ...base,
    get: async <T,>(key: string) => (key in overrides ? overrides[key] : await base.get(key)) as T,
    today: async () => {
      const timeZone = await reader.get<string>('company_timezone')
      return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
    },
  }
  return reader
}
