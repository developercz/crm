import { loadConfig } from './platform/config.js'
import { createDb } from './platform/db.js'
import { reapplyErasures } from './platform/erasure.js'
import { s3Storage } from './platform/storage.js'
import { loadShippedMessages } from './platform/messages.js'
import { createModules } from './modules/index.js'

// Po obnově databáze ze zálohy znovu uplatní výmazy osobních údajů z deníku mimo databázi (ADR-59, ADR-133).
// Spouští se před puštěním aplikace k provozu podle docs/provoz/obnova-ze-zalohy.md.
const config = loadConfig()
const storage = s3Storage(config.s3)
const modules = createModules({ storage, messages: loadShippedMessages(config.messagesDir, config.sourceLocale) })
const { db } = createDb(config.databaseUrl)
try {
  const result = await reapplyErasures(db, modules, storage, (m) => console.log(m))
  console.log(JSON.stringify(result))
} finally {
  await db.destroy()
}
