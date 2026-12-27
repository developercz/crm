import { randomUUID } from 'node:crypto'
import { appendFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { checkCondition, evaluate, flattenRecord, type Condition, type ConditionField } from '@crm/conditions'
import { createTestApp, type TestApp } from '../test/helpers.js'

// Dopad vyhodnocení validačních pravidel na zápis obchodu (ADR-200, ADR-201), docs/data/vykon-reportu.md.
// Spouští se jen lokálně: TEST_DATABASE_URL=... pnpm --filter @crm/api perf:reports. Měří úpravu a změnu fáze obchodu přes API
// bez pravidel a s 20 aktivními pravidly obchodu, každé volání stokrát, a samotné vyhodnocení jazyka podmínek v procesu.

const DATABASE_URL = process.env.TEST_DATABASE_URL
const RUNS = Number(process.env.PERF_RULE_RUNS ?? 100)
const OUT = process.env.PERF_RULES_OUT ?? join(tmpdir(), 'validation-rules-perf.txt')
const log = (text: string) => appendFileSync(OUT, `${text}\n`)
const stats = (times: number[]) => {
  const s = [...times].sort((a, b) => a - b)
  const at = (q: number) => s[Math.min(s.length - 1, Math.floor(q * s.length))]!
  return `medián ${at(0.5).toFixed(2)} ms, 95. percentil ${at(0.95).toFixed(2)} ms, nejhorší ${s.at(-1)!.toFixed(2)} ms`
}

// Pravidlo o pěti uzlech s různými operátory nad standardními i vlastními poli, které zápis v měření neporuší.
const rule = (i: number): Condition => ({
  all: [
    { field: 'amount', op: 'gt', value: { amount: `${900000000 + i}.00`, currency: 'CZK' } },
    { any: [{ field: 'custom.duvod', op: 'is_empty' }, { field: 'name', op: 'starts_with', value: `Nikdy ${i}` }] },
    { field: 'status', op: 'in', value: ['won', 'lost'] },
  ],
})

describe.skipIf(!DATABASE_URL)('výkon validačních pravidel při zápisu obchodu', () => {
  let t: TestApp
  let admin: string
  let sales: string
  const SALES = randomUUID()
  let pipeline: { id: string; stages: { id: string; name: string }[] }

  const send = (method: 'PATCH' | 'POST', url: string, payload: object, ifMatch: string) =>
    t.app.inject({ method, url, headers: { authorization: sales, 'if-match': ifMatch, ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}) }, payload })

  const measure = async (label: string) => {
    const account = await t.app.inject({ method: 'POST', url: '/v1/accounts', headers: { authorization: sales, 'idempotency-key': randomUUID() }, payload: { name: 'Firma výkon', owner_id: SALES } })
    const created = await t.app.inject({
      method: 'POST',
      url: '/v1/deals',
      headers: { authorization: sales, 'idempotency-key': randomUUID() },
      payload: { name: 'Obchod výkon', account_id: account.json().id, pipeline_id: pipeline.id, stage_id: pipeline.stages[0]!.id, amount: { amount: '1000.00', currency: 'CZK' }, owner_id: SALES },
    })
    expect(created.statusCode, created.body).toBe(201)
    const id = created.json().id as string
    let etag = created.headers.etag as string
    const update: number[] = []
    const stage: number[] = []
    for (let i = 0; i < RUNS; i++) {
      let started = performance.now()
      const u = await send('PATCH', `/v1/deals/${id}`, { name: `Obchod výkon ${i}` }, etag)
      update.push(performance.now() - started)
      expect(u.statusCode, u.body).toBe(200)
      etag = u.headers.etag as string
      started = performance.now()
      const s = await send('POST', `/v1/deals/${id}/stage`, { stage_id: pipeline.stages[i % 2 === 0 ? 1 : 0]!.id }, etag)
      stage.push(performance.now() - started)
      expect(s.statusCode, s.body).toBe(200)
      etag = s.headers.etag as string
    }
    log(`${label}, úprava obchodu: ${stats(update)}`)
    log(`${label}, změna fáze obchodu: ${stats(stage)}`)
  }

  beforeAll(async () => {
    writeFileSync(OUT, '')
    t = await createTestApp(DATABASE_URL!)
    admin = await t.signIn(randomUUID(), ['admin'])
    sales = await t.signIn(SALES, ['sales'])
    pipeline = (
      await t.app.inject({
        method: 'POST',
        url: '/v1/pipelines',
        headers: { authorization: admin, 'idempotency-key': randomUUID() },
        payload: {
          name: 'Výkon',
          stages: [
            { name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10 },
            { name: 'Nabídka', probability: 0.5, forecast_category: 'best_case', order: 20 },
            { name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 30, is_won: true },
            { name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 40, is_lost: true },
          ],
        },
      })
    ).json()
    const f = await t.app.inject({ method: 'POST', url: '/v1/settings/custom-fields', headers: { authorization: admin, 'idempotency-key': randomUUID() }, payload: { entity: 'deal', key: 'duvod', type: 'text', label: 'Důvod' } })
    expect(f.statusCode).toBe(201)
  })

  afterAll(async () => {
    await t?.close()
    log(`výstup: ${OUT}`)
  })

  it('bez pravidel a s 20 aktivními pravidly obchodu', async () => {
    // Zahřátí připravených dotazů a cache, aby první měření nemělo náklady startu.
    await measure('zahřátí')
    writeFileSync(OUT, '')
    await measure('bez pravidel')
    for (let i = 0; i < 20; i++) {
      const res = await t.app.inject({
        method: 'POST',
        url: '/v1/settings/validation-rules',
        headers: { authorization: admin, 'idempotency-key': randomUUID() },
        payload: { entity: 'deal', name: `Pravidlo ${i}`, operations: ['update', 'transition'], condition: rule(i), error_field: 'custom.duvod', message: 'Nikdy neplatí' },
      })
      expect(res.statusCode, res.body).toBe(201)
    }
    await measure('20 aktivních pravidel')
  })

  it('samotné vyhodnocení 20 pravidel v procesu', () => {
    const fields: ConditionField[] = [
      { key: 'amount', type: 'money' },
      { key: 'name', type: 'string' },
      { key: 'status', type: 'enum', values: ['open', 'won', 'lost'] },
      { key: 'custom.duvod', type: 'string' },
    ]
    const rules = Array.from({ length: 20 }, (_, i) => rule(i))
    for (const r of rules) expect(checkCondition(r, fields)).toEqual([])
    const record = flattenRecord({ name: 'Obchod', amount: { amount: '1000.00', currency: 'CZK' }, status: 'open', custom: {} })
    const times: number[] = []
    for (let n = 0; n < 2000; n++) {
      const started = performance.now()
      for (const r of rules) evaluate(r, fields, record, record, { today: '2026-12-26' })
      times.push(performance.now() - started)
    }
    log(`vyhodnocení 20 pravidel v procesu (2000 opakování): ${stats(times)}`)
  })
})
