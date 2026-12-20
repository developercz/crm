import { loadErasureToolConfig } from './platform/config.js'
import { createDb } from './platform/db.js'
import { journalValidator, verifyJournal } from './platform/erasure.js'
import { legacyErasureJournal, s3ErasureJournalReader, s3Storage } from './platform/storage.js'
import { completedErasureRequestIds } from './modules/privacy/index.js'

// Kontrola deníku výmazů (ADR-133, ADR-148): každá dokončená žádost má platnou položku v samostatném bucketu deníku,
// starý prefix erasure-journal/ v bucketu příloh je převedený a žádná položka není neplatná. Běží s tajemstvím
// crm-erasure-tools (klíč čtenáře deníku), postup je v docs/provoz/obnova-ze-zalohy.md.
// Výstup je jeden řádek JSON. Kód ukončení 0 vše v pořádku, 1 nález, 2 chybné parametry.
const [command, ...rest] = process.argv.slice(2)
if (command !== 'verify' || rest.length) {
  console.error('Použití: node dist/erasure-journal-cli.js verify')
  process.exit(2)
}
const config = loadErasureToolConfig()
const { db } = createDb(config.databaseUrl)
try {
  const result = await verifyJournal(await completedErasureRequestIds(db), {
    journal: s3ErasureJournalReader(config.erasureJournal),
    legacy: legacyErasureJournal(s3Storage(config.s3)),
    validate: journalValidator(config.erasureJournal.schemaPath),
  })
  console.log(JSON.stringify(result))
  process.exitCode = result.ok ? 0 : 1
} finally {
  await db.destroy()
}
