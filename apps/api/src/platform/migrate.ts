import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import pg from 'pg'

export type MigrationFile = { module: string; name: string; sql: string; checksum: string }

const LOCK_KEY = 815_200_001

// Druh prostředí databáze. Značka se zapíše při prvním běhu migrací a pak se jen ověřuje (ADR-140).
export const DB_ENVIRONMENTS = ['dev', 'test', 'staging', 'prod'] as const
export type DbEnvironment = (typeof DB_ENVIRONMENTS)[number]

export function isDbEnvironment(value: unknown): value is DbEnvironment {
  return typeof value === 'string' && (DB_ENVIRONMENTS as readonly string[]).includes(value)
}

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
  // Index za provozu (CREATE INDEX CONCURRENTLY) v transakci neprojde. Smí jen v souboru se značkou crm:no-transaction,
  // který kontroluje noTransactionIndex (ADR-208, ADR-210).
  /\bconcurrently\b/i,
]

// Soubor mimo transakci (ADR-210): začíná značkou -- crm:no-transaction a obsahuje právě jeden příkaz
// CREATE INDEX CONCURRENTLY IF NOT EXISTS <název> ON <schéma>.<tabulka>. Jiný obsah je chyba stejně jako destruktivní příkaz.
const NO_TRANSACTION = /^\s*--\s*crm:no-transaction\b/
const CONCURRENT_INDEX = /^CREATE\s+INDEX\s+CONCURRENTLY\s+IF\s+NOT\s+EXISTS\s+([a-z_][a-z0-9_]*)\s+ON\s+([a-z_][a-z0-9_]*)\.([a-z_][a-z0-9_]*)\s*(?:USING\s+[a-z]+\s*)?\([^;]*\)(?:\s+WHERE\s+[^;]+)?$/i

export type ConcurrentIndex = { name: string; schema: string }

// Index souboru mimo transakci, nebo null, když soubor značku nemá. Značka s jiným obsahem vyhodí chybu.
export function noTransactionIndex(sql: string): ConcurrentIndex | null {
  if (!NO_TRANSACTION.test(sql)) return null
  const statements = sql.replace(/--.*$/gm, '').split(';').map((x) => x.trim().replace(/\s+/g, ' ')).filter(Boolean)
  const m = statements.length === 1 ? CONCURRENT_INDEX.exec(statements[0]!) : null
  if (!m) throw new Error('Migrace se značkou crm:no-transaction smí obsahovat jen jeden příkaz CREATE INDEX CONCURRENTLY IF NOT EXISTS schéma.tabulka')
  return { name: m[1]!.toLowerCase(), schema: m[2]!.toLowerCase() }
}

// Jednorázové výjimky z pravidla aditivních migrací. Platí jen pro uvedený soubor s přesně tímto kontrolním součtem,
// změněný obsah projde běžnou kontrolou a zastaví se. Povolené výjimky jsou přestavba aktivit na partition podle ADR-140
// a uvolnění kontrol měny obchodu podle ADR-182 a zdroje leadu podle ADR-317. Podmínka výjimky ADR-140 (značka prostředí,
// v produkci prázdná tabulka) je v souboru samém, takže ji kontrolní součet chrání spolu s přestavbou. Uvolnění kontroly
// neztrácí data a staré pody zapisují jen hodnoty, které nová kontrola přijme. Architektonický test hlídá, že seznam má
// právě tyto tři položky.
export type DestructiveException = { module: string; name: string; checksum: string; adr: string }
export const DESTRUCTIVE_EXCEPTIONS: readonly DestructiveException[] = [
  { module: 'activities', name: '0002_partition_activities.sql', checksum: 'fca788de894239133b476d93be297be0a34b4764d33d5045c6422d38c889e201', adr: 'ADR-140' },
  { module: 'deals', name: '0007_currency_format.sql', checksum: 'f65a73cf44a4ae9093c1bb2eeaa5104d82a36a3faf7866e0ed594b58297e16fc', adr: 'ADR-182' },
  { module: 'leads', name: '0009_source_marketing.sql', checksum: 'f95ade6f71c23cbc74892daecb5b501453d6fe557ae1118209fd7be992b27fd6', adr: 'ADR-317' },
]

export function destructiveException(f: MigrationFile): DestructiveException | null {
  return DESTRUCTIVE_EXCEPTIONS.find((e) => e.module === f.module && e.name === f.name && e.checksum === f.checksum) ?? null
}

export function findDestructive(sql: string): string[] {
  // Značka mimo transakci je komentář, proto se hledá před odstraněním komentářů. Platí jen na začátku souboru
  // a s jediným příkazem indexu za provozu (ADR-210).
  if (NO_TRANSACTION.test(sql)) {
    try {
      noTransactionIndex(sql)
      return []
    } catch {
      return ['crm:no-transaction']
    }
  }
  if (/^\s*--\s*crm:no-transaction\b/im.test(sql)) return ['crm:no-transaction']
  const code = sql.replace(/--.*$/gm, '')
  return FORBIDDEN.filter((re) => re.test(code)).map((re) => re.source)
}

// Spustí neaplikované migrace pod advisory zámkem. Každý soubor ve vlastní transakci, soubor se značkou crm:no-transaction
// s indexem za provozu mimo transakci (ADR-210).
// Změněný soubor už aplikované migrace zastaví běh, protože historie se nepřepisuje.
// Prostředí se porovná se značkou v databázi dřív, než se spustí jakákoli migrace (ADR-140).
export async function migrate(connectionString: string, files: MigrationFile[], environment: DbEnvironment, log: (m: string) => void = () => {}) {
  if (!isDbEnvironment(environment)) throw new Error(`Neznámé prostředí databáze ${String(environment)}, povolené jsou ${DB_ENVIRONMENTS.join(', ')}`)
  const client = new pg.Client({ connectionString })
  await client.connect()
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY])
    await client.query(`CREATE SCHEMA IF NOT EXISTS platform`)
    await client.query(`CREATE TABLE IF NOT EXISTS platform.schema_migrations (
      module text NOT NULL, name text NOT NULL, checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (module, name))`)
    await checkEnvironment(client, environment, log)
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
      const exception = bad.length ? destructiveException(f) : null
      if (bad.length && !exception) throw new Error(`Migrace ${key} obsahuje destruktivní příkaz: ${bad.join(', ')}`)
      if (exception) log(`migrace ${key} běží jako výjimka podle ${exception.adr} v prostředí ${environment}`)
      const index = noTransactionIndex(f.sql)
      if (index) {
        await migrateIndex(client, f, index)
        log(`migrace ${key} aplikována mimo transakci`)
        continue
      }
      // Hlášení výjimky (počty převedených řádků) jdou do logu jobu migrací.
      const notice = (n: { message?: string }) => log(`migrace ${key}: ${n.message ?? ''}`)
      if (exception) client.on('notice', notice)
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
      } finally {
        client.off('notice', notice)
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => {})
    await client.end()
  }
}

// Index za provozu mimo transakci pod advisory zámkem migrací (ADR-210). Neplatný index po přerušeném běhu nahradí
// REINDEX INDEX CONCURRENTLY, protože IF NOT EXISTS by ho přeskočil. Soubor se zapíše jen s platným indexem.
async function migrateIndex(client: pg.Client, f: MigrationFile, index: ConcurrentIndex) {
  const state = async () =>
    (
      await client.query<{ valid: boolean }>(
        `SELECT i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relname = $1 AND n.nspname = $2`,
        [index.name, index.schema],
      )
    ).rows[0]
  const before = await state()
  if (before && !before.valid) await client.query(`REINDEX INDEX CONCURRENTLY ${client.escapeIdentifier(index.schema)}.${client.escapeIdentifier(index.name)}`)
  else await client.query(f.sql)
  const after = await state()
  if (!after?.valid) throw new Error(`Index ${index.schema}.${index.name} z migrace ${f.module}/${f.name} není platný`)
  await client.query('INSERT INTO platform.schema_migrations (module, name, checksum) VALUES ($1, $2, $3)', [f.module, f.name, f.checksum])
}

// Značka prostředí má jediný řádek. Chybějící se zapíše z parametru, existující se nikdy nepřepisuje.
// Neshoda zastaví běh, takže job jednoho prostředí namířený na databázi jiného nic nezmění (ADR-140).
async function checkEnvironment(client: pg.Client, environment: DbEnvironment, log: (m: string) => void) {
  await client.query(`CREATE TABLE IF NOT EXISTS platform.database_environment (
      id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
      kind text NOT NULL CHECK (kind IN (${DB_ENVIRONMENTS.map((e) => `'${e}'`).join(', ')})),
      recorded_at timestamptz NOT NULL DEFAULT now())`)
  const inserted = await client.query('INSERT INTO platform.database_environment (id, kind) VALUES (1, $1) ON CONFLICT (id) DO NOTHING', [environment])
  if (inserted.rowCount) log(`značka prostředí databáze zapsána: ${environment}`)
  const stored = (await client.query('SELECT kind FROM platform.database_environment WHERE id = 1')).rows[0]?.kind as string | undefined
  if (stored !== environment) throw new Error(`Databáze má značku prostředí ${stored}, migrace běží pro ${environment}. Migrace se nespustí (ADR-140)`)
}

// Práva role, pod kterou běží API (ADR-131). Migrace běží pod vlastníkem schémat, API jen čte a zapisuje data.
// Nastaví se po každém běhu migrací. Výchozí práva vlastníka dají tabulce vzniklé příští migrací práva hned při založení,
// takže ji běžící pody staré verze při rolling deploy vidí ještě před doběhnutím grantRuntime (ADR-140).
// Funkce schémat smí API spouštět. Funkce s odebraným EXECUTE pro PUBLIC tak spustí jen vlastník a API.
// Audit je jen pro přidávání, změnit jde jen důvod, který výmaz osobních údajů maže (ADR-59).
// Tabulka migrací a značka prostředí jsou pro API jen ke čtení.
export async function grantRuntime(connectionString: string, role: string, log: (m: string) => void = () => {}) {
  const client = new pg.Client({ connectionString })
  await client.connect()
  try {
    const r = client.escapeIdentifier(role)
    const exists = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role])
    if (!exists.rowCount) throw new Error(`Role ${role} pro API neexistuje`)
    const schemas = (
      await client.query(`SELECT nspname FROM pg_namespace WHERE nspowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
        AND nspname NOT LIKE 'pg\\_%' AND nspname NOT IN ('information_schema', 'public')`)
    ).rows.map((row) => row.nspname as string)
    await client.query('BEGIN')
    for (const name of schemas) {
      const s = client.escapeIdentifier(name)
      await client.query(`GRANT USAGE ON SCHEMA ${s} TO ${r}`)
      await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${s} TO ${r}`)
      await client.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${s} TO ${r}`)
      await client.query(`REVOKE TRUNCATE, REFERENCES, TRIGGER ON ALL TABLES IN SCHEMA ${s} FROM ${r}`)
      await client.query(`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ${s} TO ${r}`)
      await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${s} GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${r}`)
      await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${s} GRANT USAGE, SELECT ON SEQUENCES TO ${r}`)
    }
    await client.query(`REVOKE INSERT, UPDATE, DELETE ON platform.schema_migrations FROM ${r}`)
    await client.query(`REVOKE INSERT, UPDATE, DELETE ON platform.database_environment FROM ${r}`)
    await client.query(`REVOKE UPDATE, DELETE ON platform.audit_events FROM ${r}`)
    await client.query(`GRANT UPDATE (reason) ON platform.audit_events TO ${r}`)
    await client.query('COMMIT')
    log(`práva role ${role} nastavena ve schématech ${schemas.join(', ')}`)
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {})
    throw e
  } finally {
    await client.end()
  }
}
