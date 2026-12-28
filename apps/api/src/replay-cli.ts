import { loadConfig } from './platform/config.js'
import { loadContract } from './platform/contract.js'
import { createDb } from './platform/db.js'
import { eventHandlersOf } from './platform/erasure.js'
import { loadShippedMessages } from './platform/messages.js'
import { PermissionService } from './platform/permissions.js'
import { runReplayCommand } from './platform/replay-command.js'
import { s3Storage } from './platform/storage.js'
import { createModules, noErasureJournal } from './modules/index.js'
import { changeDeadDeliveries, listDeadDeliveries } from './modules/webhooks/index.js'

// Výpis, přehrání a uzavření položek dead letter fronty (ADR-135, ADR-158). Spouští ho admin s přístupem k nasazení jako Job v image API
// se stejným digestem a tajemstvím crm-api, postup je v docs/provoz/dead-letter-replay.md.
// Běží pod rolí API (ADR-131): čte uživatele a oprávnění rolí, mění inbox a outbox a přidává audit.
const config = loadConfig()
const contract = loadContract(config.contractPath)
const modules = createModules({ storage: s3Storage(config.s3), erasureJournal: noErasureJournal, messages: loadShippedMessages(config.messagesDir, config.sourceLocale), docusign: config.docusign })
const { db } = createDb(config.databaseUrl)
const permissions = new PermissionService(db, contract, 0)
try {
  process.exitCode = await runReplayCommand(process.argv.slice(2), {
    db,
    // Dead letter odchozích webhooků (ADR-218).
    webhooks: { list: (subscriptionId, limit) => listDeadDeliveries(db, subscriptionId, limit), change: (command, selection, actor) => changeDeadDeliveries(db, command, selection, actor) },
    knownHandlers: new Set(eventHandlersOf(modules).map((h) => h.name)),
    roleHas: (role, permission) => permissions.roleHas(role, permission),
    out: (line) => console.log(line),
  })
} finally {
  await db.destroy()
}
