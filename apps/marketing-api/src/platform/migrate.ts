import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import pg from 'pg'
import { ENVIRONMENTS, type Environment } from './config.js'

// Migrace Marketingu v čistém SQL po modulech, s kontrolním součtem a advisory zámkem, jen aditivní (ADR-103, ADR-240).
// Spouští je vlastník schémat jako hook PreSync, aplikace běží pod rolí bez práv ke schématu (ADR-131).

export type MigrationFile = { module: string; name: string; sql: string; checksum: string }

const LOCK_KEY = 815_300_001
// Platforma (fronty, funkce RLS) jde první, moduly v pořadí registru.
export const PLATFORM_MIGRATIONS = 'platform'

export function readMigrations(dir: string, modules: string[]): MigrationFile[] {
  const files: MigrationFile[] = []
  for (const module of [PLATFORM_MIGRATIONS, ...modules]) {
    const moduleDir = join(dir, module)
    if (!existsSync(moduleDir)) continue
    for (const name of readdirSync(moduleDir).filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort()) {
      const sql = readFileSync(join(moduleDir, name), 'utf8')
      files.push({ module, name, sql, checksum: createHash('sha256').update(sql).digest('hex') })
    }
  }
  return files
}

// Destruktivní příkazy jsou zakázané, migrace musí být aditivní a online. Výjimky Marketing nemá.
const FORBIDDEN = [
  /\bdrop\s+(table|column|schema|index|type|view|constraint|policy|function)\b/i,
  /\balter\s+column\s+\S+\s+(type|set\s+not\s+null)\b/i,
  /\brename\s+(to|column)\b/i,
  /\btruncate\b/i,
  /\bconcurrently\b/i,
  // Vypnutí izolace tenantů je změna bezpečnosti, ne migrace dat (ADR-229).
  /\bno\s+force\s+row\s+level\s+security\b/i,
  /\bdisable\s+row\s+level\s+security\b/i,
  /\bbypassrls\b/i,
]

export function findDestructive(sql: string): string[] {
  const code = sql.replace(/--.*$/gm, '')
  return FORBIDDEN.filter((re) => re.test(code)).map((re) => re.source)
}

// Schémata dat Marketingu, kde každá tabulka nese tenant_id s vynucenou RLS.
export const DATA_SCHEMAS = ['platform', 'settings', 'audit', 'audience', 'consent', 'forms', 'delivery', 'templates', 'privacy', 'crm_connector', 'segments', 'campaigns', 'tracking', 'sequences', 'scoring']
// Registr tenantů má RLS zapnutou bez FORCE, aby ho funkce vlastníka našly před nastavením tenanta (migrace tenants 0001).
export const REGISTRY_TABLES = ['tenants.tenants', 'tenants.identities']
// Tabulka historie migrací tenanta nemá.
const SYSTEM_TABLES = ['platform.schema_migrations', 'platform.environment']

export type IsolationProblem = { table: string; problem: string }

// Ověří izolaci tenantů nad katalogem databáze: tenant_id NOT NULL, RLS zapnutá i vynucená a politika s tenantem (ADR-229 bod 1).
export async function checkTenantIsolation(client: pg.ClientBase): Promise<IsolationProblem[]> {
  const rows = (
    await client.query<{ table: string; rls: boolean; force: boolean; tenant_not_null: boolean | null; policies: number; policy_ok: boolean }>(
      `SELECT n.nspname || '.' || c.relname AS table, c.relrowsecurity AS rls, c.relforcerowsecurity AS force,
              (SELECT a.attnotnull FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped) AS tenant_not_null,
              (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies,
              coalesce((SELECT bool_and(pg_get_expr(p.polqual, p.polrelid) LIKE '%platform.current_tenant()%'
                          AND pg_get_expr(p.polwithcheck, p.polrelid) LIKE '%platform.current_tenant()%') FROM pg_policy p WHERE p.polrelid = c.oid), false) AS policy_ok
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r', 'p') AND n.nspname = ANY($1)
        ORDER BY 1`,
      [[...DATA_SCHEMAS, 'tenants']],
    )
  ).rows
  const out: IsolationProblem[] = []
  for (const r of rows) {
    if (SYSTEM_TABLES.includes(r.table)) continue
    if (REGISTRY_TABLES.includes(r.table)) {
      if (!r.rls) out.push({ table: r.table, problem: 'registr bez RLS' })
      if (r.policies !== 1 || !r.policy_ok) out.push({ table: r.table, problem: 'registr bez politiky tenanta' })
      continue
    }
    if (r.tenant_not_null !== true) out.push({ table: r.table, problem: 'chybí tenant_id NOT NULL' })
    if (!r.rls) out.push({ table: r.table, problem: 'RLS není zapnutá' })
    if (!r.force) out.push({ table: r.table, problem: 'RLS není vynucená pro vlastníka' })
    if (r.policies !== 1 || !r.policy_ok) out.push({ table: r.table, problem: 'chybí jediná politika podle tenanta' })
  }
  return out
}

// Tabulky jen pro přidávání. Aplikační role je smí číst a přidávat, nikdy měnit ani mazat (ADR-131, ADR-227 bod 2).
export const APPEND_ONLY = ['audit.log', 'consent.evidence', 'sequences.versions', 'sequences.run_steps', 'sequences.step_log']
// Neměnné řádky, které uchování po lhůtě maže. Aplikační role je smí číst, přidávat a mazat, nikdy měnit (ADR-261).
// Historii bodů maže uchování, odvolání souhlasu s měřením a výmaz (ADR-312).
export const IMMUTABLE_ROWS = ['templates.template_versions', 'scoring.history']

// Nastaví práva aplikační role. Role musí existovat, nesmí být superuživatel, mít BYPASSRLS ani vlastnit tabulky,
// jinak by RLS neplatila a migrace skončí chybou (ADR-131, ADR-229).
export async function grantRuntime(client: pg.ClientBase, role: string): Promise<void> {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(role)) throw new Error(`Neplatné jméno role ${role}`)
  const r = await client.query<{ rolsuper: boolean; rolbypassrls: boolean }>('SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = $1', [role])
  const info = r.rows[0]
  if (!info) throw new Error(`Aplikační role ${role} v databázi neexistuje`)
  if (info.rolsuper || info.rolbypassrls) throw new Error(`Aplikační role ${role} nesmí být superuživatel ani mít BYPASSRLS (ADR-229)`)
  const owned = await client.query(`SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE pg_get_userbyid(c.relowner) = $1 AND n.nspname = ANY($2) LIMIT 1`, [role, [...DATA_SCHEMAS, 'tenants']])
  if (owned.rowCount) throw new Error(`Aplikační role ${role} vlastní tabulky, RLS by pro ni neplatila`)
  for (const schema of [...DATA_SCHEMAS, 'tenants']) {
    await client.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`)
    await client.query(`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ${schema} TO ${role}`)
  }
  const tables = (
    await client.query<{ t: string }>(`SELECT n.nspname || '.' || c.relname AS t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r', 'p') AND n.nspname = ANY($1)`, [[...DATA_SCHEMAS, 'tenants']])
  ).rows.map((x) => x.t)
  for (const t of tables) {
    await client.query(`REVOKE ALL ON ${t} FROM ${role}`)
    if (SYSTEM_TABLES.includes(t) || REGISTRY_TABLES.includes(t)) await client.query(`GRANT SELECT ON ${t} TO ${role}`)
    else if (APPEND_ONLY.includes(t)) await client.query(`GRANT SELECT, INSERT ON ${t} TO ${role}`)
    else if (IMMUTABLE_ROWS.includes(t)) await client.query(`GRANT SELECT, INSERT, DELETE ON ${t} TO ${role}`)
    else await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${t} TO ${role}`)
  }
}

// Spustí neaplikované migrace pod advisory zámkem, každý soubor ve vlastní transakci. Změněný aplikovaný soubor zastaví běh.
// Po migracích ověří izolaci tenantů a nastaví práva aplikační role. Prostředí se porovná se značkou v databázi.
export async function migrate(connectionString: string, files: MigrationFile[], environment: Environment, appRole: string, log: (m: string) => void = () => {}) {
  if (!ENVIRONMENTS.includes(environment)) throw new Error(`Neznámé prostředí databáze ${String(environment)}`)
  for (const f of files) {
    const bad = findDestructive(f.sql)
    if (bad.length) throw new Error(`Migrace ${f.module}/${f.name} obsahuje zakázaný příkaz: ${bad.join(', ')}`)
  }
  const client = new pg.Client({ connectionString })
  await client.connect()
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY])
    await client.query('CREATE SCHEMA IF NOT EXISTS platform')
    await client.query(`CREATE TABLE IF NOT EXISTS platform.schema_migrations (
      module text NOT NULL, name text NOT NULL, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (module, name))`)
    await client.query(`CREATE TABLE IF NOT EXISTS platform.environment (id boolean PRIMARY KEY DEFAULT true CHECK (id), name text NOT NULL, marked_at timestamptz NOT NULL DEFAULT now())`)
    const marked = (await client.query<{ name: string }>('SELECT name FROM platform.environment')).rows[0]?.name
    if (marked && marked !== environment) throw new Error(`Databáze je označená jako ${marked}, migrace pro ${environment} se nespustí`)
    if (!marked) await client.query('INSERT INTO platform.environment (name) VALUES ($1)', [environment])
    const applied = new Map<string, string>()
    for (const row of (await client.query<{ module: string; name: string; checksum: string }>('SELECT module, name, checksum FROM platform.schema_migrations')).rows) applied.set(`${row.module}/${row.name}`, row.checksum)
    for (const f of files) {
      const prev = applied.get(`${f.module}/${f.name}`)
      if (prev) {
        if (prev !== f.checksum) throw new Error(`Aplikovaná migrace ${f.module}/${f.name} se změnila`)
        continue
      }
      await client.query('BEGIN')
      try {
        await client.query(f.sql)
        await client.query('INSERT INTO platform.schema_migrations (module, name, checksum) VALUES ($1, $2, $3)', [f.module, f.name, f.checksum])
        await client.query('COMMIT')
        log(`migrace ${f.module}/${f.name} aplikována`)
      } catch (e) {
        await client.query('ROLLBACK')
        throw e
      }
    }
    const problems = await checkTenantIsolation(client)
    if (problems.length) throw new Error(`Tabulky bez izolace tenantů (ADR-229):\n${problems.map((p) => `${p.table}: ${p.problem}`).join('\n')}`)
    await grantRuntime(client, appRole)
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => undefined)
    await client.end()
  }
}
