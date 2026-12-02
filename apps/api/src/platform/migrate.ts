import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import pg from 'pg'

export type MigrationFile = { module: string; name: string; sql: string; checksum: string }

const LOCK_KEY = 815_200_001

// Načte migrace modulů v pořadí registru. Soubor NNNN_nazev.sql, pořadí podle čísla.
export function readMigrations(dir: string, modules: string[]): MigrationFile[] {
  const files: MigrationFile[] = []
  for (const module of modules) {
    const moduleDir = join(dir, module)
    if (!existsSync(moduleDir)) continue
    for (const name of readdirSync(moduleDir).filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort()) {
      const sql = readFileSync(join(moduleDir, name), 'utf8')
      files.push({ module, name, sql, checksum: createHash('sha256').update(sql).digest('hex') })
    }
  }
  return files
}

// Destruktivní příkazy jsou zakázané, migrace musí být aditivní a online (ADR-34, ADR-103).
const FORBIDDEN = [
  /\bdrop\s+(table|column|schema|index|type|view|constraint)\b/i,
  /\balter\s+column\s+\S+\s+(type|set\s+not\s+null)\b/i,
  /\brename\s+(to|column)\b/i,
  /\btruncate\b/i,
]

export function findDestructive(sql: string): string[] {
  const code = sql.replace(/--.*$/gm, '')
  return FORBIDDEN.filter((re) => re.test(code)).map((re) => re.source)
}

// Spustí neaplikované migrace pod advisory zámkem. Každý soubor ve vlastní transakci.
// Změněný soubor už aplikované migrace zastaví běh, protože historie se nepřepisuje.
export async function migrate(connectionString: string, files: MigrationFile[], log: (m: string) => void = () => {}) {
  const client = new pg.Client({ connectionString })
  await client.connect()
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY])
    await client.query(`CREATE SCHEMA IF NOT EXISTS platform`)
    await client.query(`CREATE TABLE IF NOT EXISTS platform.schema_migrations (
      module text NOT NULL, name text NOT NULL, checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (module, name))`)
    const applied = new Map<string, string>()
    for (const row of (await client.query('SELECT module, name, checksum FROM platform.schema_migrations')).rows) {
      applied.set(`${row.module}/${row.name}`, row.checksum)
    }
    for (const f of files) {
      const key = `${f.module}/${f.name}`
      const known = applied.get(key)
      if (known) {
        if (known !== f.checksum) throw new Error(`Migrace ${key} se po aplikaci změnila`)
        continue
      }
      const bad = findDestructive(f.sql)
      if (bad.length) throw new Error(`Migrace ${key} obsahuje destruktivní příkaz: ${bad.join(', ')}`)
      await client.query('BEGIN')
      try {
        await client.query(f.sql)
        await client.query('INSERT INTO platform.schema_migrations (module, name, checksum) VALUES ($1, $2, $3)', [
          f.module,
          f.name,
          f.checksum,
        ])
        await client.query('COMMIT')
        log(`migrace ${key} aplikována`)
      } catch (e) {
        await client.query('ROLLBACK')
        throw e
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => {})
    await client.end()
  }
}
