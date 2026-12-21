import { loadErasureToolConfig } from './platform/config.js'
import { createDb } from './platform/db.js'
import { journalValidator, reapplyErasures } from './platform/erasure.js'
import { legacyErasureJournal, s3ErasureJournalReader, s3Storage } from './platform/storage.js'
import { loadShippedMessages } from './platform/messages.js'
import { createModules, noErasureJournal } from './modules/index.js'

// Po obnově databáze ze zálohy znovu uplatní výmazy osobních údajů z deníku mimo databázi (ADR-59, ADR-133, ADR-148).
// Spouští se před puštěním aplikace k provozu podle docs/provoz/obnova-ze-zalohy.md, s tajemstvím crm-erasure-tools:
// klíč čtenáře deníku a klíč úložiště příloh, protože výmaz příloh maže soubory. Klíč zapisovače deníku nedostane.
// Čte samostatný bucket i starý prefix erasure-journal/ v bucketu příloh, dokud ho úloha převodu nevyprázdní.
// Kód ukončení 1 znamená neplatnou nebo rozpornou položku: nic se neuplatnilo, aplikaci nepouštět k provozu
// a postupovat podle runbooku (ADR-159).
const config = loadErasureToolConfig()
const storage = s3Storage(config.s3)
const modules = createModules({ storage, erasureJournal: noErasureJournal, messages: loadShippedMessages(config.messagesDir, config.sourceLocale) })
const { db } = createDb(config.databaseUrl)
try {
  const result = await reapplyErasures(
    db,
    modules,
    { journal: s3ErasureJournalReader(config.erasureJournal), legacy: legacyErasureJournal(storage), validate: journalValidator(config.erasureJournal.schemaPath) },
    (m) => console.log(m),
  )
  console.log(JSON.stringify(result))
  if (!result.applied) process.exitCode = 1
} finally {
  await db.destroy()
}
