import { randomUUID } from 'node:crypto'
import { appendFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp } from '../test/helpers.js'

// Dopad hodnot vlastních polí v JSONB na seznam a filtr obchodů (ADR-197, ADR-199), docs/data/vykon-reportu.md.
// Spouští se jen lokálně: TEST_DATABASE_URL=... pnpm --filter @crm/api perf:reports. Měří stejné dotazy nejdřív nad obchody
// s prázdným custom a pak po naplnění hodnot, každý pětkrát, uvádí medián a nejhorší čas a plán EXPLAIN.

const DATABASE_URL = process.env.TEST_DATABASE_URL
const DEALS = Number(process.env.PERF_DEALS ?? 100_000)
const ACCOUNTS = 10_000
const OWNERS = 40
const OUT = process.env.PERF_CUSTOM_OUT ?? join(tmpdir(), 'custom-fields-perf.txt')
const log = (text: string) => appendFileSync(OUT, `${text}\n`)

describe.skipIf(!DATABASE_URL)('výkon vlastních polí na syntetických datech', () => {
  let t: TestApp
  let owner: pg.Client
  const owners = Array.from({ length: OWNERS }, () => randomUUID())
  const auth: Record<string, string> = {}

  const timed = async (label: string, send: () => Promise<{ statusCode: number; body: string }>) => {
    const times: number[] = []
    for (let i = 0; i < 5; i++) {
      const started = performance.now()
      const res = await send()
      times.push(performance.now() - started)
      expect(res.statusCode, res.body).toBe(200)
    }
    times.sort((a, b) => a - b)
    log(`${label}: medián ${times[2]!.toFixed(0)} ms, nejhorší ${times[4]!.toFixed(0)} ms`)
  }
  const explain = async (label: string, sql: string, params: unknown[]) => {
    const plan = await owner.query(`EXPLAIN (ANALYZE, BUFFERS) ${sql}`, params)
    log(`--- plán: ${label}`)
    for (const row of plan.rows) log(String(row['QUERY PLAN']))
  }
  const list = (who: string) => () => t.app.inject({ method: 'GET', url: '/v1/deals?limit=50', headers: { authorization: auth[who]! } })
  const preview = (who: string, definition: object) => () => t.app.inject({ method: 'POST', url: '/v1/reports/preview', headers: { authorization: auth[who]! }, payload: { definition } })
  const COUNT_BY_KANAL = { entity: 'deal', kind: 'summary', groupings: [{ field: 'cf_kanal' }], aggregates: [{ function: 'count' }] }
  const FILTER_KANAL = { entity: 'deal', kind: 'tabular', columns: ['id', 'name'], filters: [{ field: 'cf_kanal', operator: 'eq', value: 'web' }], limit: 50 }
  const VIA_OBOR = { entity: 'deal', kind: 'summary', aggregates: [{ function: 'count' }], filters: [{ field: 'account_id', ref_field: 'cf_obor', operator: 'eq', value: 'energetika' }] }
  const BASELINE_STATUS = { entity: 'deal', kind: 'summary', aggregates: [{ function: 'count' }], filters: [{ field: 'account_id', ref_field: 'status', operator: 'eq', value: 'active' }] }

  const measure = async (phase: string) => {
    log(`== ${phase}`)
    const size = await owner.query(`SELECT pg_size_pretty(pg_total_relation_size('deals.deals')) deals, pg_size_pretty(pg_total_relation_size('core.accounts')) accounts`)
    log(`velikost: deals.deals ${size.rows[0].deals}, core.accounts ${size.rows[0].accounts}`)
    await timed('seznam obchodů, správce, 50 řádků', list('admin'))
    await timed('seznam obchodů, obchodník, 50 řádků', list('sales'))
    await timed('report počet obchodů přes firmu podle stavu (pevné pole, pro srovnání)', preview('admin', BASELINE_STATUS))
    await timed('report obchody firem z oboru přes odkaz (vlastní pole firmy)', preview('admin', VIA_OBOR))
    await timed('report filtr obchodů podle vlastního pole kanál, 50 řádků', preview('admin', FILTER_KANAL))
    await timed('report počet obchodů podle vlastního pole kanál', preview('admin', COUNT_BY_KANAL))
    await timed('report obchody firem z oboru, obchodník', preview('sales', VIA_OBOR))
    await explain('seznam obchodů, správce', `SELECT d.* FROM deals.deals d JOIN deals.stages s ON s.id = d.stage_id ORDER BY d.created_at DESC, d.id DESC LIMIT 51`, [])
    await explain('filtr kanál', `SELECT d.id, d.name FROM deals.deals d WHERE (d.custom ->> 'kanal') = $1 LIMIT 51`, ['web'])
    await explain('obchody firem z oboru', `SELECT count(*) FROM deals.deals d WHERE d.account_id IN (SELECT a.id FROM core.accounts a WHERE a.merged_into_id IS NULL AND (a.custom ->> 'obor') = $1)`, ['energetika'])
  }

  beforeAll(async () => {
    writeFileSync(OUT, '')
    t = await createTestApp(DATABASE_URL!)
    auth.admin = await t.signIn(randomUUID(), ['admin'])
    auth.sales = await t.signIn(owners[0]!, ['sales'])
    owner = new pg.Client({ connectionString: t.ownerDatabaseUrl })
    await owner.connect()
    await owner.query(`INSERT INTO platform.users (id, display_name, roles, active, version) SELECT id, 'Obchodník ' || n, ARRAY['sales'], true, 1 FROM unnest($1::uuid[]) WITH ORDINALITY AS u(id, n) ON CONFLICT (id) DO NOTHING`, [owners])
    const field = (body: object) => t.app.inject({ method: 'POST', url: '/v1/settings/custom-fields', headers: { authorization: auth.admin!, 'idempotency-key': randomUUID() }, payload: body })
    const options = (codes: string[]) => codes.map((code) => ({ code, label: code }))
    for (const body of [
      { entity: 'account', key: 'obor', type: 'picklist', label: 'Obor', options: options(['energetika', 'strojirenstvi', 'it', 'obchod', 'sluzby']) },
      { entity: 'deal', key: 'kanal', type: 'picklist', label: 'Kanál', options: options(['web', 'telefon', 'partner', 'veletrh']) },
      { entity: 'deal', key: 'priorita', type: 'boolean', label: 'Priorita' },
      { entity: 'deal', key: 'licence', type: 'number', label: 'Licence', scale: 0 },
      { entity: 'deal', key: 'poznamka', type: 'text', label: 'Poznámka' },
    ]) expect((await field(body)).statusCode).toBe(201)
    await owner.query(`INSERT INTO core.accounts (id, name, owner_id, status, version) SELECT gen_random_uuid(), 'Firma ' || g, ($1::uuid[])[1 + g % ${OWNERS}], 'active', 1 FROM generate_series(1, ${ACCOUNTS}) g`, [owners])
    const pipeline = randomUUID()
    await owner.query(`INSERT INTO deals.pipelines (id, name, version) VALUES ($1, 'Výkon', 1)`, [pipeline])
    await owner.query(`INSERT INTO deals.stages (id, pipeline_id, name, probability, forecast_category, "order", is_won, is_lost, archived, gates)
      SELECT gen_random_uuid(), $1, s.name, s.p, s.f, s.o, s.w, s.l, false, '[]' FROM (VALUES ('Kvalifikace', 0.1, 'pipeline', 10, false, false), ('Vyhráno', 1, 'closed', 20, true, false), ('Prohráno', 0, 'closed', 30, false, true)) AS s(name, p, f, o, w, l)`, [pipeline])
    await owner.query(
      `WITH acc AS (SELECT array_agg(id) a FROM core.accounts), st AS (SELECT array_agg(id ORDER BY "order") s FROM deals.stages WHERE pipeline_id = $2)
       INSERT INTO deals.deals (id, name, account_id, pipeline_id, stage_id, currency, amount, probability, forecast_category, owner_id, version, created_at, updated_at)
       SELECT gen_random_uuid(), 'Obchod ' || g, acc.a[1 + g % ${ACCOUNTS}], $2, st.s[1 + g % 3], 'CZK', (g % 1000) * 100, 0.1, 'pipeline', ($1::uuid[])[1 + g % ${OWNERS}], 1, now() - (g || ' minutes')::interval, now()
       FROM generate_series(1, ${DEALS}) g, acc, st`,
      [owners, pipeline],
    )
    await owner.query('VACUUM ANALYZE core.accounts')
    await owner.query('VACUUM ANALYZE deals.deals')
  })

  afterAll(async () => {
    await owner?.end()
    await t?.close()
    log(`výstup: ${OUT}`)
  })

  it('prázdné custom a po naplnění hodnot', async () => {
    await measure(`${DEALS} obchodů a ${ACCOUNTS} firem, custom prázdné`)
    // Hodnoty jako po roce provozu: obor u všech firem, u obchodů čtyři pole a text kolem 60 znaků.
    await owner.query(`UPDATE core.accounts SET custom = jsonb_build_object('obor', (ARRAY['energetika', 'strojirenstvi', 'it', 'obchod', 'sluzby'])[1 + abs(hashtext(id::text)) % 5])`)
    await owner.query(`UPDATE deals.deals SET custom = jsonb_build_object('kanal', (ARRAY['web', 'telefon', 'partner', 'veletrh'])[1 + abs(hashtext(id::text)) % 4], 'priorita', abs(hashtext(id::text)) % 7 = 0, 'licence', (abs(hashtext(id::text)) % 500)::text, 'poznamka', 'Poznámka k obchodu s delším textem kvůli velikosti hodnot ' || left(id::text, 8))`)
    await owner.query('VACUUM FULL ANALYZE core.accounts')
    await owner.query('VACUUM FULL ANALYZE deals.deals')
    await measure('po naplnění vlastních polí')
  })
})
