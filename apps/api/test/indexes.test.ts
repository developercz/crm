import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ACCOUNT_SORT } from '../src/modules/core/accounts.js'
import { CONTACT_SORT } from '../src/modules/core/contacts.js'
import { DEAL_SORT } from '../src/modules/deals/deals.js'
import { LEAD_SORT } from '../src/modules/leads/index.js'
import type { PolicyReader } from '../src/platform/policies.js'
import { migrate, readMigrations, findDestructive } from '../src/platform/migrate.js'
import { migrationOrder } from '../src/platform/modules.js'
import { sortedPage, type SortSpec } from '../src/platform/sort.js'
import { createTestDatabase, MIGRATIONS_DIR, modules } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const ROWS = 20000

type Plan = { 'Node Type': string; 'Index Name'?: string; Plans?: Plan[] }
const nodes = (p: Plan): Plan[] => [p, ...(p.Plans ?? []).flatMap(nodes)]

describe.skipIf(!DATABASE_URL)('plány dotazů seznamů a výmazu používají indexy (ADR-125)', () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>
  let pool: pg.Pool
  let kysely: Kysely<any>
  const logged: { sql: string; parameters: readonly unknown[] }[] = []
  const policies = { get: async () => 'cs-CZ' } as unknown as PolicyReader
  const known = { contact: randomUUID(), lead: randomUUID(), account: randomUUID(), deal: randomUUID(), user: randomUUID(), pipeline: randomUUID() }

  async function explain(sqlText: string, params: readonly unknown[]): Promise<Plan[]> {
    const c = await pool.connect()
    try {
      const res = await c.query(`EXPLAIN (FORMAT JSON) ${sqlText}`, params as unknown[])
      return nodes(res.rows[0]['QUERY PLAN'][0].Plan)
    } finally {
      c.release()
    }
  }
  const usesIndex = (plan: Plan[], index: string) => plan.some((n) => n['Index Name'] === index)
  const describePlan = (plan: Plan[]) => plan.map((n) => `${n['Node Type']}${n['Index Name'] ? ` ${n['Index Name']}` : ''}`).join(', ')

  beforeAll(async () => {
    database = await createTestDatabase(DATABASE_URL!)
    await migrate(database.url, readMigrations(MIGRATIONS_DIR, migrationOrder(modules)), 'test')
    pool = new pg.Pool({ connectionString: database.url, max: 2 })
    kysely = new Kysely({
      dialect: new PostgresDialect({ pool }),
      log: (e) => {
        if (e.level === 'query') logged.push({ sql: e.query.sql, parameters: e.query.parameters })
      },
    })
    const c = await pool.connect()
    try {
      // Data se generují přímo, cizí klíče se při plnění přeskočí.
      await c.query('SET session_replication_role = replica')
      const n = ROWS
      await c.query(
        `INSERT INTO core.accounts (id, name, ico, owner_id, created_at)
         SELECT gen_random_uuid(), 'Firma ' || md5(i::text), CASE WHEN i % 2 = 0 THEN lpad(i::text, 8, '0') END, $1, now() - i * interval '1 second'
         FROM generate_series(1, $2) i`,
        [known.user, n],
      )
      await c.query(
        `INSERT INTO core.contacts (id, last_name, owner_id, merged_into_id, created_at, updated_at)
         SELECT gen_random_uuid(), md5(i::text), $1, CASE WHEN i % 5000 = 0 THEN $3::uuid END, now() - i * interval '1 second', now() - (i % 997) * interval '1 minute'
         FROM generate_series(1, $2) i`,
        [known.user, n, known.contact],
      )
      await c.query(
        `INSERT INTO leads.leads (id, last_name, company_name, source, first_response_due_at, converted_account_id, converted_contact_id, merged_into_id, created_at, updated_at)
         SELECT gen_random_uuid(), md5(i::text), CASE WHEN i % 3 <> 0 THEN md5((i * 7)::text) END, 'web', now() + i * interval '1 minute',
           CASE WHEN i % 5000 = 0 THEN $2::uuid END, CASE WHEN i % 5000 = 1 THEN $3::uuid END, CASE WHEN i % 5000 = 2 THEN $4::uuid END, now() - i * interval '1 second', now() - (i % 997) * interval '1 minute'
         FROM generate_series(1, $1) i`,
        [n, known.account, known.contact, known.lead],
      )
      await c.query(
        `INSERT INTO deals.deals (id, name, account_id, primary_contact_id, pipeline_id, stage_id, currency, amount, probability, forecast_category, expected_close_date, owner_id, created_at)
         SELECT gen_random_uuid(), md5(i::text), $2, CASE WHEN i % 5000 = 0 THEN $3::uuid END, CASE WHEN i % 5000 = 1 THEN $4::uuid ELSE gen_random_uuid() END,
           gen_random_uuid(), 'CZK', (i % 997) * 10, 0.1, 'pipeline', CASE WHEN i % 4 <> 0 THEN date '2027-01-01' + (i % 500) END, $5, now() - i * interval '1 second'
         FROM generate_series(1, $1) i`,
        [n, known.account, known.contact, known.pipeline, known.user],
      )
      await c.query(
        `INSERT INTO tasks.tasks (id, title, due_at, assignee_id, deal_id, account_id, lead_id, created_by)
         SELECT gen_random_uuid(), 'Úkol', now() + i * interval '1 minute', gen_random_uuid(),
           CASE WHEN i % 3 = 0 THEN CASE WHEN i % 300 = 0 THEN $2::uuid ELSE gen_random_uuid() END END,
           CASE WHEN i % 3 = 1 THEN CASE WHEN i % 300 = 1 THEN $3::uuid ELSE gen_random_uuid() END END,
           CASE WHEN i % 3 = 2 THEN CASE WHEN i % 300 = 2 THEN $4::uuid ELSE gen_random_uuid() END END,
           CASE WHEN i % 100 = 0 THEN $5::uuid ELSE gen_random_uuid() END
         FROM generate_series(1, $1) i`,
        [n, known.deal, known.account, known.lead, known.user],
      )
      await c.query(
        `INSERT INTO platform.audit_events (actor_type, actor_id, action, entity_type, entity_id, occurred_at)
         SELECT 'user', gen_random_uuid(), 'action.' || (i % 40), 'deal', gen_random_uuid()::text, now() - i * interval '1 second'
         FROM generate_series(1, $1) i`,
        [n],
      )
      await c.query(
        `INSERT INTO processes.instances (id, definition_id, definition_version, type, parent_type, parent_id, transferred_from_lead_id, stage_id, status, requested_by)
         SELECT gen_random_uuid(), gen_random_uuid(), 1, 'presale', 'deal', gen_random_uuid(), CASE WHEN i % 5000 = 0 THEN $2::uuid END, gen_random_uuid(), 'completed', $3
         FROM generate_series(1, $1) i`,
        [n, known.lead, known.user],
      )
      await c.query(
        `INSERT INTO processes.history (process_id, change_type, from_parent)
         SELECT gen_random_uuid(), 'parent_moved', CASE WHEN i % 5000 = 0 THEN jsonb_build_object('parent_type', 'lead', 'parent_id', $2::text) END
         FROM generate_series(1, $1) i`,
        [n, known.lead],
      )
      await c.query(
        `INSERT INTO dedupe.candidates (entity_type, record_id, candidate_id, score)
         SELECT 'contact', gen_random_uuid(), CASE WHEN i % 5000 = 0 THEN $2::uuid ELSE gen_random_uuid() END, 0.9
         FROM generate_series(1, $1) i`,
        [n, known.contact],
      )
      // Historie změn hodnot vlastních polí (ADR-207): známý záznam má 20 změn, úklid najde jen starší než doba uchování.
      await c.query(
        `INSERT INTO platform.custom_value_history (entity, record_id, field_key, new_value, source, changed_at)
         SELECT 'deal', CASE WHEN i % 1000 = 0 THEN $2::uuid ELSE gen_random_uuid() END, 'pole', to_jsonb(i), 'user', now() - i * interval '1 minute'
         FROM generate_series(1, $1) i`,
        [n, known.deal],
      )
      await c.query('SET session_replication_role = DEFAULT')
      await c.query('ANALYZE platform.custom_value_history')
      for (const t of ['core.accounts', 'core.contacts', 'leads.leads', 'deals.deals', 'tasks.tasks', 'platform.audit_events', 'processes.instances', 'processes.history', 'dedupe.candidates']) {
        await c.query(`ANALYZE ${t}`)
      }
    } finally {
      c.release()
    }
  }, 120000)

  afterAll(async () => {
    await kysely?.destroy()
    await database?.dispose()
  })

  // Dotaz seznamu složí sortedPage, zachytí se jeho SQL a pro každý směr se ověří plán první stránky i další stránky podle kurzoru.
  const lists: { name: string; spec: SortSpec; from: string; idRef: string; indexes: Record<string, string> }[] = [
    { name: 'firmy', spec: ACCOUNT_SORT, from: 'core.accounts', idRef: 'id', indexes: { name: 'accounts_sort_name', created_at: 'accounts_list' } },
    { name: 'kontakty', spec: CONTACT_SORT, from: 'core.contacts', idRef: 'id', indexes: { last_name: 'contacts_sort_last_name', created_at: 'contacts_list', updated_at: 'contacts_sort_updated' } },
    {
      name: 'leady',
      spec: LEAD_SORT,
      from: 'leads.leads',
      idRef: 'id',
      indexes: { last_name: 'leads_sort_last_name', first_response_due_at: 'leads_sort_first_response', created_at: 'leads_list', updated_at: 'leads_sort_updated' },
    },
    {
      name: 'obchody',
      spec: DEAL_SORT,
      from: 'deals.deals as d',
      idRef: 'd.id',
      indexes: { name: 'deals_sort_name', amount: 'deals_sort_amount', created_at: 'deals_list' },
    },
  ]
  for (const list of lists) {
    for (const [column, index] of Object.entries(list.indexes)) {
      for (const dir of ['', '-']) {
        it(`${list.name}: řazení ${dir}${column} používá ${index} bez řazení celé tabulky`, async () => {
          const sort = `${dir}${column}`
          const run = (cursor?: string) => sortedPage(kysely.selectFrom(list.from as 'core.accounts').selectAll() as any, { spec: list.spec, sort, cursor, limit: 50, idRef: list.idRef, ctx: { db: kysely, policies } })
          logged.length = 0
          const first = await run()
          const firstQuery = logged.at(-1)!
          const plan = await explain(firstQuery.sql, firstQuery.parameters)
          expect(usesIndex(plan, index), describePlan(plan)).toBe(true)
          expect(plan.some((n) => n['Node Type'] === 'Sort'), describePlan(plan)).toBe(false)
          // Další stránka podle kurzoru má jít také z indexu.
          logged.length = 0
          await run(first.next_cursor!)
          const nextQuery = logged.at(-1)!
          const nextPlan = await explain(nextQuery.sql, nextQuery.parameters)
          expect(usesIndex(nextPlan, index), describePlan(nextPlan)).toBe(true)
          expect(nextPlan.some((n) => n['Node Type'] === 'Sort'), describePlan(nextPlan)).toBe(false)
        })
      }
    }
  }

  // Prázdné hodnoty jsou na konci v obou směrech, proto má každý směr vlastní index.
  for (const [name, spec, from, idRef, column, asc, desc] of [
    ['leady', LEAD_SORT, 'leads.leads', 'id', 'company_name', 'leads_sort_company_asc', 'leads_sort_company_desc'],
    ['obchody', DEAL_SORT, 'deals.deals as d', 'd.id', 'expected_close_date', 'deals_sort_close_asc', 'deals_sort_close_desc'],
  ] as const) {
    for (const [dir, index] of [['', asc], ['-', desc]] as const) {
      it(`${name}: řazení ${dir}${column} s prázdnými na konci používá ${index}`, async () => {
        const run = (cursor?: string) => sortedPage(kysely.selectFrom(from as 'core.accounts').selectAll() as any, { spec, sort: `${dir}${column}`, cursor, limit: 50, idRef, ctx: { db: kysely, policies } })
        logged.length = 0
        const first = await run()
        const plan = await explain(logged.at(-1)!.sql, logged.at(-1)!.parameters)
        expect(usesIndex(plan, index), describePlan(plan)).toBe(true)
        expect(plan.some((n) => n['Node Type'] === 'Sort'), describePlan(plan)).toBe(false)
        logged.length = 0
        await run(first.next_cursor!)
        const nextPlan = await explain(logged.at(-1)!.sql, logged.at(-1)!.parameters)
        expect(usesIndex(nextPlan, index), describePlan(nextPlan)).toBe(true)
        expect(nextPlan.some((n) => n['Node Type'] === 'Sort'), describePlan(nextPlan)).toBe(false)
      })
    }
  }

  // Filtry a dohledání ve výmazu a sloučení. SQL odpovídá dotazům modulů.
  const lookups: { name: string; sql: string; params: unknown[]; index: string }[] = [
    { name: 'firmy: q podle začátku názvu nebo IČO', sql: `SELECT * FROM core.accounts WHERE lower(name) LIKE $1 OR ico = $2`, params: ['firma 00a%', '00000100'], index: 'accounts_ico' },
    { name: 'kontakty: sloučené do rozsahu výmazu', sql: `SELECT id FROM core.contacts WHERE merged_into_id IN ($1)`, params: [known.contact], index: 'contacts_merged_into' },
    { name: 'leady: filtr converted_account_id', sql: `SELECT * FROM leads.leads WHERE converted_account_id = $1`, params: [known.account], index: 'leads_converted_account' },
    { name: 'leady: converted_contact_id ve výmazu', sql: `SELECT id FROM leads.leads WHERE converted_contact_id IN ($1)`, params: [known.contact], index: 'leads_converted_contact' },
    { name: 'leady: sloučené ve výmazu', sql: `SELECT id FROM leads.leads WHERE merged_into_id IN ($1)`, params: [known.lead], index: 'leads_merged_into' },
    { name: 'obchody: filtr pipeline_id', sql: `SELECT * FROM deals.deals WHERE pipeline_id = $1`, params: [known.pipeline], index: 'deals_pipeline' },
    { name: 'obchody: filtr contact_id', sql: `SELECT * FROM deals.deals WHERE primary_contact_id = $1`, params: [known.contact], index: 'deals_primary_contact' },
    { name: 'úkoly: deal_id s řazením', sql: `SELECT * FROM tasks.tasks WHERE deal_id = $1 ORDER BY due_at, id LIMIT 51`, params: [known.deal], index: 'tasks_deal' },
    { name: 'úkoly: account_id s řazením', sql: `SELECT * FROM tasks.tasks WHERE account_id = $1 ORDER BY due_at, id LIMIT 51`, params: [known.account], index: 'tasks_account' },
    { name: 'úkoly: lead_id s řazením', sql: `SELECT * FROM tasks.tasks WHERE lead_id = $1 ORDER BY due_at, id LIMIT 51`, params: [known.lead], index: 'tasks_lead' },
    { name: 'úkoly: rozsah dat přes created_by', sql: `SELECT * FROM tasks.tasks WHERE assignee_id IN ($1) OR created_by = $2`, params: [known.user, known.user], index: 'tasks_created_by' },
    { name: 'audit: filtr action s řazením', sql: `SELECT * FROM platform.audit_events WHERE action = $1 ORDER BY occurred_at DESC, id DESC LIMIT 51`, params: ['action.7'], index: 'audit_action' },
    { name: 'podprocesy: přenesené z leadu', sql: `SELECT id FROM processes.instances WHERE transferred_from_lead_id IN ($1)`, params: [known.lead], index: 'instances_transferred_lead' },
    {
      name: 'podprocesy: historie přesunu z leadu',
      sql: `SELECT process_id FROM processes.history WHERE from_parent->>'parent_id' IN ($1)`,
      params: [known.lead],
      index: 'history_from_parent',
    },
    { name: 'historie vlastních polí: stránka záznamu od nejnovější', sql: `SELECT * FROM platform.custom_value_history WHERE entity = $1 AND record_id = $2 ORDER BY id DESC LIMIT 51`, params: ['deal', known.deal], index: 'custom_value_history_record' },
    { name: 'historie vlastních polí: anonymizace záznamů výmazu', sql: `UPDATE platform.custom_value_history SET old_value = NULL, new_value = NULL, anonymized_at = now() WHERE entity = $1 AND record_id IN ($2) AND anonymized_at IS NULL`, params: ['deal', known.deal], index: 'custom_value_history_record' },
    { name: 'historie vlastních polí: úklid podle doby uchování', sql: `SELECT id FROM platform.custom_value_history WHERE changed_at < now() - make_interval(days => $1) ORDER BY changed_at LIMIT 10000`, params: [7], index: 'custom_value_history_changed' },
    { name: 'kandidáti: výmaz podle record_id nebo candidate_id', sql: `SELECT id FROM dedupe.candidates WHERE entity_type = $1 AND (record_id IN ($2) OR candidate_id IN ($2))`, params: ['contact', known.contact], index: 'candidates_candidate' },
  ]
  for (const l of lookups) {
    it(`${l.name} používá ${l.index}`, async () => {
      const plan = await explain(l.sql, l.params)
      expect(usesIndex(plan, l.index), describePlan(plan)).toBe(true)
      expect(plan.some((n) => n['Node Type'] === 'Seq Scan'), describePlan(plan)).toBe(false)
    })
  }

  it('migrace indexů je aditivní a kolaci cs-x-icu vyžaduje s srozumitelnou chybou', async () => {
    const files = readMigrations(MIGRATIONS_DIR, migrationOrder(modules)).filter((f) => /list_indexes|record_indexes|audit_action|erasure_indexes|candidate_index/.test(f.name))
    expect(files.length).toBe(7)
    for (const f of files) expect(findDestructive(f.sql)).toEqual([])
    const { rows } = await pool.query(`SELECT 1 FROM pg_catalog.pg_collation WHERE collname = 'cs-x-icu'`)
    expect(rows.length).toBe(1)
    // Kontrola kolace v migraci selže s chybou a ne tiše, když kolace v katalogu není.
    const guard = files.find((f) => f.name === '0003_list_indexes.sql')!.sql.match(/DO \$\$[\s\S]*?\$\$;/)![0]
    const c = await pool.connect()
    try {
      await c.query('BEGIN')
      await c.query(guard)
      await c.query(guard.replace("'cs-x-icu'", "'neexistuje-x-icu'")).then(
        () => {
          throw new Error('kontrola kolace neselhala')
        },
        (e: Error) => expect(e.message).toContain('kolaci cs-x-icu'),
      )
    } finally {
      await c.query('ROLLBACK')
      c.release()
    }
  })
})
