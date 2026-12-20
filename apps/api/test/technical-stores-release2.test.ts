import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterEach, describe, expect, it } from 'vitest'
import { migrate, readMigrations } from '../src/platform/migrate.js'
import { migrationOrder } from '../src/platform/modules.js'
import { createTestDatabase, MIGRATIONS_DIR, modules } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const RELEASE_2 = '0014_technical_stores_no_pii.sql'

// Vydání 2 úkolu B6 (ADR-142): omezení CHECK nad technickými úložišti a kontrola, že žádný pod bez vydání 1 nezapisuje.
describe.skipIf(!DATABASE_URL)('migrace vydání 2 technických úložišť (ADR-142)', () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>> | null = null
  afterEach(async () => {
    await database?.dispose()
    database = null
  })

  const all = () => readMigrations(MIGRATIONS_DIR, migrationOrder(modules))
  const withClient = async <T,>(url: string, fn: (c: pg.Client) => Promise<T>) => {
    const c = new pg.Client({ connectionString: url })
    await c.connect()
    try {
      return await fn(c)
    } finally {
      await c.end()
    }
  }
  const key = (body: string | null) =>
    `INSERT INTO platform.idempotency_keys (user_id, operation_id, key, request_hash, status_code, response_body) VALUES ('${randomUUID()}', 'createContact', '${randomUUID()}', 'h', 201, ${body === null ? 'NULL' : `'${body}'::jsonb`})`
  const inbox = (handler: string, lastError: string) => `INSERT INTO platform.inbox (handler, event_id, status, attempts, last_error) VALUES ('${handler}', '${randomUUID()}', 'dead', 5, '${lastError}')`

  it('klíč s tělem ze starého podu migraci zastaví, po jeho úklidu projde a omezení pak platí', async () => {
    database = await createTestDatabase(DATABASE_URL!)
    const url = database.url
    const files = all()
    expect(files.map((f) => `${f.module}/${f.name}`)).toContain(`platform/${RELEASE_2}`)
    await migrate(url, files.filter((f) => f.name !== RELEASE_2), 'test')

    await withClient(url, async (c) => {
      await c.query(key('{"id":"x","last_name":"Malá","email":"jana@x.cz"}'))
      await c.query(key(null))
      await c.query(inbox('test.stary', 'Error: kontakt Jana Malá jana@x.cz'))
      await c.query(inbox('test.novy', 'DatabaseError:23505:0b9a3c1e-2f4d-4c55-9a8b-7e6d5c4b3a21'))
      await c.query(inbox('test.vypnuty', 'module_disabled'))
    })
    await expect(migrate(url, files, 'test')).rejects.toThrow(/B6 vydání 2: 1 klíčů idempotence má tělo odpovědi/)
    const applied = await withClient(url, async (c) => (await c.query(`SELECT name FROM platform.schema_migrations WHERE name = '${RELEASE_2}'`)).rows)
    expect(applied).toEqual([])
    // Migrace nic nezměnila, starý tvar last_error zůstal.
    expect(await withClient(url, async (c) => (await c.query(`SELECT last_error FROM platform.inbox WHERE handler = 'test.stary'`)).rows[0].last_error)).toContain('Malá')

    // Úklid po 24 hodinách klíč starého podu smaže, pak migrace projde.
    await withClient(url, (c) => c.query('DELETE FROM platform.idempotency_keys WHERE response_body IS NOT NULL'))
    await migrate(url, files, 'test')
    await withClient(url, async (c) => {
      const rows = (await c.query(`SELECT handler, last_error FROM platform.inbox WHERE handler LIKE 'test.%' ORDER BY handler`)).rows
      expect(rows).toEqual([
        { handler: 'test.novy', last_error: 'DatabaseError:23505:0b9a3c1e-2f4d-4c55-9a8b-7e6d5c4b3a21' },
        { handler: 'test.stary', last_error: null },
        { handler: 'test.vypnuty', last_error: 'module_disabled' },
      ])
      await expect(c.query(key('{"id":"x"}'))).rejects.toMatchObject({ code: '23514', constraint: 'idempotency_keys_no_response_body' })
      await expect(c.query(inbox('test.text', 'Error: Jana Malá'))).rejects.toMatchObject({ code: '23514', constraint: 'inbox_last_error_code' })
      await expect(c.query(inbox('test.dlouhy', 'a'.repeat(201)))).rejects.toMatchObject({ code: '23514' })
      await c.query(key(null))
    })
  })

  it('nová databáze bez dat projde všemi migracemi najednou', async () => {
    database = await createTestDatabase(DATABASE_URL!)
    await migrate(database.url, all(), 'test')
    const constraints = await withClient(database.url, async (c) =>
      (await c.query(`SELECT conname FROM pg_constraint WHERE conname IN ('idempotency_keys_no_response_body', 'inbox_last_error_code') ORDER BY conname`)).rows.map((r) => r.conname),
    )
    expect(constraints).toEqual(['idempotency_keys_no_response_body', 'inbox_last_error_code'])
  })
})
