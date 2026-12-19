import { loadConfig } from './platform/config.js'
import { loadContract } from './platform/contract.js'
import { createDb } from './platform/db.js'
import { createAuthenticator } from './platform/auth.js'
import { PermissionService } from './platform/permissions.js'
import { EventSchemas, EventWriter, OutboxRelay } from './platform/events.js'
import { eventHandlersOf } from './platform/erasure.js'
import { Metrics, buildManagement } from './platform/metrics.js'
import { buildApp } from './app.js'
import { policyStorePort, storedPolicies } from './platform/policies.js'
import { Scheduler, housekeepingJob } from './platform/scheduler.js'
import { UserRegistry } from './platform/users.js'
import { createModules } from './modules/index.js'
import { portsOf } from './platform/modules.js'
import { createLocalization } from './modules/i18n/index.js'
import { s3Storage } from './platform/storage.js'
import { loadShippedMessages } from './platform/messages.js'
import { SettingsListener } from './platform/settings-listener.js'
import { keycloakDirectory } from './platform/keycloak.js'
import { userStatusGauge, userStatusJob } from './platform/user-status.js'

const config = loadConfig()
const contract = loadContract(config.contractPath)
const messages = loadShippedMessages(config.messagesDir, config.sourceLocale)
const modules = createModules({ storage: s3Storage(config.s3), messages })
const { db } = createDb(config.databaseUrl)
const metrics = new Metrics()
const events = new EventWriter('crm', config.validateEvents ? new EventSchemas(config.eventsSchemaDir) : null)
const permissions = new PermissionService(db, contract, config.permissionCacheSeconds)
const ports = portsOf(modules)
const policies = storedPolicies(contract, db, ports.get(policyStorePort))
const app = await buildApp({
  contract,
  db,
  authenticate: createAuthenticator({
    issuer: config.oidcIssuer,
    audience: config.oidcAudience,
    jwksUrl: config.oidcJwksUrl,
    maxLifetimeSeconds: config.accessTokenMaxSeconds,
    onLongLifetime: () => metrics.accessTokenTooLong(),
  }),
  permissions,
  events,
  policies,
  users: new UserRegistry(db, contract, events),
  modules,
  ports,
  metrics,
  localization: createLocalization(db, messages, policies),
  logLevel: config.logLevel,
  inbound: config.inbound,
})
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
const management = await buildManagement(db, metrics, [...modules.flatMap((m) => m.gauges ?? []), ...(sync.enabled ? [userStatusGauge] : [])])
const relay = new OutboxRelay(db, eventHandlersOf(modules), events, policies, permissions)

const scheduler = new Scheduler(db, [housekeepingJob, ...platformJobs, ...modules.flatMap((m) => m.jobs ?? [])], events, policies)
// Zneplatnění cache oprávnění a politik ve všech podech přes pg_notify (ADR-136). Feature flagy se zaregistrují s B3.
const settingsListener = new SettingsListener(config.databaseUrl, {
  checkSeconds: config.settingsCheckSeconds,
  metrics,
  log: (message, err) => app.log.warn({ err }, message),
}).register(permissions, policies)

await settingsListener.start()
relay.start((e) => app.log.error({ err: e }, 'chyba rozesílání outboxu'))
scheduler.start((job, e) => app.log.error({ err: e, job }, 'chyba úlohy plánovače'))
await app.listen({ host: '0.0.0.0', port: config.port })
await management.listen({ host: '0.0.0.0', port: config.managementPort })
app.log.info({ contract: contract.version }, 'CRM API běží')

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
    await management.close()
    await db.destroy()
    process.exit(0)
  })
}
