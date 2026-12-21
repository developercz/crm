import { loadErasureToolConfig } from './platform/config.js'
import { createDb } from './platform/db.js'
import { journalValidator, verifyJournal } from './platform/erasure.js'
import { legacyErasureJournal, s3ErasureJournalReader, s3Storage } from './platform/storage.js'
import { completedJournalEntries, journalCheckCutoff, recordJournalCheck } from './modules/privacy/index.js'

// Úplná kontrola deníku výmazů (ADR-133, ADR-148, ADR-159): každá dokončená žádost má v samostatném bucketu položku s obsahem
// podle žádosti, starý prefix erasure-journal/ v bucketu příloh je převedený a žádná položka není neplatná. Běží s tajemstvím
// crm-erasure-tools (klíč čtenáře deníku), postup je v docs/provoz/obnova-ze-zalohy.md. Výsledek uloží jako denní kontrola
// do privacy.journal_checks, takže metriky a alerty po nápravě hned odpovídají.
// Výstup je jeden řádek JSON. Kód ukončení 0 vše v pořádku, 1 nález, 2 chybné parametry.
const [command, ...rest] = process.argv.slice(2)
if (command !== 'verify' || rest.length) {
  console.error('Použití: node dist/erasure-journal-cli.js verify')
  process.exit(2)
}
const config = loadErasureToolConfig()
const { db } = createDb(config.databaseUrl)
try {
  const now = new Date()
  const { verification, check } = await verifyJournal(await completedJournalEntries(db, journalCheckCutoff(now)), {
    journal: s3ErasureJournalReader(config.erasureJournal),
    legacy: legacyErasureJournal(s3Storage(config.s3)),
    validate: journalValidator(config.erasureJournal.schemaPath),
  })
  await recordJournalCheck(db, check, now)
  console.log(JSON.stringify(verification))
  process.exitCode = verification.ok ? 0 : 1
} finally {
  await db.destroy()
}
