import { loadShippedMessages } from '@crm/i18n-runtime/node'
import { loadConfig } from './platform/config.js'
import { loadContract } from './platform/contract.js'
import { createDb } from './platform/db.js'
import { TenantKeys } from './platform/crypto.js'
import { createLocalization } from './platform/i18n.js'
import { Journals, journalValidators, s3Journal } from './platform/journal.js'
import { policyReader } from './platform/policies.js'
import { LocalQuota } from './platform/quota.js'
import { createModules } from './modules/index.js'
import { SendRates } from './modules/delivery/rates.js'
import { disabledTransport } from './modules/delivery/transport.js'
import { blockSending, replayJournals } from './restore.js'

// Nástroj obnovy ze zálohy (docs/marketing/provoz/obnova-ze-zalohy.md). Má klíč deníků jen pro čtení.
//   restore-cli block --restore-point <ISO>   zablokuje odesílání všech tenantů
//   restore-cli replay --since <ISO> [--keep-blocked]   přehraje deníky a zapne odesílání
const [command, ...rest] = process.argv.slice(2)
const arg = (name: string) => {
  const i = rest.indexOf(name)
  return i >= 0 ? rest[i + 1] : undefined
}
const config = loadConfig({ ...process.env, MARKETING_PROCESS: 'worker' })
const contract = loadContract(config.contractPath)
const { db } = createDb(config.databaseUrl)
const validators = journalValidators(config.journalSchemaDir)
if (!config.journals) throw new Error('Chybí konfigurace deníků')
const readers = { consent: s3Journal(config.journals.consent), erasure: s3Journal(config.journals.erasure) }
// Nástroj do deníků nezapisuje. Přehrání zapisuje důkazy s kanálem journal_replay bez nové položky deníku.
const noWriter = { put: async () => Promise.reject(new Error('Nástroj obnovy do deníků nezapisuje')) }
const registry = createModules({
  db,
  contract,
  policies: policyReader(contract),
  localization: createLocalization(loadShippedMessages(config.messagesDir, config.sourceLocale)),
  keys: new TenantKeys(config.tenantSecrets),
  journals: new Journals({ consent: noWriter, erasure: noWriter }, validators),
  quota: new LocalQuota(),
  metrics: null,
  transport: disabledTransport,
  rates: new SendRates(),
  publicBaseUrl: config.publicBaseUrl,
  senders: new Map(),
  providerWebhookSecrets: new Map(),
  crm: new Map(),
})
const time = (name: string) => {
  const v = arg(name)
  if (!v || Number.isNaN(Date.parse(v))) throw new Error(`Chybí platný čas ${name} ve tvaru ISO 8601`)
  return new Date(v)
}
const out = (o: unknown) => console.log(JSON.stringify(o))
if (command === 'block') out({ blocked: await blockSending(db, registry, time('--restore-point')) })
else if (command === 'replay') out(await replayJournals({ db, registry, readers, validators, since: time('--since'), openSending: !rest.includes('--keep-blocked') }))
else throw new Error('Použití: restore-cli block --restore-point <ISO> | replay --since <ISO> [--keep-blocked]')
await db.destroy()
