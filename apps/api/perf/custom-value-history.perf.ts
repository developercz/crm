import { randomUUID } from 'node:crypto'
import { appendFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp } from '../test/helpers.js'

// Dopad historie změn hodnot vlastních polí na zápis obchodu (ADR-207), docs/data/vykon-reportu.md. Spouští se jen lokálně:
// TEST_DATABASE_URL=... pnpm --filter @crm/api perf:reports. Měří úpravu obchodu přes API bez změny vlastních polí (historie
// se nezapisuje), se změnou jednoho a pěti vlastních polí (jeden a pět řádků historie), nad tabulkou historie s 1 000 000 řádků,
// a dobu úklidu podle uchování.

const DATABASE_URL = process.env.TEST_DATABASE_URL
const RUNS = Number(process.env.PERF_HISTORY_RUNS ?? 200)
const HISTORY_ROWS = Number(process.env.PERF_HISTORY_ROWS ?? 1_000_000)
const OUT = process.env.PERF_HISTORY_OUT ?? join(tmpdir(), 'custom-value-history-perf.txt')
const log = (text: string) => appendFileSync(OUT, `${text}\n`)
const stats = (times: number[]) => {
  const s = [...times].sort((a, b) => a - b)
  const at = (q: number) => s[Math.min(s.length - 1, Math.floor(q * s.length))]!
  return `medián ${at(0.5).toFixed(2)} ms, 95. percentil ${at(0.95).toFixed(2)} ms`
}

describe.skipIf(!DATABASE_URL)('výkon historie vlastních polí při zápisu obchodu', () => {
  let t: TestApp
  let owner: pg.Client
  let admin: string
  let sales: string
  const SALES = randomUUID()
  let dealId = ''
  let etag = ''

  const patch = async (payload: object) => {
    const started = performance.now()
    const r = await t.app.inject({ method: 'PATCH', url: `/v1/deals/${dealId}`, headers: { authorization: sales, 'if-match': etag }, payload })
    const ms = performance.now() - started
    expect(r.statusCode, r.body).toBe(200)
    etag = r.headers.etag as string
    return ms
  }

  beforeAll(async () => {
    writeFileSync(OUT, '')
    t = await createTestApp(DATABASE_URL!)
    admin = await t.signIn(randomUUID(), ['admin'])
    sales = await t.signIn(SALES, ['sales'])
    owner = new pg.Client({ connectionString: t.ownerDatabaseUrl })
    await owner.connect()
    const call = (method: 'POST', url: string, payload: object, who = admin) => t.app.inject({ method, url, headers: { authorization: who, 'idempotency-key': randomUUID() }, payload })
    for (let i = 1; i <= 5; i++) expect((await call('POST', '/v1/settings/custom-fields', { entity: 'deal', key: `pole${i}`, type: 'text', label: `Pole ${i}` })).statusCode).toBe(201)
    const pipeline = (await call('POST', '/v1/pipelines', { name: 'Výkon', stages: [{ name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10 }, { name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 20, is_won: true }, { name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 30, is_lost: true }] })).json()
    const account = (await call('POST', '/v1/accounts', { name: 'Firma výkon', owner_id: SALES }, sales)).json()
    const deal = await call('POST', '/v1/deals', { name: 'Obchod výkon', account_id: account.id, pipeline_id: pipeline.id, stage_id: pipeline.stages[0].id, amount: { amount: '1000.00', currency: 'CZK' }, owner_id: SALES }, sales)
    dealId = deal.json().id
    etag = deal.headers.etag as string
    // Historie jako po letech provozu: milion změn rozložených do dvou let.
    await owner.query(
      `INSERT INTO platform.custom_value_history (entity, record_id, field_key, old_value, new_value, source, actor_id, changed_at)
       SELECT 'deal', gen_random_uuid(), 'pole' || (1 + i % 5), to_jsonb('stará hodnota ' || i), to_jsonb('nová hodnota ' || i), 'user', $1, now() - (i % 730) * interval '1 day'
       FROM generate_series(1, $2) i`,
      [SALES, HISTORY_ROWS],
    )
    await owner.query('VACUUM ANALYZE platform.custom_value_history')
  })

  afterAll(async () => {
    await owner?.end()
    await t?.close()
    log(`výstup: ${OUT}`)
  })

  it('úprava obchodu bez změny vlastních polí, s jedním a s pěti změněnými poli', async () => {
    for (let i = 0; i < 20; i++) await patch({ name: `Zahřátí ${i}` })
    const name: number[] = []
    const one: number[] = []
    const five: number[] = []
    for (let i = 0; i < RUNS; i++) {
      name.push(await patch({ name: `Obchod ${i}` }))
      one.push(await patch({ custom: { pole1: `hodnota ${i}` } }))
      five.push(await patch({ custom: Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`pole${n}`, `hodnota ${n} ${i}`])) }))
    }
    const size = await owner.query(`SELECT pg_size_pretty(pg_total_relation_size('platform.custom_value_history')) s`)
    log(`historie ${HISTORY_ROWS} řádků, velikost s indexy ${size.rows[0].s}, ${RUNS} opakování`)
    log(`úprava názvu obchodu (bez historie): ${stats(name)}`)
    log(`úprava jednoho vlastního pole (1 řádek historie): ${stats(one)}`)
    log(`úprava pěti vlastních polí (5 řádků historie): ${stats(five)}`)
    const read = await t.app.inject({ method: 'GET', url: `/v1/custom-fields/history/deal/${dealId}?limit=50`, headers: { authorization: sales } })
    expect(read.statusCode).toBe(200)
    const times: number[] = []
    for (let i = 0; i < 50; i++) {
      const started = performance.now()
      await t.app.inject({ method: 'GET', url: `/v1/custom-fields/history/deal/${dealId}?limit=50`, headers: { authorization: sales } })
      times.push(performance.now() - started)
    }
    log(`čtení historie obchodu, 50 položek: ${stats(times)}`)
    // Úklid: zkrácení uchování na 365 dnů smaže kolem poloviny historie po dávkách 10 000.
    const current = await t.app.inject({ method: 'GET', url: '/v1/settings/policies', headers: { authorization: admin } })
    const set = await t.app.inject({ method: 'PATCH', url: '/v1/settings/policies', headers: { authorization: admin, 'if-match': current.headers.etag as string }, payload: { values: { custom_value_history_retention_days: 365 }, reason: 'měření úklidu' } })
    expect(set.statusCode, set.body).toBe(200)
    const started = performance.now()
    const deleted = await t.scheduler.run('platform.custom_value_history_retention')
    log(`jeden běh úklidu (dávka 10 000 řádků): ${(performance.now() - started).toFixed(0)} ms, smazáno ${deleted}`)
  })
})
