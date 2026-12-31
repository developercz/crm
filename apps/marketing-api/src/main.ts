import { loadShippedMessages } from '@crm/i18n-runtime/node'
import { loadConfig } from './platform/config.js'
import { loadContract } from './platform/contract.js'
import { activeTenants, createDb, withTenant } from './platform/db.js'
import { createAuthenticator } from './platform/auth.js'
import { TenantKeys } from './platform/crypto.js'
import { createLocalization } from './platform/i18n.js'
import { Journals, journalValidators, s3Journal } from './platform/journal.js'
import { buildManagement, Metrics } from './platform/metrics.js'
import { policyReader } from './platform/policies.js'
import { LocalQuota, ValkeyQuota } from './platform/quota.js'
import { deadLetterCounts, QueueWorker, Scheduler } from './platform/queue.js'
import { buildApp } from './app.js'
import { createModules } from './modules/index.js'
import { httpCrmClient } from './modules/crm_connector/client.js'
import { disabledTransport, MemoryTransport } from './modules/delivery/transport.js'
import { sql } from 'kysely'

// Jeden image, čtyři role procesu podle MARKETING_PROCESS: api, public, inbound a worker (ADR-222, ADR-240).
const config = loadConfig()
const contract = loadContract(config.contractPath)
const messages = loadShippedMessages(config.messagesDir, config.sourceLocale)
const localization = createLocalization(messages)
const { db } = createDb(config.databaseUrl)
const metrics = new Metrics()
const keys = new TenantKeys(config.tenantSecrets)
const policies = policyReader(contract)
const validators = journalValidators(config.journalSchemaDir)
// Inbound do deníků nezapisuje a klíče k nim nemá. Pokus o zápis by byl chyba programu.
const noWriter = { put: async () => Promise.reject(new Error('Proces inbound nezapisuje do deníků')) }
const journals = new Journals(
  config.journals ? { consent: s3Journal(config.journals.consent), erasure: s3Journal(config.journals.erasure) } : { consent: noWriter, erasure: noWriter },
  validators,
  (journal, outcome) => metrics.journalWrites.inc({ journal, outcome }),
)
let log = (message: string, fields: Record<string, unknown> = {}) => console.log(JSON.stringify({ level: 'warn', msg: message, ...fields }))
const quota = config.quota.backend === 'valkey' ? new ValkeyQuota({ url: config.quota.url!, ca: config.quota.ca, onFallback: () => metrics.quotaFallback.inc() }) : new LocalQuota()
if (config.quota.backend === 'local') log('kvóty běží jen lokálně v podu (QUOTA_BACKEND=local)')
const crm = new Map(config.crm.map((c) => [c.tenantId, { client: httpCrmClient(c), webhookSecrets: c.webhookSecrets }]))
const transport = config.email.transport === 'memory' ? new MemoryTransport() : disabledTransport
if (transport === disabledTransport && config.process === 'worker') log('poskytovatel e-mailu není vybraný, potvrzovací zprávy čekají v outboxu (ADR-226)')
const registry = createModules({ db, contract, policies, localization, keys, journals, quota, metrics, transport, publicBaseUrl: config.publicBaseUrl, senders: config.email.senders, providerWebhookSecrets: config.email.providerWebhookSecrets, crm })

metrics.gauge('marketing_dead_letter_items', 'Položky inboxu a outboxu ve stavu dead (ADR-135)', () => deadLetterCounts(db))
metrics.gauge('marketing_erasure_requests_overdue', 'Čekající žádosti o výmaz v Marketingu po lhůtě erasure_request_due_days (ADR-270)', async () => {
  let value = 0
  for (const t of await activeTenants(db)) value += await withTenant(db, t, (tx) => registry.ports.privacy.overdueRequests(tx))
  return [{ labels: {}, value }]
})
const management = await buildManagement(metrics, async () => {
  await sql`SELECT 1`.execute(db)
  return true
})

const stops: (() => Promise<unknown>)[] = []
if (config.process === 'worker') {
  const worker = new QueueWorker(
    db,
    policies,
    new Map(registry.modules.flatMap((m) => Object.entries(m.outboxHandlers ?? {}))),
    new Map(registry.modules.flatMap((m) => Object.entries(m.inboxHandlers ?? {}))),
    metrics,
    (message, fields) => log(message, { err_type: (fields.err as Error | undefined)?.name, queue: fields.queue, type: fields.type }),
  )
  const scheduler = new Scheduler(db, registry.modules.flatMap((m) => m.jobs ?? []), metrics, (message, fields) => log(message, { err_type: (fields.err as Error | undefined)?.name, job: fields.job }))
  worker.start()
  scheduler.start()
  stops.push(() => worker.stop(), () => scheduler.stop())
  log('worker Marketingu běží')
} else {
  const app = await buildApp({
    process: config.process,
    contract,
    db,
    modules: registry.modules,
    localization,
    metrics,
    logLevel: config.logLevel,
    trustProxyHops: 1,
    ...(config.process === 'api' ? { authenticate: createAuthenticator({ issuer: config.oidc.issuer, audience: config.oidc.audience, roles: contract.roles, jwksUrl: config.oidc.jwksUrl, maxLifetimeSeconds: config.oidc.maxLifetimeSeconds }) } : {}),
  })
  log = (message, fields = {}) => app.log.warn(fields, message)
  await app.listen({ host: '0.0.0.0', port: config.port })
  stops.push(() => app.close())
  app.log.info({ contract: contract.version, process: config.process }, 'Marketing běží')
}
await management.listen({ host: '0.0.0.0', port: config.managementPort })

// Řízené ukončení při rolling deploy: nové požadavky odmítnout, rozpracované dokončit.
let stopping = false
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, async () => {
    if (stopping) return
    stopping = true
    for (const stop of stops) await stop()
    await quota.close()
    await management.close()
    await db.destroy()
    process.exit(0)
  })
}
