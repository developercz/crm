import { sql } from 'kysely'
import type { Db, Tx } from './db.js'

// Kanál, na kterém pody poslouchají změny nastavení (ADR-136).
export const SETTINGS_CHANNEL = 'crm_settings'

// Oblast změny. Posluchač zahazuje všechny cache bez ohledu na oblast, oblast slouží jen k diagnostice.
export type SettingsScope = 'permissions' | 'policies' | 'flags' | 'custom_fields'

// Obsah notifikace. Nese jen novou verzi a oblast, žádné hodnoty nastavení ani identifikátory uživatelů.
export type SettingsNotice = { version: string; scope: SettingsScope }

// Změna oprávnění rolí, politik nebo flagů. V předané transakci zvýší čítač verze nastavení a pošle pg_notify.
// Postgres notifikaci doručí až po commitu a při rollbacku ji zahodí, takže zneplatnění je atomické se změnou (ADR-136).
// Jediná cesta, jak moduly do platform.settings_version sahají (ADR-139).
export async function settingsChanged(tx: Tx, scope: SettingsScope): Promise<string> {
  const row = await tx
    .updateTable('platform.settings_version')
    .set({ version: sql`version + 1`, changed_at: new Date() })
    .where('id', '=', 1)
    .returning('version')
    .executeTakeFirstOrThrow()
  const notice: SettingsNotice = { version: String(row.version), scope }
  await sql`SELECT pg_notify(${SETTINGS_CHANNEL}, ${JSON.stringify(notice)})`.execute(tx)
  return notice.version
}

// Aktuální verze nastavení. Čte ji posluchač při připojení a kontrolním dotazu.
export async function readSettingsVersion(db: Db | Tx): Promise<string> {
  const row = await db.selectFrom('platform.settings_version').select('version').where('id', '=', 1).executeTakeFirstOrThrow()
  return String(row.version)
}
