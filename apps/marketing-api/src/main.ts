import { loadShippedMessages } from '@crm/i18n-runtime/node'
import { loadConfig } from './platform/config.js'
import { loadContract } from './platform/contract.js'
import { createDb } from './platform/db.js'
import { startTracing } from './platform/tracing.js'
import { createAuthenticator } from './platform/auth.js'
import { TenantKeys } from './platform/crypto.js'
import { createLocalization } from './platform/i18n.js'
import { Journals, journalValidators, s3Journal } from './platform/journal.js'
import { buildManagement, Metrics } from './platform/metrics.js'
import { policyReader } from './platform/policies.js'
import { LocalQuota, ValkeyQuota } from './platform/quota.js'
import { QueueWorker, Scheduler } from './platform/queue.js'
import { registerGauges } from './platform/observability.js'
import { buildApp } from './app.js'
import { createModules } from './modules/index.js'
import { httpCrmClient } from './modules/crm_connector/client.js'
import { disabledTransport, MemoryTransport, type EmailTransport } from './modules/delivery/transport.js'
import { parseSesConfig, SesTransport } from './modules/delivery/ses.js'
import { outboundLimits, SendRates } from './modules/delivery/rates.js'
import { createGateway, gatewayFetch, outboundHttp, ValkeyQuotaStore } from './platform/outbound.js'
import { sql } from 'kysely'

// Jeden image, čtyři role procesu podle MARKETING_PROCESS: api, public, inbound a worker (ADR-222, ADR-240).
const config = loadConfig()
const contract = loadContract(config.contractPath)
const messages = loadShippedMessages(config.messagesDir, config.sourceLocale)
const localization = createLocalization(messages)
const { db, pool } = createDb(config.databaseUrl, { max: config.databasePoolMax })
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
// Brána odchozích volání se sdíleným stavem ve Valkey (ADR-255, ADR-273). Jediná cesta k poskytovateli e-mailu.
const rates = new SendRates()
const outboundStore = config.quota.backend === 'valkey' ? new ValkeyQuotaStore({ url: config.quota.url!, ca: config.quota.ca, onUnavailable: () => metrics.quotaFallback.inc() }) : null
const gateway = createGateway({
  store: outboundStore,
  limits: outboundLimits(rates),
  // Účet SES slouží jen Marketingu, rezerva pro jiné integrace je nulová. Transakčním zprávám zůstává podíl z politiky tenanta.
  reserves: { partnerReservePercent: async () => 0, realtimeReservePercent: async (_system, scope) => rates.reserveOf(scope) },
  metrics: metrics.outbound(),
  maxReplicas: config.maxReplicas,
  log: (message) => log(message),
})
// Klient CRM volá jen přes bránu odchozích volání se sdíleným čekáním po 429 (ADR-324).
const crm = new Map(config.crm.map((c) => [c.tenantId, { client: httpCrmClient(c, gatewayFetch(gateway, c.tenantId), (method, status) => metrics.crmRequests.inc({ method, status })), webhookSecrets: c.webhookSecrets }]))
let transport: EmailTransport = disabledTransport
if (config.email.transport === 'memory') transport = new MemoryTransport()
if (config.email.transport === 'ses') {
  const ses = parseSesConfig(process.env, { credentials: config.process === 'worker' })
  const http = outboundHttp({ gateway, allowlist: { ses: [`email.${ses.region}.amazonaws.com`], ses_admin: [`email.${ses.region}.amazonaws.com`], sns: [`sns.${ses.region}.amazonaws.com`] } })
  transport = new SesTransport(ses, http)
}
if (transport === disabledTransport && config.process === 'worker') log('poskytovatel e-mailu není nastavený, zprávy čekají ve frontě delivery.outgoing (ADR-226)')
const registry = createModules({ db, contract, policies, localization, keys, journals, quota, metrics, transport, publicBaseUrl: config.publicBaseUrl, senders: config.email.senders, providerWebhookSecrets: config.email.providerWebhookSecrets, crm, rates, dispatch: config.dispatch, sequenceSteps: config.sequenceSteps, log: (message, fields) => log(message, fields) })
const valkey = [
  ...(quota instanceof ValkeyQuota ? [{ name: 'quota' as const, available: () => quota.available() }] : []),
  ...(outboundStore ? [{ name: 'outbound' as const, available: () => outboundStore.available }] : []),
]
registerGauges(metrics, { db, pool, poolMax: config.databasePoolMax, valkey }, registry.modules, { database: config.process === 'worker' })
// Trasování podle proměnných OTEL_* (ADR-323). Bez adresy sběrače se neexportuje, kontext a traceparent běží dál.
const tracing = startTracing({ log: { warn: (obj, message) => log(message, obj), error: (obj, message) => log(message, obj) } })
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
  // Smyčky modulů s krátkým intervalem, například dispečer brány odesílání (ADR-276).
  for (const loop of registry.modules.flatMap((m) => m.workers ?? [])) {
    let timer: NodeJS.Timeout | null = null
    let running: Promise<unknown> = Promise.resolve()
    const tick = async () => {
      running = metrics.loop(loop.name, () => loop.runOnce()).catch((e: unknown) => log('chyba smyčky workeru', { loop: loop.name, err_type: (e as Error)?.name }))
      await running
      if (timer) timer = setTimeout(tick, loop.intervalMs)
    }
    timer = setTimeout(tick, loop.intervalMs)
    stops.push(async () => {
      if (timer) clearTimeout(timer)
      timer = null
      await running
    })
  }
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
  app.log.info({ contract: contract.version, process: config.process, tracing_export: tracing.exporting }, 'Marketing běží')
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
    await gateway.close()
    await outboundStore?.close()
    await management.close()
    await db.destroy()
    await tracing.shutdown().catch((e: unknown) => log('odeslání zbylých spanů selhalo', { err_type: (e as Error)?.name }))
    process.exit(0)
  })
}
