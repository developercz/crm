import { sql } from 'kysely'
import { createDb } from './platform/db.js'
import { anonymizeDatabase, AnonymizationError, sandboxTargetError, type AnonymizationSpec } from './platform/anonymize.js'
import { modules } from './modules/index.js'

// Anonymizace kopie produkční databáze pro sandbox před zpřístupněním (ADR-213). Běží jako job obnovy sandboxu pod
// vlastníkem schémat proti izolované kopii, nikdy proti produkci: databáze musí mít v názvu sandbox a spouštějící ji
// potvrdí v SANDBOX_DATABASE_CONFIRM. Klíč náhrady vzniká náhodně a nikam se neukládá, takže náhrada je nevratná.
// Kód ukončení 1 znamená, že ověření našlo původní hodnotu nebo běh selhal: transakce se vrátila a kopii nezpřístupňovat.
const url = process.env.DATABASE_URL
if (!url) throw new Error('Chybí DATABASE_URL kopie databáze sandboxu')
const { db } = createDb(url)
try {
  const name = (await sql<{ name: string }>`SELECT current_database() AS name`.execute(db)).rows[0]!.name
  const guard = sandboxTargetError(name, process.env.SANDBOX_DATABASE_CONFIRM)
  if (guard) throw new Error(guard)
  const specs = modules.map((m) => m.anonymization).filter((s): s is AnonymizationSpec => s !== undefined)
  const result = await anonymizeDatabase(db, specs, { log: (m) => console.log(m) })
  console.log(JSON.stringify(result))
} catch (e) {
  if (e instanceof AnonymizationError) console.error(JSON.stringify(e.result))
  else console.error(e instanceof Error ? e.message : 'neznámá chyba')
  process.exitCode = 1
} finally {
  await db.destroy()
}
