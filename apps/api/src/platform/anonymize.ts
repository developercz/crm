import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import type { Db, Tx } from './db.js'
import { loadCustomFields, type CustomEntity, type CustomFieldDef } from './custom-fields.js'

// Anonymizace kopie databáze pro sandbox (ADR-213). Přepíše osobní údaje podle registru modulů (každý modul klasifikuje
// sloupce svého schématu) a metadat vlastních polí. Náhrada je deterministická v rámci běhu (stejná hodnota dá stejnou
// náhradu, takže e-mail kontaktu a leadu zůstane shodný a jedinečné indexy platí) a nevratná, protože klíč HMAC vzniká
// náhodně pro jeden běh a nikam se neukládá. Id a cizí klíče se nemění, takže referenční integrita zůstává. Na konci
// běh ověří, že v žádném osobním sloupci nezůstala původní hodnota.

export type AnonStrategy =
  | 'first_name'
  | 'last_name'
  | 'full_name'
  | 'company'
  | 'email'
  | 'phone'
  | 'tax_id'
  | 'text'
  | 'opaque'
  | 'filename'
  | 'json_strings'
  | 'reset_object'
  | 'custom_history'
  | { custom: CustomEntity }

// Klasifikace sloupců textu a JSON schématu modulu. Klíče jsou schéma.tabulka.sloupec. Každý textový a JSON sloupec
// schématu modulu musí být osobní se strategií, nebo bezpečný (kódy, id, konfigurace), jinak architektonický test selže.
export type AnonymizationSpec = {
  personal: Record<string, AnonStrategy>
  safe: string[]
  // Technické tabulky (fronty, klíče idempotence), které se v kopii vyprázdní celé.
  truncate?: string[]
}

// Klasifikace schématu platform. Platforma vlastní uživatele, audit, historii vlastních polí a technická úložiště.
export const PLATFORM_ANONYMIZATION: AnonymizationSpec = {
  personal: {
    'platform.users.display_name': 'full_name',
    'platform.users.email': 'email',
    'platform.audit_events.reason': 'text',
    'platform.custom_value_history.old_value': 'custom_history',
    'platform.custom_value_history.new_value': 'custom_history',
  },
  safe: [
    'platform.audit_events.action',
    'platform.audit_events.actor_type',
    'platform.audit_events.changed_fields',
    'platform.audit_events.correlation_id',
    'platform.audit_events.entity_id',
    'platform.audit_events.entity_type',
    'platform.audit_events.outcome',
    'platform.custom_fields.default_value',
    'platform.custom_fields.entity',
    'platform.custom_fields.help_text',
    'platform.custom_fields.help_text_translations',
    'platform.custom_fields.key',
    'platform.custom_fields.label',
    'platform.custom_fields.label_translations',
    'platform.custom_fields.options',
    'platform.custom_fields.ref_entity',
    'platform.custom_fields.status',
    'platform.custom_fields.type',
    'platform.custom_value_history.actor_type',
    'platform.custom_value_history.entity',
    'platform.custom_value_history.field_key',
    'platform.custom_value_history.source',
    'platform.database_environment.kind',
    'platform.feature_flags.key',
    'platform.job_leases.name',
    'platform.lead_conversion_mapping.items',
    'platform.quota_daily_usage.quota_key',
    'platform.quota_daily_usage.subject',
    'platform.role_permissions.permissions',
    'platform.role_permissions.role',
    'platform.schema_migrations.checksum',
    'platform.schema_migrations.module',
    'platform.schema_migrations.name',
    'platform.user_preferences.locale',
    'platform.user_preferences.time_zone',
    'platform.users.deactivation_cause',
    'platform.users.roles',
    'platform.users.sensitive_permissions',
    'platform.validation_rules.condition',
    'platform.validation_rules.config_key',
    'platform.validation_rules.description',
    'platform.validation_rules.entity',
    'platform.validation_rules.error_field',
    'platform.validation_rules.message',
    'platform.validation_rules.message_translations',
    'platform.validation_rules.name',
    'platform.validation_rules.operations',
    'platform.anonymization_runs.status',
    'platform.anonymization_runs.violations',
  ],
  truncate: ['platform.idempotency_keys', 'platform.inbox', 'platform.outbox'],
}

const SYLLABLES = ['ba', 'be', 'bo', 'da', 'de', 'do', 'ka', 'ke', 'ko', 'la', 'le', 'lo', 'ma', 'me', 'mo', 'na', 'ne', 'no', 'ra', 're', 'ro', 'sa', 'se', 'so', 'ta', 'te', 'to', 'va', 've', 'vo', 'za', 'ze']
const COMPANY_SUFFIX = /\s+(s\.\s?r\.\s?o\.|a\.\s?s\.|v\.\s?o\.\s?s\.|k\.\s?s\.|spol\.|GmbH|Ltd\.?|Inc\.?|SE)$/i

type Pseudo = { key: Buffer }

function digest(p: Pseudo, kind: string, value: string): Buffer {
  return createHmac('sha256', p.key).update(kind).update('\0').update(value).digest()
}

// Slovo ze slabik podle bajtů otisku, počet slabik podle délky původní hodnoty, aby zůstal tvar dat.
function word(bytes: Buffer, offset: number, syllables: number): string {
  let w = ''
  for (let i = 0; i < syllables; i++) w += SYLLABLES[bytes[(offset + i) % bytes.length]! % SYLLABLES.length]
  return w
}
const cap = (w: string) => w.charAt(0).toUpperCase() + w.slice(1)
const syllablesFor = (len: number) => Math.max(2, Math.min(5, Math.round(len / 2)))

function digits(bytes: Buffer, count: number): string {
  let out = ''
  for (let i = 0; i < count; i++) out += String(bytes[i % bytes.length]! % 10)
  return out
}

// Text stejné délky ze slov, nejvýš délka originálu, nejméně jedno slovo, aby prošla kontrola délky ve schématu.
function pseudoText(p: Pseudo, kind: string, value: string): string {
  const bytes = digest(p, kind, value)
  const target = Math.max(1, value.length)
  const words: string[] = []
  let i = 0
  while (words.join(' ').length < target) {
    words.push(word(bytes, i * 3, 2 + (bytes[i % bytes.length]! % 3)))
    i++
  }
  const text = words.join(' ').slice(0, target).trimEnd()
  return text.length ? text : 'x'
}

export function pseudonym(p: Pseudo, strategy: Exclude<AnonStrategy, { custom: CustomEntity } | 'json_strings' | 'reset_object' | 'custom_history'>, value: string): string {
  switch (strategy) {
    case 'first_name':
    case 'last_name': {
      const b = digest(p, strategy, value)
      return cap(word(b, 0, syllablesFor(value.length)))
    }
    case 'full_name': {
      const b = digest(p, strategy, value)
      return `${cap(word(b, 0, 2))} ${cap(word(b, 8, 3))}`
    }
    case 'company': {
      const suffix = value.match(COMPANY_SUFFIX)?.[1]
      const b = digest(p, strategy, value)
      return `${cap(word(b, 0, 3))} ${cap(word(b, 6, 2))}${suffix ? ` ${suffix}` : ''}`
    }
    case 'email': {
      const v = value.trim().toLowerCase()
      const at = v.lastIndexOf('@')
      const domain = at >= 0 ? v.slice(at + 1) : ''
      const local = digest(p, 'email', v)
      const dom = digest(p, 'email_domain', domain)
      return `${word(local, 0, 2)}.${word(local, 4, 3)}${digits(local.subarray(12), 3)}@${word(dom, 0, 3)}.example`
    }
    case 'phone': {
      const prefix = value.trim().match(/^\+\d{1,3}/)?.[0] ?? ''
      const count = Math.max(6, value.replace(/\D/g, '').length - prefix.replace(/\D/g, '').length)
      return `${prefix}${digits(digest(p, 'phone', value), count)}`
    }
    case 'tax_id': {
      const prefix = value.match(/^[A-Z]{2}/)?.[0] ?? ''
      return `${prefix}${digits(digest(p, 'tax_id', value), Math.max(8, value.length - prefix.length))}`
    }
    case 'opaque':
      return `anon-${digest(p, 'opaque', value).toString('hex').slice(0, 24)}`
    case 'filename': {
      const ext = value.match(/\.[A-Za-z0-9]{1,8}$/)?.[0] ?? ''
      return `${word(digest(p, 'filename', value), 0, 4)}${ext}`
    }
    case 'text':
      return pseudoText(p, 'text', value)
  }
}

// Výsledek náhrady jedné hodnoty: nová hodnota, původní řetězce, které zmizely, a nové řetězce pro ověření.
type Replaced = { value: unknown; removed: string[]; produced: string[] }

function stringsOf(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v)
  else if (Array.isArray(v)) v.forEach((x) => stringsOf(x, out))
  else if (v !== null && typeof v === 'object') Object.values(v).forEach((x) => stringsOf(x, out))
  return out
}

function replaceStrings(p: Pseudo, v: unknown, kind: string): unknown {
  if (typeof v === 'string') return pseudoText(p, kind, v)
  if (Array.isArray(v)) return v.map((x) => replaceStrings(p, x, kind))
  if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, replaceStrings(p, x, kind)]))
  return v
}

const TEXT_TYPES = new Set(['text', 'long_text'])

// Vlastní pole podle metadat (ADR-198): u osoby (kontakt, lead) se nahradí každé textové pole, protože i pole bez příznaku
// může nést osobní údaj, a odebere pole s příznakem, které není text. U firmy a obchodu jen pole s příznakem osobního údaje.
function customValue(p: Pseudo, entity: CustomEntity, fields: Map<string, CustomFieldDef>, key: string, v: unknown): { keep: boolean; value: unknown } {
  const d = fields.get(key)
  const person = entity === 'contact' || entity === 'lead'
  const personal = d?.personal ?? person
  const text = d ? TEXT_TYPES.has(d.type) : typeof v === 'string'
  if (text && typeof v === 'string' && (personal || person)) return { keep: true, value: pseudoText(p, `custom:${key}`, v) }
  if (personal) return { keep: false, value: null }
  return { keep: true, value: v }
}

function anonymizeValue(p: Pseudo, strategy: AnonStrategy, value: unknown, row: Record<string, unknown>, custom: Map<CustomEntity, Map<string, CustomFieldDef>>): Replaced {
  if (value === null || value === undefined) return { value, removed: [], produced: [] }
  if (typeof strategy === 'object' || strategy === 'custom_history') {
    const entity = (typeof strategy === 'object' ? strategy.custom : row.entity) as CustomEntity
    const fields = custom.get(entity) ?? new Map()
    if (typeof strategy === 'object') {
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        const r = customValue(p, entity, fields, k, v)
        if (r.keep) out[k] = r.value
      }
      return diffStrings(value, out)
    }
    const r = customValue(p, entity, fields, String(row.field_key), value)
    return diffStrings(value, r.keep ? r.value : null)
  }
  if (strategy === 'json_strings') return diffStrings(value, replaceStrings(p, value, 'json'))
  if (strategy === 'reset_object') return diffStrings(value, {})
  if (typeof value !== 'string') return { value, removed: [], produced: [] }
  const next = pseudonym(p, strategy, value)
  return { value: next, removed: [value], produced: [next] }
}

// Odebrané jsou řetězce originálu, které v nové hodnotě nejsou, a vzniklé řetězce nové hodnoty.
function diffStrings(before: unknown, after: unknown): Replaced {
  const kept = new Set(stringsOf(after))
  const old = new Set(stringsOf(before))
  return { value: after, removed: [...old].filter((s) => !kept.has(s)), produced: [...kept].filter((s) => !old.has(s)) }
}

export type AnonymizationResult = {
  tables: number
  columns: number
  rows: number
  truncated: string[]
  // Sloupce, ve kterých po běhu zůstala původní hodnota, s počtem výskytů. Hodnoty se nevypisují.
  violations: { column: string; count: number }[]
}

type ColumnInfo = { schema: string; table: string; column: string; jsonb: boolean }

async function columnTypes(db: Db | Tx): Promise<Map<string, ColumnInfo>> {
  const r = await sql<{ table_schema: string; table_name: string; column_name: string; data_type: string }>`
    SELECT table_schema, table_name, column_name, data_type FROM information_schema.columns
    WHERE table_schema NOT IN ('pg_catalog', 'information_schema')`.execute(db)
  return new Map(r.rows.map((c) => [`${c.table_schema}.${c.table_name}.${c.column_name}`, { schema: c.table_schema, table: c.table_name, column: c.column_name, jsonb: c.data_type === 'jsonb' || c.data_type === 'json' }]))
}

// Textové a JSON sloupce tabulek schémat, která moduly vlastní, bez partition aktivit (klasifikuje je rodičovská tabulka).
export async function textColumns(db: Db | Tx, schemas: string[]): Promise<string[]> {
  const r = await sql<{ c: string }>`
    SELECT c.table_schema || '.' || c.table_name || '.' || c.column_name AS c
    FROM information_schema.columns c
    JOIN pg_catalog.pg_class t ON t.relname = c.table_name
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace AND n.nspname = c.table_schema
    WHERE c.table_schema = ANY(${schemas}) AND NOT t.relispartition
      AND t.relkind IN ('r', 'p')
      AND c.data_type IN ('text', 'character varying', 'character', 'jsonb', 'json', 'ARRAY', 'USER-DEFINED')
    ORDER BY 1`.execute(db)
  return r.rows.map((x) => x.c)
}

// Klasifikace, která chybí nebo míří na neexistující sloupec. Prázdný seznam znamená úplnou klasifikaci. Sloupce tabulky,
// která se celá vyprázdní, klasifikaci nepotřebují.
export function classificationErrors(specs: AnonymizationSpec[], columns: string[]): string[] {
  const known = new Set<string>()
  const errors: string[] = []
  for (const s of specs) for (const c of [...Object.keys(s.personal), ...s.safe]) {
    if (known.has(c)) errors.push(`${c}: klasifikován dvakrát`)
    known.add(c)
  }
  const truncated = new Set(specs.flatMap((s) => s.truncate ?? []))
  const existing = new Set(columns)
  for (const c of columns) if (!known.has(c) && !truncated.has(c.split('.').slice(0, 2).join('.'))) errors.push(`${c}: chybí klasifikace osobní nebo bezpečný`)
  for (const c of known) if (!existing.has(c)) errors.push(`${c}: sloupec neexistuje`)
  return errors
}

export type AnonymizeOptions = { key?: Buffer; batchSize?: number; log?: (m: string) => void }

// Anonymizace v jedné transakci: selhání nic nezmění. Nejdřív se vyprázdní technické tabulky, pak se přepíšou osobní
// sloupce po dávkách podle (tableoid, ctid), což funguje i u partition aktivit, a nakonec se ověří výsledek.
export async function anonymizeDatabase(db: Db, specs: AnonymizationSpec[], opts: AnonymizeOptions = {}): Promise<AnonymizationResult> {
  const p: Pseudo = { key: opts.key ?? randomBytes(32) }
  const batchSize = opts.batchSize ?? 500
  const log = opts.log ?? (() => {})
  // Otisky pro ověření mají vlastní náhodný klíč, aby se z nich nedala odvodit náhrada.
  const verifyKey = randomBytes(32)
  const fp = (s: string) => createHmac('sha256', verifyKey).update(s).digest('base64')
  return db.transaction().execute(async (tx) => {
    const types = await columnTypes(tx)
    const custom = new Map<CustomEntity, Map<string, CustomFieldDef>>()
    for (const d of await loadCustomFields(tx)) {
      if (!custom.has(d.entity)) custom.set(d.entity, new Map())
      custom.get(d.entity)!.set(d.key, d)
    }
    const truncated: string[] = []
    // Technické tabulky modulu jedním příkazem, aby šly vyprázdnit i tabulky provázané cizím klíčem uvnitř modulu
    // (například pokusy doručení webhooků), bez CASCADE, který by vyprázdnil i nevyjmenovanou tabulku.
    for (const s of specs) {
      const tables = s.truncate ?? []
      if (!tables.length) continue
      await sql`TRUNCATE ${sql.join(tables.map((t) => sql.id(...(t.split('.') as [string, string]))))}`.execute(tx)
      truncated.push(...tables)
    }
    const byTable = new Map<string, { column: string; strategy: AnonStrategy; jsonb: boolean }[]>()
    for (const s of specs) for (const [c, strategy] of Object.entries(s.personal)) {
      const info = types.get(c)
      if (!info) throw new Error(`Osobní sloupec ${c} v databázi není`)
      const t = `${info.schema}.${info.table}`
      byTable.set(t, [...(byTable.get(t) ?? []), { column: info.column, strategy, jsonb: info.jsonb }])
    }
    // Otisky odebraných a vzniklých řetězců po sloupcích, u historie vlastních polí i po entitě, protože stejný text může
    // zůstat legitimně v poli firmy bez příznaku a zmizet z pole kontaktu.
    const seen = new Map<string, { removed: Set<string>; produced: Set<string> }>()
    const bucket = (k: string) => {
      if (!seen.has(k)) seen.set(k, { removed: new Set(), produced: new Set() })
      return seen.get(k)!
    }
    const bucketKey = (t: string, c: { column: string; strategy: AnonStrategy }, row: Record<string, unknown>) => `${t}.${c.column}${c.strategy === 'custom_history' ? `:${String(row.entity)}` : ''}`
    let rows = 0
    let columns = 0
    for (const [t, cols] of byTable) {
      const [schema, table] = t.split('.') as [string, string]
      columns += cols.length
      const extra = cols.some((c) => c.strategy === 'custom_history') ? [sql.ref('entity'), sql.ref('field_key')] : []
      const selected = await sql<Record<string, unknown>>`
        SELECT tableoid::oid::text AS __o, ctid::text AS __c, ${sql.join([...cols.map((c) => sql.ref(c.column)), ...extra])}
        FROM ${sql.id(schema, table)}`.execute(tx)
      const updates: Record<string, unknown>[] = []
      for (const row of selected.rows) {
        const next: Record<string, unknown> = { o: row.__o, c: row.__c }
        let changed = false
        for (const c of cols) {
          const r = anonymizeValue(p, c.strategy, row[c.column], row, custom)
          const b = bucket(bucketKey(t, c, row))
          r.removed.forEach((x) => b.removed.add(fp(x)))
          r.produced.forEach((x) => b.produced.add(fp(x)))
          next[c.column] = r.value
          if (JSON.stringify(r.value) !== JSON.stringify(row[c.column])) changed = true
        }
        if (changed) updates.push(next)
      }
      for (let i = 0; i < updates.length; i += batchSize) {
        const chunk = updates.slice(i, i + batchSize)
        const sets = cols.map((c) => (c.jsonb ? sql`${sql.ref(c.column)} = x.v -> ${c.column}` : sql`${sql.ref(c.column)} = x.v ->> ${c.column}`))
        await sql`UPDATE ${sql.id(schema, table)} AS t SET ${sql.join(sets)}
          FROM (SELECT value AS v FROM jsonb_array_elements(${JSON.stringify(chunk)}::jsonb)) AS x
          WHERE t.tableoid = (x.v ->> 'o')::oid AND t.ctid = (x.v ->> 'c')::tid`.execute(tx)
      }
      rows += updates.length
      log(`${t}: ${updates.length} řádků`)
    }
    // Ověření: žádný řetězec v osobním sloupci nesmí být původní hodnota, kterou běh nahradil, ledaže ji náhodou vyrobil.
    const violations: { column: string; count: number }[] = []
    for (const [t, cols] of byTable) {
      const [schema, table] = t.split('.') as [string, string]
      const extra = cols.some((c) => c.strategy === 'custom_history') ? [sql.ref('entity')] : []
      const all = await sql<Record<string, unknown>>`SELECT ${sql.join([...cols.map((c) => sql.ref(c.column)), ...extra])} FROM ${sql.id(schema, table)}`.execute(tx)
      for (const c of cols) {
        let count = 0
        for (const row of all.rows) {
          const b = seen.get(bucketKey(t, c, row))
          if (!b) continue
          for (const s of stringsOf(row[c.column])) {
            const f = fp(s)
            if (b.removed.has(f) && !b.produced.has(f)) count++
          }
        }
        if (count) violations.push({ column: `${t}.${c.column}`, count })
      }
    }
    const result = { tables: byTable.size, columns, rows, truncated, violations }
    // Nalezená původní hodnota vrátí celou transakci, takže kopie nezůstane napůl anonymizovaná a nikdo ji nezpřístupní.
    if (violations.length) throw new AnonymizationError(result)
    await tx.insertInto('platform.anonymization_runs').values({ id: randomUUID(), status: 'verified', tables: result.tables, columns, rows, violations: JSON.stringify([]) }).execute()
    return result
  })
}

export class AnonymizationError extends Error {
  constructor(readonly result: AnonymizationResult) {
    super(`Anonymizace nalezla původní hodnoty ve sloupcích ${result.violations.map((v) => v.column).join(', ')}`)
  }
}

// Databáze s ověřenou anonymizací. Sandbox s CRM_REQUIRE_ANONYMIZED=true bez ní nenastartuje (ADR-213).
export async function anonymizationVerified(db: Db): Promise<boolean> {
  const r = await db.selectFrom('platform.anonymization_runs').select('id').where('status', '=', 'verified').executeTakeFirst()
  return r !== undefined
}

// Pojistka nástroje: anonymizovat smí jen databázi, jejíž název obsahuje sandbox a výslovně ho potvrdil spouštějící.
export function sandboxTargetError(database: string, confirm: string | undefined): string | null {
  if (!/sandbox/.test(database)) return `Databáze ${database} nemá v názvu sandbox, anonymizace se nespustí`
  if (confirm !== database) return 'SANDBOX_DATABASE_CONFIRM musí být přesně název připojené databáze'
  return null
}
