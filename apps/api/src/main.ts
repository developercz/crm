import { loadConfig } from './platform/config.js'
import { loadContract } from './platform/contract.js'
import { createDb } from './platform/db.js'
import { createAuthenticator } from './platform/auth.js'
import { PermissionService } from './platform/permissions.js'
import { EventSchemas, EventWriter, OutboxRelay } from './platform/events.js'
import { eventHandlersOf, journalValidator } from './platform/erasure.js'
import { Metrics, buildManagement } from './platform/metrics.js'
import { buildApp } from './app.js'
import { policyStorePort, storedPolicies } from './platform/policies.js'
import { Scheduler, jobsOf, retentionTargetsOf } from './platform/scheduler.js'
import { retentionLines } from './platform/retention.js'
import { UserRegistry } from './platform/users.js'
import { createModules } from './modules/index.js'
import { portsOf } from './platform/modules.js'
import { createLocalization } from './modules/i18n/index.js'
import { legacyErasureJournal, s3ErasureJournalWriter, s3Storage } from './platform/storage.js'
import { loadShippedMessages } from '@crm/i18n-runtime/node'
import { SettingsListener } from './platform/settings-listener.js'
import { keycloakDirectory } from './platform/keycloak.js'
import { userStatusGauge, userStatusJob } from './platform/user-status.js'
import { FeatureFlags, featureDefinitions, moduleEnabledLines } from './platform/features.js'
import { startTracing } from './platform/tracing.js'
import { InboundQuota, RedisQuotaStore } from './platform/quota.js'
import { OutboundGateway } from './platform/outbound.js'
import { DailyQuota, outboundUsageLines } from './platform/quota-daily.js'
import { CustomFieldCache } from './platform/custom-fields.js'
import { packageValidator } from './platform/config-package.js'
import { anonymizationVerified } from './platform/anonymize.js'

const config = loadConfig()
const contract = loadContract(config.contractPath)
const messages = loadShippedMessages(config.messagesDir, config.sourceLocale)
const storage = s3Storage(config.s3)
// Deník výmazů v samostatném bucketu s klíčem jen pro zápis a starý prefix v bucketu příloh k převodu (ADR-148).
const erasureJournal = {
  writer: s3ErasureJournalWriter(config.erasureJournal),
  legacy: legacyErasureJournal(storage),
  validate: journalValidator(config.erasureJournal.schemaPath),
}
const { db } = createDb(config.databaseUrl)
// Sandbox nesmí zpřístupnit kopii produkce před ověřenou anonymizací (ADR-213).
if (config.requireAnonymized && !(await anonymizationVerified(db))) throw new Error('Databáze sandboxu nemá ověřenou anonymizaci, API nenastartuje (ADR-213)')
// Pool reportů (ADR-185): čtecí replika z REPORTS_DATABASE_URL, jinak primární databáze přes samostatný malý pool.
const analytics = { db: createDb(config.reports.databaseUrl ?? config.databaseUrl, { max: config.reports.poolMax }).db, replica: config.reports.databaseUrl !== null, poolMax: config.reports.poolMax }
const metrics = new Metrics()
metrics.docusignEnvironment(config.docusign.environment, config.docusign.enabled)
// Redis kvót (ADR-163). Start na Redis nečeká, nedostupný Redis kvóty přepne na lokální bucket. Hlášení z doby
// před vytvořením aplikace počkají v seznamu a zapíšou se do logu aplikace hned po jejím vytvoření.
const pendingQuotaLog: { message: string; err: unknown }[] = []
let quotaLog = (message: string, err: unknown): void => void pendingQuotaLog.push({ message, err })
const quotaStore = config.quota.redisUrl
  ? new RedisQuotaStore({ url: config.quota.redisUrl, ...(config.quota.redisCa ? { ca: config.quota.redisCa } : {}), metrics, log: (message, err) => quotaLog(message, err) })
  : null
// Brána odchozích volání pro konektory (ADR-163). Politiky a denní čítače vznikají až z registru modulů, brána je čte
// až při volání, které po startu přijde vždy po jejich vytvoření.
const outbound = new OutboundGateway({
  store: quotaStore,
  policies: { get: (key) => policies.get(key) },
  usage: { add: (entries) => dailyQuota.add(entries) },
  metrics,
  maxReplicas: config.quota.maxReplicas,
  log: (message, err) => quotaLog(message, err),
})
// Balíček konfigurace ověřuje schéma z image a nese verzi kontraktu a název prostředí (ADR-211).
const configPackage = { validate: packageValidator(config.configPackageSchemaPath), contractVersion: contract.version, environment: config.environmentName }
const modules = createModules({ storage, erasureJournal, messages, import: config.import, docusign: config.docusign, outbound, fx: config.fx, marketing: config.marketing, recordFields: contract.recordFields, configPackage, webhooks: { secretBox: config.webhookSecretKeys, metrics } })
const events = new EventWriter('crm', config.validateEvents ? new EventSchemas(config.eventsSchemaDir) : null)
const permissions = new PermissionService(db, contract, config.permissionCacheSeconds)
const ports = portsOf(modules)
const policies = storedPolicies(contract, db, ports.get(policyStorePort))
const features = new FeatureFlags(db, featureDefinitions(modules, contract.featureCatalog))
// Metadata vlastních polí v cache podu, zneplatňuje je posluchač změn nastavení (ADR-136, ADR-197).
const customFields = new CustomFieldCache(db)
const dailyQuota = new DailyQuota({ db, policies, metrics })
const quota = new InboundQuota({ store: quotaStore, policies, realtimeClients: config.quota.realtimeClients, metrics })
const app = await buildApp({
  contract,
  db,
  authenticate: createAuthenticator({
    issuer: config.oidcIssuer,
    audience: config.oidcAudience,
    jwksUrl: config.oidcJwksUrl,
    maxLifetimeSeconds: config.accessTokenMaxSeconds,
  }),
  permissions,
  events,
  policies,
  features,
  users: new UserRegistry(db, contract, events),
  modules,
  ports,
  metrics,
  localization: createLocalization(db, messages, policies),
  logLevel: config.logLevel,
  inbound: config.inbound,
  quota,
  analytics,
  customFields,
})
quotaLog = (message, err) => app.log.warn({ err }, message)
for (const p of pendingQuotaLog.splice(0)) quotaLog(p.message, p.err)
if (!quotaStore) app.log.warn('Redis kvót je vypnutý (QUOTA_BACKEND=local), kvóty běží jen lokálně v podu')
// Trasování OpenTelemetry podle proměnných OTEL_* (docs/provoz/observabilita-slo.md). Bez adresy sběrače se nic
// neexportuje, kontext a traceparent běží dál a id stopy jsou v logu. Neplatná konfigurace zastaví start dřív,
// než pod začne přijímat požadavky. Chyby exportu jdou do logu aplikace.
const tracing = startTracing({ log: app.log })
// Stav uživatelů z Keycloaku (ADR-138). Vypnutá synchronizace je jen výslovná volba lokálního vývoje.
const sync = config.userStatusSync
const platformJobs = sync.enabled
  ? [
      userStatusJob({
        directory: keycloakDirectory({ baseUrl: sync.baseUrl, realm: sync.realm, clientId: sync.clientId, clientSecret: sync.clientSecret, timeoutMs: sync.timeoutMs }),
        intervalSeconds: sync.intervalSeconds,
        batchSize: sync.batchSize,
        timeoutMs: sync.timeoutMs,
        onFailure: (code) => {
          metrics.userStatusCheckFailed(code)
          app.log.warn({ code }, 'kontrola stavu uživatele v Keycloaku selhala')
        },
      }),
    ]
  : []
if (!sync.enabled) app.log.warn('synchronizace stavu uživatelů z Keycloaku je vypnutá (USER_STATUS_SYNC=disabled)')
const handlers = eventHandlersOf(modules)
const management = await buildManagement(
  db,
  metrics,
  [...modules.flatMap((m) => m.gauges ?? []), ...(sync.enabled ? [userStatusGauge] : [])],
  handlers.map((h) => h.name),
  [() => outboundUsageLines(dailyQuota), () => moduleEnabledLines(features, modules.map((m) => m.id)), () => retentionLines(db, policies, retentionTargetsOf(modules))],
)
const relay = new OutboxRelay(db, handlers, events, policies, features, app.log, permissions)

// Úlohy vypnutého modulu neběží, platí i pro úlohy s vlastními transakcemi (ADR-137).
// Úklid technických úložišť hlásí počty smazaných položek do metriky crm_retention_deleted_total (ADR-326).
const scheduler = new Scheduler(db, jobsOf(modules, platformJobs, { onDeleted: (table, count) => metrics.retentionDeleted(table, count) }), events, policies, features)
// Zneplatnění cache oprávnění, politik, feature flagů a metadat vlastních polí ve všech podech přes pg_notify (ADR-136, ADR-137, ADR-197).
const settingsListener = new SettingsListener(config.databaseUrl, {
  checkSeconds: config.settingsCheckSeconds,
  metrics,
  log: (message, err) => app.log.warn({ err }, message),
}).register(permissions, policies, features, customFields)

await settingsListener.start()
relay.start((e) => app.log.error({ err: e }, 'chyba rozesílání outboxu'))
scheduler.start((job, e) => app.log.error({ err: e, job }, 'chyba úlohy plánovače'))
await app.listen({ host: '0.0.0.0', port: config.port })
await management.listen({ host: '0.0.0.0', port: config.managementPort })
app.log.info({ contract: contract.version, tracing_export: tracing.exporting }, 'CRM API běží')

// Řízené ukončení při rolling deploy: nové požadavky odmítnout, rozpracované dokončit.
let stopping = false
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, async () => {
    if (stopping) return
    stopping = true
    await app.close()
    await relay.stop()
    await scheduler.stop()
    await settingsListener.stop()
    await outbound.close().catch((e) => app.log.warn({ err: e }, 'zápis denní spotřeby odchozích volání selhal'))
    await quotaStore?.close()
    await management.close()
    await analytics.db.destroy()
    await db.destroy()
    // Odeslání zbylých spanů sběrači, export má vlastní časový limit z OTEL_EXPORTER_OTLP_TIMEOUT.
    await tracing.shutdown().catch((e) => app.log.warn({ err: e }, 'odeslání zbylých spanů selhalo'))
    process.exit(0)
  })
}
