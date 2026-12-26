import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { contract, createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const ADMIN = randomUUID()
const A = randomUUID()
const B = randomUUID()

type Result = { rows: { cells: any[] }[] }

// Vlastní pole v reportech (ADR-199): katalog doplněný z metadat pod klíčem cf_<klíč>, filtr, seskupení a filtr přes odkaz
// „obchody firem z oboru" (ADR-187) s rozsahem dat odkazované firmy.
describe.skipIf(!DATABASE_URL)('reporty nad vlastními poli', () => {
  let t: TestApp
  const auth: Record<string, string> = {}
  let pipeline: { id: string; stages: { id: string }[] }
  const acc: Record<string, string> = {}
  const deal: Record<string, string> = {}

  const req = (method: string, url: string, who: string, payload?: object) =>
    t.app.inject({ method: method as 'POST', url, headers: { authorization: auth[who]!, ...(method === 'POST' && !url.endsWith('/preview') ? { 'idempotency-key': randomUUID() } : {}) }, ...(payload ? { payload } : {}) })
  const preview = (who: string, definition: object) => req('POST', '/v1/reports/preview', who, { definition })
  const result = async (who: string, definition: object): Promise<Result> => {
    const res = await preview(who, definition)
    expect(res.statusCode, res.body).toBe(200)
    expect(contract.validateSchema('ReportResult', res.json())).toEqual([])
    return res.json()
  }

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    auth.admin = await t.signIn(ADMIN, ['admin'])
    auth.a = await t.signIn(A, ['sales'])
    auth.b = await t.signIn(B, ['sales'])
    const field = (body: object) => req('POST', '/v1/settings/custom-fields', 'admin', body)
    expect((await field({ entity: 'account', key: 'obor', type: 'picklist', label: 'Obor', label_translations: {}, options: [{ code: 'energetika', label: 'Energetika' }, { code: 'it', label: 'IT' }] })).statusCode).toBe(201)
    expect((await field({ entity: 'account', key: 'jednatel', type: 'text', label: 'Jednatel', personal: true })).statusCode).toBe(201)
    expect((await field({ entity: 'deal', key: 'castka_mimo', type: 'money', label: 'Částka' })).statusCode).toBe(201)
    pipeline = (
      await req('POST', '/v1/pipelines', 'admin', {
        name: 'Hlavní',
        stages: [
          { name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10 },
          { name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 20, is_won: true },
          { name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 30, is_lost: true },
        ],
      })
    ).json()
    const account = async (key: string, who: string, owner: string, obor?: string) => {
      const res = await req('POST', '/v1/accounts', who, { name: `Firma ${key}`, owner_id: owner, ...(obor ? { custom: { obor } } : {}) })
      expect(res.statusCode, res.body).toBe(201)
      acc[key] = res.json().id
    }
    await account('a_energie', 'a', A, 'energetika')
    await account('a_it', 'a', A, 'it')
    await account('a_bez', 'a', A)
    await account('b_energie', 'b', B, 'energetika')
    const mkDeal = async (key: string, who: string, owner: string, accountId: string) => {
      const res = await req('POST', '/v1/deals', who, { name: `Obchod ${key}`, account_id: accountId, pipeline_id: pipeline.id, stage_id: pipeline.stages[0]!.id, amount: { amount: '100.00', currency: 'CZK' }, owner_id: owner })
      expect(res.statusCode, res.body).toBe(201)
      deal[key] = res.json().id
    }
    await mkDeal('a1', 'a', A, acc.a_energie!)
    await mkDeal('a2', 'a', A, acc.a_it!)
    await mkDeal('a3', 'a', A, acc.a_bez!)
    await mkDeal('b1', 'b', B, acc.b_energie!)
    // Obchod obchodníka A u firmy, kterou A nevidí. Odkaz mimo rozsah podmínku nesplní nikdy (ADR-187).
    const foreign = await req('POST', '/v1/deals', 'admin', { name: 'Obchod a4', account_id: acc.b_energie, pipeline_id: pipeline.id, stage_id: pipeline.stages[0]!.id, amount: { amount: '100.00', currency: 'CZK' }, owner_id: A })
    expect(foreign.statusCode, foreign.body).toBe(201)
    deal.a4 = foreign.json().id
  })

  afterAll(async () => {
    await t?.close()
  })

  it('katalog nese vlastní pole s popiskem a volbami, typy bez podpory v reportech vynechá', async () => {
    const res = await req('GET', '/v1/reports/catalog', 'a')
    expect(res.statusCode).toBe(200)
    expect(contract.validateSchema('ReportCatalog', res.json())).toEqual([])
    const fields = res.json().entities.find((e: { entity: string }) => e.entity === 'account').fields
    const obor = fields.find((f: { key: string }) => f.key === 'cf_obor')
    expect(obor).toMatchObject({ type: 'enum', values: ['energetika', 'it'], personal: false, groupable: true, custom: { key: 'obor', label: 'Obor', archived: false } })
    expect(fields.find((f: { key: string }) => f.key === 'cf_jednatel')).toMatchObject({ type: 'string', personal: true, groupable: false })
    const dealFields = res.json().entities.find((e: { entity: string }) => e.entity === 'deal').fields
    expect(dealFields.some((f: { key: string }) => f.key === 'cf_castka_mimo')).toBe(false)
  })

  it('obchody firem z oboru přes odkaz, jen firmy v rozsahu dat', async () => {
    const r = await result('a', { entity: 'deal', kind: 'tabular', columns: ['id'], filters: [{ field: 'account_id', ref_field: 'cf_obor', operator: 'eq', value: 'energetika' }] })
    expect(r.rows.map((row) => row.cells[0].id)).toEqual([deal.a1])
    const admin = await result('admin', { entity: 'deal', kind: 'tabular', columns: ['id'], filters: [{ field: 'account_id', ref_field: 'cf_obor', operator: 'eq', value: 'energetika' }] })
    expect(admin.rows.map((row) => row.cells[0].id).sort()).toEqual([deal.a1, deal.b1, deal.a4].sort())
  })

  it('seskupí firmy podle oboru a filtruje vlastní pole přímo', async () => {
    const grouped = await result('a', { entity: 'account', kind: 'summary', groupings: [{ field: 'cf_obor' }], aggregates: [{ function: 'count' }] })
    const counts = Object.fromEntries(grouped.rows.map((row) => [row.cells[0] ?? 'prázdné', row.cells[1]]))
    expect(counts).toEqual({ energetika: 1, it: 1, prázdné: 1 })
    const empty = await result('a', { entity: 'account', kind: 'tabular', columns: ['id'], filters: [{ field: 'cf_obor', operator: 'is_empty' }] })
    expect(empty.rows.map((row) => row.cells[0].id)).toEqual([acc.a_bez])
  })

  it('osobní vlastní pole nejde seskupit ani uložit s filtrem hodnoty', async () => {
    const group = await preview('a', { entity: 'account', kind: 'summary', groupings: [{ field: 'cf_jednatel' }], aggregates: [{ function: 'count' }] })
    expect(group.statusCode).toBe(422)
    const saved = await req('POST', '/v1/reports', 'a', { name: 'Jednatel', visibility: 'private', definition: { entity: 'account', kind: 'tabular', columns: ['id'], filters: [{ field: 'cf_jednatel', operator: 'eq', value: 'Novák' }] } })
    expect(saved.statusCode).toBe(422)
  })
})
