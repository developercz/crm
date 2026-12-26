import { randomUUID } from 'node:crypto'
import { appendFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp } from '../test/helpers.js'
import type { Database } from '../src/platform/db.js'

// Měření výkonu reportů na syntetických datech (ADR-185), docs/data/vykon-reportu.md. Spouští se jen lokálně:
// TEST_DATABASE_URL=... pnpm --filter @crm/api perf:reports. Každý report běží pětkrát, uvádí se medián a nejhorší čas,
// a pro každý dotaz se vypíše plán EXPLAIN (ANALYZE, BUFFERS).

const DATABASE_URL = process.env.TEST_DATABASE_URL
const DEALS = Number(process.env.PERF_DEALS ?? 100_000)
const ACTIVITIES = Number(process.env.PERF_ACTIVITIES ?? 1_000_000)
const OWNERS = 40
// Výstup měření a plánů dotazů. Vitest výpis úspěšného testu skrývá, proto jde do souboru.
const OUT = process.env.PERF_OUT ?? join(tmpdir(), 'reports-perf.txt')
const log = (text: string) => appendFileSync(OUT, `${text}\n`)
const TEAM_SIZE = 10

type Captured = { sql: string; parameters: readonly unknown[] }

describe.skipIf(!DATABASE_URL)('výkon reportů na syntetických datech', () => {
  let t: TestApp
  let owner: pg.Client
  const captured: Captured[] = []
  const owners = Array.from({ length: OWNERS }, () => randomUUID())
  const auth: Record<string, string> = {}
  // Id založená v přípravě dat, která potřebují definice filtrů přes odkaz (ADR-187).
  const ids = { team: '', offer: '' }

  beforeAll(async () => {
    writeFileSync(OUT, '')
    t = await createTestApp(DATABASE_URL!, {
      // Pool reportů se záznamem dotazů pro EXPLAIN. Jinak stejný jako bez repliky: samostatný pool nad primární databází.
      analytics: (url) => ({
        db: new Kysely<Database>({
          dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max: 3 }) }),
          log: (e) => {
            if (e.level === 'query') captured.push({ sql: e.query.sql, parameters: e.query.parameters })
          },
        }),
        replica: false,
        poolMax: 3,
      }),
    })
    auth.admin = await t.signIn(randomUUID(), ['admin'])
    auth.sales = await t.signIn(owners[0]!, ['sales'], { name: 'Obchodník 0' })
    auth.manager = await t.signIn(randomUUID(), ['manager'])
    const managerId = JSON.parse(Buffer.from(auth.manager.split('.')[1]!, 'base64url').toString()).sub as string
    owner = new pg.Client({ connectionString: t.ownerDatabaseUrl })
    await owner.connect()
    const started = Date.now()
    await owner.query(`INSERT INTO platform.users (id, display_name, roles, active, version)
      SELECT id, 'Obchodník ' || n, ARRAY['sales'], true, 1 FROM unnest($1::uuid[]) WITH ORDINALITY AS u(id, n) ON CONFLICT (id) DO NOTHING`, [owners])
    const teams = Array.from({ length: OWNERS / TEAM_SIZE }, () => randomUUID())
    ids.team = teams[0]!
    await owner.query(`INSERT INTO org.teams (id, name, status, version) SELECT id, 'Tým ' || n, 'active', 1 FROM unnest($1::uuid[]) WITH ORDINALITY AS u(id, n)`, [teams])
    await owner.query(
      `INSERT INTO org.assignments (id, user_id, team_id, valid_from, created_by, version)
       SELECT gen_random_uuid(), id, ($2::uuid[])[((n - 1) / ${TEAM_SIZE}) + 1], '2020-01-01', id, 1 FROM unnest($1::uuid[]) WITH ORDINALITY AS u(id, n)`,
      [owners, teams],
    )
    // Manažer vede první tým.
    await owner.query(`INSERT INTO org.assignments (id, user_id, team_id, valid_from, created_by, version) VALUES (gen_random_uuid(), $1, $2, '2020-01-01', $1, 1)`, [managerId, teams[0]])
    await owner.query(`INSERT INTO core.accounts (id, name, owner_id, status, version)
      SELECT gen_random_uuid(), 'Firma ' || g, ($1::uuid[])[1 + g % ${OWNERS}], 'active', 1 FROM generate_series(1, 10000) g`, [owners])
    const pipeline = randomUUID()
    await owner.query(`INSERT INTO deals.pipelines (id, name, version) VALUES ($1, 'Výkon', 1)`, [pipeline])
    await owner.query(`INSERT INTO deals.stages (id, pipeline_id, name, probability, forecast_category, "order", is_won, is_lost, archived, gates)
      SELECT gen_random_uuid(), $1, s.name, s.p, s.f, s.o, s.w, s.l, false, '[]' FROM (VALUES
        ('Kvalifikace', 0.1, 'pipeline', 10, false, false), ('Analýza', 0.25, 'pipeline', 20, false, false), ('Nabídka', 0.5, 'best_case', 30, false, false),
        ('Vyjednávání', 0.8, 'commit', 40, false, false), ('Vyhráno', 1, 'closed', 50, true, false), ('Prohráno', 0, 'closed', 60, false, true)) AS s(name, p, f, o, w, l)`, [pipeline])
    ids.offer = (await owner.query(`SELECT id FROM deals.stages WHERE pipeline_id = $1 AND name = 'Nabídka'`, [pipeline])).rows[0].id
    // Obchody: 90 % CZK, 7 % EUR a 3 % PLN, vznik za dva roky, uzavřené s datem uzavření.
    await owner.query(
      `WITH acc AS (SELECT array_agg(id) a FROM core.accounts), st AS (SELECT array_agg(id ORDER BY "order") s, array_agg(is_won OR is_lost ORDER BY "order") c FROM deals.stages WHERE pipeline_id = $2)
       INSERT INTO deals.deals (id, name, account_id, pipeline_id, stage_id, currency, amount, probability, forecast_category, owner_id, closed_at, actual_amount, expected_close_date, created_at, version)
       SELECT gen_random_uuid(), 'Obchod ' || g, acc.a[1 + (hashint4(g) & 2147483647) % 10000], $2, st.s[x.si], x.cur, x.amt, 0.5, 'pipeline', ($1::uuid[])[1 + (hashint4(g * 7) & 2147483647) % ${OWNERS}],
         CASE WHEN st.c[x.si] THEN date '2025-01-01' + (hashint4(g * 11) & 2147483647) % 720 END,
         CASE WHEN x.si = 5 THEN x.amt END,
         date '2025-01-01' + (hashint4(g * 13) & 2147483647) % 900,
         timestamptz '2025-01-01 00:00:00+00' + ((hashint4(g * 17) & 2147483647) % (730 * 86400)) * interval '1 second', 1
       FROM generate_series(1, ${DEALS}) g CROSS JOIN acc CROSS JOIN st
       CROSS JOIN LATERAL (SELECT 1 + (hashint4(g * 3) & 2147483647) % 6 AS si,
         CASE WHEN g % 100 < 90 THEN 'CZK' WHEN g % 100 < 97 THEN 'EUR' ELSE 'PLN' END AS cur,
         round(((hashint4(g * 5) & 2147483647) % 5000000)::numeric / 10 + 1000, 2) AS amt) x`,
      [owners, pipeline],
    )
    // Kurzy EUR a PLN pro každý den od 1. 1. 2025 do včera, potvrzené dny.
    await owner.query(`INSERT INTO fx.lists (list_date, number) SELECT d::date, 1 FROM generate_series(date '2025-01-01', current_date - 1, interval '1 day') d`)
    await owner.query(`INSERT INTO fx.rates (list_date, currency, amount, rate) SELECT d::date, c.cur, 1, c.r + ((extract(doy FROM d)::int % 50) / 100.0) FROM generate_series(date '2025-01-01', current_date - 1, interval '1 day') d CROSS JOIN (VALUES ('EUR', 24.5), ('PLN', 5.7)) c(cur, r)`)
    await owner.query(`INSERT INTO fx.days (day, list_date) SELECT d::date, d::date FROM generate_series(date '2025-01-01', current_date - 1, interval '1 day') d`)
    // Aktivity za dva roky v měsíčních partition (ADR-140), polovina u obchodu.
    await owner.query(`SELECT activities.ensure_partitions(date '2025-01-01', date '2027-01-01')`)
    await owner.query(
      `WITH acc AS (SELECT array_agg(id) a FROM core.accounts), d AS (SELECT array_agg(id) d FROM deals.deals)
       INSERT INTO activities.activities (id, kind, occurred_at, account_id, deal_id, actor_id, source_system, duration_seconds)
       SELECT gen_random_uuid(), (ARRAY['call', 'email', 'meeting', 'note'])[1 + g % 4],
         timestamptz '2025-01-01 00:00:00+00' + ((hashint4(g) & 2147483647) % (725 * 86400)) * interval '1 second',
         acc.a[1 + (hashint4(g * 3) & 2147483647) % 10000], CASE WHEN g % 2 = 0 THEN d.d[1 + (hashint4(g * 5) & 2147483647) % ${DEALS}] END,
         ($1::uuid[])[1 + (hashint4(g * 7) & 2147483647) % ${OWNERS}], CASE WHEN g % 4 = 1 THEN 'mail_m365' ELSE 'crm' END, CASE WHEN g % 4 = 0 THEN 60 + g % 3600 END
       FROM generate_series(1, ${ACTIVITIES}) g CROSS JOIN acc CROSS JOIN d`,
      [owners],
    )
    await owner.query('ANALYZE')
    log(`data: ${DEALS} obchodů, ${ACTIVITIES} aktivit, 10000 firem, ${OWNERS} vlastníků, založeno za ${Math.round((Date.now() - started) / 1000)} s`)
  })
  afterAll(async () => {
    await owner?.end()
    await t?.close()
  })

  const cases: { name: string; who: string; definition: object | (() => object) }[] = [
    { name: 'obchody podle fáze, počet a součet částky s přepočtem', who: 'admin', definition: { entity: 'deal', kind: 'summary', groupings: [{ field: 'stage_id' }], aggregates: [{ function: 'count' }, { function: 'sum', field: 'amount' }] } },
    { name: 'obchody podle vlastníka a měsíce vzniku, součet částky', who: 'admin', definition: { entity: 'deal', kind: 'summary', groupings: [{ field: 'owner_id' }, { field: 'created_at', period: 'month' }], aggregates: [{ function: 'count' }, { function: 'sum', field: 'amount' }] } },
    { name: 'totéž pro manažera (tým 10 vlastníků)', who: 'manager', definition: { entity: 'deal', kind: 'summary', groupings: [{ field: 'owner_id' }, { field: 'created_at', period: 'month' }], aggregates: [{ function: 'count' }, { function: 'sum', field: 'amount' }] } },
    { name: 'totéž pro obchodníka (vlastní obchody)', who: 'sales', definition: { entity: 'deal', kind: 'summary', groupings: [{ field: 'owner_id' }, { field: 'created_at', period: 'month' }], aggregates: [{ function: 'count' }, { function: 'sum', field: 'amount' }] } },
    { name: 'vyhrané obchody podle měsíce uzavření, skutečná částka s přepočtem k datu uzavření', who: 'admin', definition: { entity: 'deal', kind: 'summary', filters: [{ field: 'status', operator: 'eq', value: 'won' }], groupings: [{ field: 'closed_at', period: 'month' }], aggregates: [{ function: 'sum', field: 'actual_amount' }, { function: 'avg', field: 'actual_amount' }] } },
    { name: 'tabulka obchodů seřazená podle částky, 5000 řádků', who: 'admin', definition: { entity: 'deal', kind: 'tabular', columns: ['name', 'account_id', 'owner_id', 'stage_id', 'amount', 'expected_close_date'], sort: [{ field: 'amount', direction: 'desc' }] } },
    { name: 'aktivity podle druhu a měsíce', who: 'admin', definition: { entity: 'activity', kind: 'summary', groupings: [{ field: 'kind' }, { field: 'occurred_at', period: 'month' }], aggregates: [{ function: 'count' }] } },
    { name: 'aktivity obchodníka podle druhu a měsíce', who: 'sales', definition: { entity: 'activity', kind: 'summary', groupings: [{ field: 'kind' }, { field: 'occurred_at', period: 'month' }], aggregates: [{ function: 'count' }] } },
    { name: 'aktivity za minulé čtvrtletí podle autora', who: 'admin', definition: { entity: 'activity', kind: 'summary', filters: [{ field: 'occurred_at', operator: 'in_period', value: { unit: 'quarter', offset: -1 } }], groupings: [{ field: 'actor_id' }], aggregates: [{ function: 'count' }, { function: 'sum', field: 'duration_seconds' }] } },
    { name: 'aktivity u obchodů, hovory za minulý měsíc podle autora', who: 'admin', definition: { entity: 'activity', kind: 'summary', filters: [{ field: 'deal_id', operator: 'is_not_empty' }, { field: 'kind', operator: 'eq', value: 'call' }, { field: 'occurred_at', operator: 'in_period', value: { unit: 'month', offset: -1 } }], groupings: [{ field: 'actor_id' }], aggregates: [{ function: 'count' }] } },
    // Filtr přes odkaz (ADR-187): poddotaz nad zdrojem odkazované entity s jejím rozsahem dat.
    { name: 'přes odkaz: obchody firem vlastníků týmu 1 podle fáze, součet částky', who: 'admin', definition: () => ({ entity: 'deal', kind: 'summary', filters: [{ field: 'account_id', ref_field: 'owner_id', operator: 'in_team', value: ids.team }], groupings: [{ field: 'stage_id' }], aggregates: [{ function: 'count' }, { function: 'sum', field: 'amount' }] }) },
    { name: 'totéž pro manažera (rozsah obchodů i firem)', who: 'manager', definition: () => ({ entity: 'deal', kind: 'summary', filters: [{ field: 'account_id', ref_field: 'owner_id', operator: 'in_team', value: ids.team }], groupings: [{ field: 'stage_id' }], aggregates: [{ function: 'count' }, { function: 'sum', field: 'amount' }] }) },
    { name: 'přes odkaz: vlastní obchody obchodníka u jeho firem podle fáze', who: 'sales', definition: { entity: 'deal', kind: 'summary', filters: [{ field: 'account_id', ref_field: 'owner_id', operator: 'is_current_user' }], groupings: [{ field: 'stage_id' }], aggregates: [{ function: 'count' }] } },
    { name: 'přes odkaz: aktivity obchodů ve fázi Nabídka podle druhu a měsíce', who: 'admin', definition: () => ({ entity: 'activity', kind: 'summary', filters: [{ field: 'deal_id', ref_field: 'stage_id', operator: 'eq', value: ids.offer }], groupings: [{ field: 'kind' }, { field: 'occurred_at', period: 'month' }], aggregates: [{ function: 'count' }] }) },
    { name: 'totéž pro obchodníka (rozsah aktivit i obchodů)', who: 'sales', definition: () => ({ entity: 'activity', kind: 'summary', filters: [{ field: 'deal_id', ref_field: 'stage_id', operator: 'eq', value: ids.offer }], groupings: [{ field: 'kind' }, { field: 'occurred_at', period: 'month' }], aggregates: [{ function: 'count' }] }) },
    { name: 'přes odkaz: aktivity firem s názvem od Firma 1 za minulé čtvrtletí podle autora', who: 'admin', definition: { entity: 'activity', kind: 'summary', filters: [{ field: 'account_id', ref_field: 'name', operator: 'starts_with', value: 'Firma 1' }, { field: 'occurred_at', operator: 'in_period', value: { unit: 'quarter', offset: -1 } }], groupings: [{ field: 'actor_id' }], aggregates: [{ function: 'count' }] } },
  ]

  it('časy reportů a plány dotazů', async () => {
    const results: { name: string; who: string; median: number; max: number; rows: number }[] = []
    for (const c of cases) {
      const times: number[] = []
      let rows = 0
      for (let i = 0; i < 5; i++) {
        captured.length = 0
        const started = performance.now()
        const res = await t.app.inject({ method: 'POST', url: '/v1/reports/preview', headers: { authorization: auth[c.who]! }, payload: { definition: typeof c.definition === 'function' ? c.definition() : c.definition } })
        times.push(performance.now() - started)
        expect(res.statusCode, res.body).toBe(200)
        rows = res.json().row_count
      }
      times.sort((a, b) => a - b)
      results.push({ name: c.name, who: c.who, median: Math.round(times[2]!), max: Math.round(times[4]!), rows })
      // Plán hlavních dotazů posledního běhu (bez set_config a popisků).
      for (const q of captured.filter((x) => /select/i.test(x.sql) && !x.sql.includes('set_config') && /group by|order by/i.test(x.sql))) {
        const plan = await owner.query(`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, TIMING OFF, SUMMARY ON) ${q.sql}`, q.parameters as unknown[])
        log(`\n### ${c.name} (${c.who})\n${plan.rows.map((r) => r['QUERY PLAN']).join('\n')}`)
      }
    }
    log('\nVÝSLEDKY\n' + results.map((r) => `| ${r.name} | ${r.who} | ${r.median} | ${r.max} | ${r.rows} |`).join('\n'))
  })

  // Nástěnka se šesti díly (ADR-190, ADR-191). Každý díl je samostatný požadavek runDashboardComponent. Měří se celkový
  // čas zobrazení tak, jak díly spouští web (nejvýš dva naráz), všech šest naráz (souběh řídí brána podle poolu reportů,
  // REPORTS_POOL_MAX 3) a postupně po jednom. Pětkrát, medián a nejhorší čas.
  it('nástěnka se šesti díly', async () => {
    const create = async (name: string, definition: object) => {
      const res = await t.app.inject({ method: 'POST', url: '/v1/reports', headers: { authorization: auth.admin!, 'idempotency-key': randomUUID() }, payload: { name, visibility: 'company', definition } })
      expect(res.statusCode, res.body).toBe(201)
      return res.json().id as string
    }
    const reports = [
      await create('Pipeline podle fáze', { entity: 'deal', kind: 'summary', filters: [{ field: 'status', operator: 'eq', value: 'open' }], groupings: [{ field: 'stage_id' }], aggregates: [{ function: 'count' }, { function: 'sum', field: 'amount' }], display: { type: 'bar', aggregate: 1 } }),
      await create('Vyhrané podle měsíce', { entity: 'deal', kind: 'summary', filters: [{ field: 'status', operator: 'eq', value: 'won' }], groupings: [{ field: 'closed_at', period: 'month' }], aggregates: [{ function: 'sum', field: 'actual_amount' }], display: { type: 'line' } }),
      await create('Obchody podle vlastníka a stavu', { entity: 'deal', kind: 'summary', groupings: [{ field: 'owner_id' }, { field: 'status' }], aggregates: [{ function: 'count' }], display: { type: 'bar', stacked: true } }),
      await create('Otevřené obchody za čtvrtletí', { entity: 'deal', kind: 'summary', filters: [{ field: 'status', operator: 'eq', value: 'open' }, { field: 'created_at', operator: 'in_period', value: { unit: 'quarter', offset: 0 } }], aggregates: [{ function: 'count' }, { function: 'sum', field: 'amount' }], display: { type: 'metric', compare: 'previous_period' } }),
      await create('Aktivity podle druhu', { entity: 'activity', kind: 'summary', groupings: [{ field: 'kind' }], aggregates: [{ function: 'count' }], display: { type: 'donut' } }),
      await create('Aktivity podle měsíce', { entity: 'activity', kind: 'summary', groupings: [{ field: 'occurred_at', period: 'month' }], aggregates: [{ function: 'count' }], display: { type: 'line' } }),
    ]
    const res = await t.app.inject({
      method: 'POST',
      url: '/v1/dashboards',
      headers: { authorization: auth.admin!, 'idempotency-key': randomUUID() },
      payload: { name: 'Výkon', visibility: 'company', components: reports.map((report_id, i) => ({ report_id, x: (i % 2) * 6, y: Math.floor(i / 2) * 2, w: 6, h: 2, ...(i === 3 ? { period_field: null } : {}) })) },
    })
    expect(res.statusCode, res.body).toBe(201)
    const dashboard = res.json() as { id: string; components: { id: string }[] }
    const run = async (who: string, componentId: string, filter: object) => {
      const r = await t.app.inject({ method: 'POST', url: `/v1/dashboards/${dashboard.id}/components/${componentId}/run`, headers: { authorization: auth[who]! }, payload: { filter } })
      expect(r.statusCode, r.body).toBe(200)
      expect(r.json().status).toBe('ok')
    }
    // Spuštění dílů po dávkách velikosti width, jako omezovač ve webu.
    const view = async (who: string, width: number, filter: object) => {
      const queue = [...dashboard.components]
      const started = performance.now()
      await Promise.all(Array.from({ length: width }, async () => {
        for (let c = queue.shift(); c; c = queue.shift()) await run(who, c.id, filter)
      }))
      return performance.now() - started
    }
    const rows: string[] = []
    for (const [who, filter, label] of [['admin', {}, 'bez filtru'], ['admin', { period: { unit: 'year', offset: 0 } }, 'období letos'], ['manager', {}, 'bez filtru'], ['sales', { owner: 'current_user' }, 'vlastník já']] as const) {
      for (const [width, mode] of [[2, 'jako web, 2 naráz'], [6, 'všech 6 naráz'], [1, 'po jednom']] as const) {
        const times: number[] = []
        for (let i = 0; i < 5; i++) times.push(await view(who, width, filter))
        times.sort((a, b) => a - b)
        rows.push(`| ${who} | ${label} | ${mode} | ${Math.round(times[2]!)} | ${Math.round(times[4]!)} |`)
      }
    }
    const metrics = t.metrics.render().split('\n').filter((l) => l.startsWith('crm_report_admissions_total{'))
    log('\nNÁSTĚNKA 6 DÍLŮ\n' + rows.join('\n') + '\n' + metrics.join('\n'))
  })
  // Export 10 000 a 50 000 řádků (ADR-193). Tabulka obchodů se sedmi sloupci včetně odkazů s popisky a částky, CSV i XLSX,
  // třikrát, medián a nejhorší čas celé odpovědi, velikost souboru, nejvyšší nárůst haldy a nejvyšší RSS celého procesu
  // testu (aplikace, testovací data a vitest) během exportu. Pro podmínky podu spouštět s NODE_OPTIONS=--max-old-space-size=384.
  it('export 10 000 a 50 000 řádků', async () => {
    const policies = await t.app.inject({ method: 'GET', url: '/v1/settings/policies', headers: { authorization: auth.admin! } })
    const patch = await t.app.inject({ method: 'PATCH', url: '/v1/settings/policies', headers: { authorization: auth.admin!, 'if-match': policies.headers.etag as string }, payload: { values: { report_export_max_rows: 50000, report_export_daily_limit_per_user: 1000, report_statement_timeout_ms: 60000 }, reason: 'měření exportu' } })
    expect(patch.statusCode, patch.body).toBe(200)
    const rows: string[] = []
    for (const limit of [10_000, 50_000]) {
      const definition = { entity: 'deal', kind: 'tabular', columns: ['name', 'account_id', 'owner_id', 'stage_id', 'amount', 'created_at', 'status'], sort: [{ field: 'created_at', direction: 'desc' }], ...(limit < DEALS ? { limit } : {}) }
      const res = await t.app.inject({ method: 'POST', url: '/v1/reports', headers: { authorization: auth.admin!, 'idempotency-key': randomUUID() }, payload: { name: `Export ${limit}`, visibility: 'company', definition } })
      expect(res.statusCode, res.body).toBe(201)
      const id = res.json().id as string
      for (const format of ['csv', 'xlsx'] as const) {
        const times: number[] = []
        let size = 0
        let heap = 0
        let rss = 0
        for (let i = 0; i < 3; i++) {
          global.gc?.()
          const before = process.memoryUsage().heapUsed
          let peak = before
          let peakRss = 0
          const timer = setInterval(() => {
            const m = process.memoryUsage()
            peak = Math.max(peak, m.heapUsed)
            peakRss = Math.max(peakRss, m.rss)
          }, 20)
          const started = performance.now()
          const r = await t.app.inject({ method: 'POST', url: `/v1/reports/${id}/export`, headers: { authorization: auth.admin! }, payload: { format } })
          times.push(performance.now() - started)
          clearInterval(timer)
          expect(r.statusCode, r.body.slice(0, 300)).toBe(200)
          expect(r.headers['x-report-row-count']).toBe(String(Math.min(limit, DEALS)))
          size = r.rawPayload.length
          heap = Math.max(heap, peak - before)
          rss = Math.max(rss, peakRss)
        }
        times.sort((a, b) => a - b)
        rows.push(`| ${Math.min(limit, DEALS)} | ${format} | ${Math.round(times[1]!)} | ${Math.round(times[2]!)} | ${(size / 1048576).toFixed(1)} | ${Math.round(heap / 1048576)} | ${Math.round(rss / 1048576)} |`)
      }
    }
    log('\nEXPORT\n' + rows.join('\n'))
  })
})
