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

  // Index za provozu mimo transakci (ADR-210): založí se, zapíše se až platný, neplatný po přerušení nahradí REINDEX.
  it('migrace se značkou crm:no-transaction založí index mimo transakci a neplatný index opraví', async () => {
    database = await createTestDatabase(DATABASE_URL!)
    const index = '-- crm:no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS probe_b_v ON public.probe_b (v) WHERE v > 0\n'
    await migrate(database.url, [file('0001_a.sql', 'CREATE TABLE public.probe_b (id int, v int)'), file('0002_i.sql', index)], 'test')
    const valid = `SELECT i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = 'probe_b_v'`
    expect(await query(database.url, valid)).toEqual([{ valid: true }])
    expect(await query(database.url, `SELECT name FROM platform.schema_migrations WHERE module = 'probe' ORDER BY name`)).toEqual([{ name: '0001_a.sql' }, { name: '0002_i.sql' }])
    // Přerušená stavba nechá neplatný index a soubor nezapsaný. Další běh ho nahradí a zapíše.
    await query(database.url, `UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'public.probe_b_v'::regclass`)
    await query(database.url, `DELETE FROM platform.schema_migrations WHERE name = '0002_i.sql'`)
    await migrate(database.url, [file('0001_a.sql', 'CREATE TABLE public.probe_b (id int, v int)'), file('0002_i.sql', index)], 'test')
    expect(await query(database.url, valid)).toEqual([{ valid: true }])
    expect(await query(database.url, `SELECT count(*)::int AS n FROM platform.schema_migrations WHERE name = '0002_i.sql'`)).toEqual([{ n: 1 }])
  })

  it('značka crm:no-transaction s jiným obsahem migraci zastaví', async () => {
    database = await createTestDatabase(DATABASE_URL!)
    const bad = '-- crm:no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS probe_c ON public.probe_b (v);\nCREATE TABLE public.probe_d (id int)'
    await expect(migrate(database.url, [file('0001_a.sql', 'CREATE TABLE public.probe_b (id int, v int)'), file('0002_i.sql', bad)], 'test')).rejects.toThrow('destruktivní příkaz')
    expect(await query(database.url, `SELECT to_regclass('public.probe_d') IS NULL AS ok`)).toEqual([{ ok: true }])
  })
})
