import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { grantRuntime, migrate, readMigrations } from '../src/platform/migrate.js'
import { migrationOrder } from '../src/platform/modules.js'
import { createTestDatabase, MIGRATIONS_DIR, modules } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL

// API běží pod rolí jen s právy k datům, schéma mění jen migrace pod vlastníkem (ADR-131).
describe.skipIf(!DATABASE_URL)('práva role API', () => {
  const role = `crm_app_${randomUUID().replaceAll('-', '').slice(0, 10)}`
  const password = randomUUID()
  let database: Awaited<ReturnType<typeof createTestDatabase>>
  let app: pg.Client

  beforeAll(async () => {
    database = await createTestDatabase(DATABASE_URL!)
    await migrate(database.url, readMigrations(MIGRATIONS_DIR, migrationOrder(modules)), 'test')
    const admin = new pg.Client({ connectionString: database.url })
    await admin.connect()
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`)
    await admin.end()
    await grantRuntime(database.url, role)
    // Opakovaný běh je bez chyby, migrace ho spouští po každém nasazení.
    await grantRuntime(database.url, role)
    const url = new URL(database.url)
    url.username = role
    url.password = password
    app = new pg.Client({ connectionString: url.toString() })
    await app.connect()
  })
  afterAll(async () => {
    await app?.end()
    await database?.dispose()
    const admin = new pg.Client({ connectionString: DATABASE_URL })
    await admin.connect()
    await admin.query(`DROP ROLE IF EXISTS ${role}`)
    await admin.end()
  })

  const denied = async (query: string, params: unknown[] = []) => {
    await expect(app.query(query, params)).rejects.toMatchObject({ code: '42501' })
  }

  it('čte a zapisuje data modulů', async () => {
    const id = randomUUID()
    await app.query(`INSERT INTO core.accounts (id, name, owner_id, version) VALUES ($1, 'Role', $2, 1)`, [id, randomUUID()])
    await app.query(`UPDATE core.accounts SET name = 'Role 2' WHERE id = $1`, [id])
    expect((await app.query('SELECT name FROM core.accounts WHERE id = $1', [id])).rows[0].name).toBe('Role 2')
    await app.query('DELETE FROM platform.idempotency_keys WHERE false')
  })

  it('audit jen přidává a maže důvod, jinak ho nezmění ani nesmaže', async () => {
    const id = randomUUID()
    await app.query(
      `INSERT INTO platform.audit_events (actor_type, actor_id, action, outcome, entity_type, entity_id, changed_fields, reason, correlation_id)
       VALUES ('user', $1, 'test', 'success', 'account', $2, '{}', 'důvod', 'x')`,
      [randomUUID(), id],
    )
    await app.query(`UPDATE platform.audit_events SET reason = NULL WHERE entity_id = $1`, [id])
    await denied(`UPDATE platform.audit_events SET action = 'jiná' WHERE entity_id = $1`, [id])
    await denied('DELETE FROM platform.audit_events WHERE entity_id = $1', [id])
    await denied('TRUNCATE platform.audit_events')
  })

  it('schéma ani historii migrací nezmění', async () => {
    await denied('CREATE TABLE core.navic (id int)')
    await denied('ALTER TABLE core.accounts ADD COLUMN navic int')
    await denied('DROP TABLE core.accounts')
    await denied(`INSERT INTO platform.schema_migrations (module, name, checksum) VALUES ('x', 'y', 'z')`)
  })

  it('značku prostředí jen čte (ADR-140)', async () => {
    expect((await app.query('SELECT kind FROM platform.database_environment')).rows).toEqual([{ kind: 'test' }])
    await denied(`UPDATE platform.database_environment SET kind = 'prod'`)
    await denied('DELETE FROM platform.database_environment')
    await denied(`INSERT INTO platform.database_environment (id, kind) VALUES (1, 'prod')`)
  })

  it('neexistující role zastaví migraci', async () => {
    await expect(grantRuntime(database.url, `chybi_${randomUUID().slice(0, 8)}`)).rejects.toThrow(/neexistuje/)
  })
})
