import pg from 'pg'
import { afterEach, describe, expect, it } from 'vitest'
import { isDbEnvironment, migrate, type MigrationFile } from '../src/platform/migrate.js'
import { createTestDatabase } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL

const file = (name: string, sql: string): MigrationFile => ({ module: 'probe', name, sql, checksum: name })

// Značka prostředí databáze (ADR-140). Zapíše se při prvním běhu migrací a pak se jen ověřuje.
describe.skipIf(!DATABASE_URL)('značka prostředí databáze', () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>> | null = null
  afterEach(async () => {
    await database?.dispose()
    database = null
  })

  const query = async (url: string, text: string) => {
    const c = new pg.Client({ connectionString: url })
    await c.connect()
    try {
      return (await c.query(text)).rows
    } finally {
      await c.end()
    }
  }

  it('chybějící značka se zapíše z parametru a další běh se stejným prostředím projde', async () => {
    database = await createTestDatabase(DATABASE_URL!)
    const logs: string[] = []
    await migrate(database.url, [], 'staging', (m) => logs.push(m))
    expect(logs).toContain('značka prostředí databáze zapsána: staging')
    expect(await query(database.url, 'SELECT id, kind FROM platform.database_environment')).toEqual([{ id: 1, kind: 'staging' }])
    await migrate(database.url, [file('0001_a.sql', 'CREATE TABLE public.probe_a (id int)')], 'staging')
    expect(await query(database.url, `SELECT to_regclass('public.probe_a') IS NOT NULL AS ok`)).toEqual([{ ok: true }])
  })

  it('neshoda prostředí zastaví běh před první migrací a značku nezmění', async () => {
    database = await createTestDatabase(DATABASE_URL!)
    await migrate(database.url, [], 'dev')
    await expect(migrate(database.url, [file('0001_a.sql', 'CREATE TABLE public.probe_a (id int)')], 'prod')).rejects.toThrow('Databáze má značku prostředí dev, migrace běží pro prod')
    expect(await query(database.url, `SELECT to_regclass('public.probe_a') IS NULL AS ok`)).toEqual([{ ok: true }])
    expect(await query(database.url, 'SELECT count(*)::int AS n FROM platform.schema_migrations')).toEqual([{ n: 0 }])
    expect(await query(database.url, 'SELECT kind FROM platform.database_environment')).toEqual([{ kind: 'dev' }])
  })

  it('neznámé prostředí odmítne dřív, než se připojí', async () => {
    expect(isDbEnvironment('prod')).toBe(true)
    expect(isDbEnvironment('production')).toBe(false)
    expect(isDbEnvironment(undefined)).toBe(false)
    await expect(migrate('postgres://nikdo@127.0.0.1:1/x', [], 'production' as never)).rejects.toThrow('Neznámé prostředí databáze production')
  })

  it('značka má jediný řádek s povoleným druhem', async () => {
    database = await createTestDatabase(DATABASE_URL!)
    await migrate(database.url, [], 'test')
    await expect(query(database.url, `INSERT INTO platform.database_environment (id, kind) VALUES (2, 'dev')`)).rejects.toMatchObject({ code: '23514' })
    await expect(query(database.url, `UPDATE platform.database_environment SET kind = 'jiné'`)).rejects.toMatchObject({ code: '23514' })
  })
})
