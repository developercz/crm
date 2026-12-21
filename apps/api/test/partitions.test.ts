import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterEach, describe, expect, it } from 'vitest'
import { DESTRUCTIVE_EXCEPTIONS, grantRuntime, migrate, readMigrations, type DbEnvironment, type MigrationFile } from '../src/platform/migrate.js'
import { migrationOrder } from '../src/platform/modules.js'
import { createDb } from '../src/platform/db.js'
import { activityInfo, partitionsJob } from '../src/modules/activities/index.js'
import type { JobContext } from '../src/platform/scheduler.js'
import { createTestDatabase, MIGRATIONS_DIR, modules } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const PARTITION = DESTRUCTIVE_EXCEPTIONS[0]!
const isPartition = (f: MigrationFile) => f.module === PARTITION.module && f.name === PARTITION.name
const all = () => readMigrations(MIGRATIONS_DIR, migrationOrder(modules))
// Stav před přestavbou: bez přestavby a bez pozdějších migrací aktivit, které už počítají s partitionovanou tabulkou.
const before = () => all().filter((f) => !(f.module === PARTITION.module && f.name >= PARTITION.name))

// Měsíc v UTC posunutý o n měsíců od aktuálního, ve tvaru názvu partition.
function monthName(offset: number) {
  const d = new Date()
  const m = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + offset, 1))
  return `activities_${m.getUTCFullYear()}_${String(m.getUTCMonth() + 1).padStart(2, '0')}`
}

async function withClient<T>(url: string, run: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: url })
  await c.connect()
  try {
    return await run(c)
  } finally {
    await c.end()
  }
}

const partitionsOf = (c: pg.Client) =>
  c
    .query(`SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid WHERE i.inhparent = 'activities.activities'::regclass ORDER BY 1`)
    .then((r) => r.rows.map((x) => x.relname as string))

const insertLegacy = (c: pg.Client, occurredAt: string, externalId: string | null, contactId: string | null = null) => {
  const id = randomUUID()
  return c
    .query(
      `INSERT INTO activities.activities (id, kind, occurred_at, subject, body_snippet, contact_id, actor_id, source_system, external_id, created_at)
       VALUES ($1, 'email', $2, 'Předmět', 'Úryvek', $3, $4, $5, $6, '2026-01-02T03:04:05.123456Z')`,
      [id, occurredAt, contactId, randomUUID(), externalId ? 'mail_m365' : 'crm', externalId],
    )
    .then(() => id)
}

describe.skipIf(!DATABASE_URL)('přestavba aktivit na partition (ADR-140, ADR-145)', () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>> | null = null
  afterEach(async () => {
    await database?.dispose()
    database = null
  })
  const fresh = async () => (database = await createTestDatabase(DATABASE_URL!)).url

  it('nová databáze má partitionované aktivity, partition aktuálního a tří následujících měsíců, výchozí partition a tabulku klíčů', async () => {
    const url = await fresh()
    await migrate(url, all(), 'test')
    await withClient(url, async (c) => {
      const kind = await c.query(`SELECT relkind FROM pg_class WHERE oid = 'activities.activities'::regclass`)
      expect(kind.rows[0].relkind).toBe('p')
      const parts = await partitionsOf(c)
      expect(parts).toEqual(expect.arrayContaining([monthName(0), monthName(1), monthName(2), monthName(3), 'activities_default']))
      expect(parts.length).toBe(5)
      const pk = await c.query(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'activities.activities'::regclass AND contype = 'p'`)
      expect(pk.rows[0].def).toBe('PRIMARY KEY (id, occurred_at)')
      expect((await c.query(`SELECT to_regclass('activities.connector_keys') IS NOT NULL AS ok`)).rows[0].ok).toBe(true)
      // Indexy odkazů a autora jsou partitionované a končí id kvůli řazení listActivities.
      const idx = await c.query(`SELECT indexrelid::regclass::text AS name, pg_get_indexdef(indexrelid) AS def FROM pg_index WHERE indrelid = 'activities.activities'::regclass ORDER BY 1`)
      const defs = Object.fromEntries(idx.rows.map((r) => [r.name, r.def]))
      for (const col of ['account', 'contact', 'deal', 'lead', 'actor']) {
        expect(defs[`activities.activities_${col}`]).toContain(`(${col}_id, occurred_at DESC, id DESC)`)
      }
      const status = await c.query('SELECT * FROM activities.partition_status()')
      expect(status.rows[0]).toEqual({ missing: 0, default_rows: 0 })
    })
  })

  it('převod zachová řádky beze změny včetně id, založí klíče konektorů a příloha aktivitu dál najde', async () => {
    const url = await fresh()
    await migrate(url, before(), 'dev')
    const ids = await withClient(url, async (c) => {
      const a = await insertLegacy(c, '2025-03-15T10:00:00Z', 'm-1')
      const b = await insertLegacy(c, '2025-07-31T23:59:59.999999Z', null)
      const d = await insertLegacy(c, '2026-02-01T00:00:00Z', 'm-2')
      await c.query(
        `INSERT INTO attachments.attachments (id, document_id, version, parent_type, parent_id, filename, mime, size_bytes, sha256, status, storage_key)
         VALUES ($1, $2, 1, 'activity', $3, 'a.pdf', 'application/pdf', 10, repeat('a', 64), 'available', $4)`,
        [randomUUID(), randomUUID(), a, randomUUID()],
      )
      return [a, b, d]
    })
    const snapshot = (c: pg.Client) => c.query(`SELECT * FROM activities.activities ORDER BY id`).then((r) => r.rows)
    const old = await withClient(url, snapshot)
    const logs: string[] = []
    await migrate(url, all(), 'dev', (m) => logs.push(m))
    expect(logs.join('\n')).toContain('převedeno 3 aktivit a 2 klíčů konektorů')
    expect(logs.join('\n')).toContain('výjimka podle ADR-140 v prostředí dev')
    await withClient(url, async (c) => {
      // Sloupce z doby před přestavbou se nezmění. Sloupce přidané pozdějšími migracemi (původ z importu, ADR-143) jsou prázdné.
      const now = await snapshot(c)
      const columns = Object.keys(old[0])
      expect(now.map((r) => Object.fromEntries(columns.map((k) => [k, r[k]])))).toEqual(old)
      for (const r of now) expect([r.origin_system, r.origin_object, r.origin_id]).toEqual([null, null, null])
      const parts = await partitionsOf(c)
      expect(parts).toEqual(expect.arrayContaining(['activities_2025_03', 'activities_2025_07', 'activities_2026_02', monthName(0), monthName(3), 'activities_default']))
      // Hranice měsíce je v UTC, poslední mikrosekunda července zůstává v červenci.
      const where = await c.query(`SELECT id, tableoid::regclass::text AS part FROM activities.activities ORDER BY occurred_at`)
      expect(where.rows.map((r) => r.part)).toEqual(['activities.activities_2025_03', 'activities.activities_2025_07', 'activities.activities_2026_02'])
      const keys = await c.query(`SELECT source_system, external_id, activity_id FROM activities.connector_keys ORDER BY external_id`)
      expect(keys.rows).toEqual([
        { source_system: 'mail_m365', external_id: 'm-1', activity_id: ids[0] },
        { source_system: 'mail_m365', external_id: 'm-2', activity_id: ids[2] },
      ])
      expect((await c.query(`SELECT to_regclass('activities.activities_legacy') IS NULL AS ok`)).rows[0].ok).toBe(true)
    })
    const { db } = createDb(url)
    try {
      const parent = await db.selectFrom('attachments.attachments').select('parent_id').where('parent_type', '=', 'activity').executeTakeFirstOrThrow()
      expect(await activityInfo(db, parent.parent_id)).toMatchObject({ locked: false })
    } finally {
      await db.destroy()
    }
  })

  for (const env of ['prod', 'staging'] as DbEnvironment[]) {
    it(`značka ${env}: přestavba ${env === 'prod' ? 'nad daty skončí chybou a nic nezmění' : 'nad daty proběhne'}, nad prázdnou tabulkou projde`, async () => {
      const url = await fresh()
      await migrate(url, before(), env)
      await withClient(url, (c) => insertLegacy(c, '2025-03-15T10:00:00Z', 'm-1'))
      if (env === 'prod') {
        await expect(migrate(url, all(), env)).rejects.toThrow(/Produkční databáze má aktivity.*ADR-140/)
        await withClient(url, async (c) => {
          expect((await c.query(`SELECT relkind FROM pg_class WHERE oid = 'activities.activities'::regclass`)).rows[0].relkind).toBe('r')
          expect((await c.query('SELECT count(*)::int AS n FROM activities.activities')).rows[0].n).toBe(1)
          expect((await c.query(`SELECT count(*)::int AS n FROM platform.schema_migrations WHERE module = 'activities' AND name = $1`, [PARTITION.name])).rows[0].n).toBe(0)
          // Po vyprázdnění tabulky přestavba projde.
          await c.query('DELETE FROM activities.activities')
        })
      }
      await migrate(url, all(), env)
      await withClient(url, async (c) => {
        expect((await c.query(`SELECT relkind FROM pg_class WHERE oid = 'activities.activities'::regclass`)).rows[0].relkind).toBe('p')
      })
    })
  }

  it('chybějící partition okna hlásí stav a úloha ji doplní', async () => {
    const url = await fresh()
    await migrate(url, all(), 'test')
    await withClient(url, async (c) => {
      await c.query(`ALTER TABLE activities.activities DETACH PARTITION activities.${monthName(0)}`)
      await c.query(`ALTER TABLE activities.activities DETACH PARTITION activities.${monthName(3)}`)
      await c.query(`ALTER TABLE activities.${monthName(0)} RENAME TO odpojena_0`)
      await c.query(`ALTER TABLE activities.${monthName(3)} RENAME TO odpojena_3`)
      expect((await c.query('SELECT * FROM activities.partition_status()')).rows[0]).toEqual({ missing: 2, default_rows: 0 })
    })
    const { db } = createDb(url)
    try {
      const run = () => db.transaction().execute((tx) => partitionsJob.run({ tx } as unknown as JobContext))
      expect(await run()).toBe(2)
      expect(await run()).toBe(0)
    } finally {
      await db.destroy()
    }
    await withClient(url, async (c) => {
      expect((await c.query('SELECT * FROM activities.partition_status()')).rows[0]).toEqual({ missing: 0, default_rows: 0 })
    })
  })

  it('změněný obsah přestavby se zastaví jako destruktivní, jiný destruktivní soubor také', async () => {
    const url = await fresh()
    const files = all()
    const changed = files.map((f) => (isPartition(f) ? { ...f, sql: `${f.sql}\n-- změna`, checksum: 'jiný' } : f))
    await expect(migrate(url, changed, 'test')).rejects.toThrow(`Migrace activities/${PARTITION.name} obsahuje destruktivní příkaz`)
    const other = [...before(), { module: 'activities', name: '0003_drop.sql', sql: 'DROP TABLE activities.activities', checksum: PARTITION.checksum }]
    await expect(migrate(url, other, 'test')).rejects.toThrow('Migrace activities/0003_drop.sql obsahuje destruktivní příkaz')
  })

  it('role API nezaloží partition přímo, funkci zavolat smí a obrácený rozsah funkce odmítne', async () => {
    const url = await fresh()
    await migrate(url, all(), 'test')
    const role = `crm_part_${randomUUID().replaceAll('-', '').slice(0, 10)}`
    const other = `${role}_x`
    try {
      await withClient(url, async (c) => {
        await c.query(`CREATE ROLE ${role} LOGIN PASSWORD 'heslo'`)
        await c.query(`CREATE ROLE ${other} LOGIN PASSWORD 'heslo'`)
      })
      await grantRuntime(url, role)
      const as = (name: string) => {
        const u = new URL(url)
        u.username = name
        u.password = 'heslo'
        return u.toString()
      }
      await withClient(as(role), async (c) => {
        await expect(c.query(`CREATE TABLE activities.activities_2000_01 PARTITION OF activities.activities FOR VALUES FROM ('2000-01-01Z') TO ('2000-02-01Z')`)).rejects.toMatchObject({ code: '42501' })
        await expect(c.query(`CREATE TABLE activities.x (id int)`)).rejects.toMatchObject({ code: '42501' })
        expect((await c.query(`SELECT activities.ensure_partitions('2000-01-01', '2000-02-01') AS n`)).rows[0].n).toBe(2)
        expect((await c.query(`SELECT activities.ensure_partitions('2000-01-01', '2000-02-01') AS n`)).rows[0].n).toBe(0)
        await expect(c.query(`SELECT activities.ensure_partitions('2000-03-01', '2000-02-01')`)).rejects.toMatchObject({ code: '22023' })
        await expect(c.query(`SELECT activities.ensure_partitions('2000-01-01', '2020-01-01')`)).rejects.toMatchObject({ code: '22023' })
        expect((await c.query('SELECT * FROM activities.partition_status()')).rows[0]).toEqual({ missing: 0, default_rows: 0 })
      })
      // Jiná role bez práv API funkci nespustí, EXECUTE pro PUBLIC je odebrané.
      await withClient(as(other), async (c) => {
        await expect(c.query(`SELECT activities.ensure_partitions('2001-01-01', '2001-01-01')`)).rejects.toMatchObject({ code: '42501' })
      })
    } finally {
      await database?.dispose()
      database = null
      await withClient(DATABASE_URL!, async (c) => {
        await c.query(`DROP ROLE IF EXISTS ${role}`)
        await c.query(`DROP ROLE IF EXISTS ${other}`)
      })
    }
  })
})
