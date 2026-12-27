import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { contract, createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const ADMIN = randomUUID()
const A = randomUUID()
const B = randomUUID()

type Result = { rows: { cells: any[] }[]; total: { cells: any[] } | null }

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
    expect((await field({ entity: 'deal', key: 'stitky', type: 'multi_picklist', label: 'Štítky', options: [{ code: 'x', label: 'X' }, { code: 'y', label: 'Y' }] })).statusCode).toBe(201)
    expect((await field({ entity: 'deal', key: 'popis', type: 'long_text', label: 'Popis' })).statusCode).toBe(201)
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

  it('katalog nese vlastní pole s popiskem a volbami včetně částky, vícenásobného číselníku a dlouhého textu', async () => {
    const res = await req('GET', '/v1/reports/catalog', 'a')
    expect(res.statusCode).toBe(200)
    expect(contract.validateSchema('ReportCatalog', res.json())).toEqual([])
    const fields = res.json().entities.find((e: { entity: string }) => e.entity === 'account').fields
    const obor = fields.find((f: { key: string }) => f.key === 'cf_obor')
    expect(obor).toMatchObject({ type: 'enum', values: ['energetika', 'it'], personal: false, groupable: true, custom: { key: 'obor', label: 'Obor', archived: false } })
    expect(fields.find((f: { key: string }) => f.key === 'cf_jednatel')).toMatchObject({ type: 'string', personal: true, groupable: false })
    const dealFields = res.json().entities.find((e: { entity: string }) => e.entity === 'deal').fields
    // Částka s vlastní měnou, vícenásobný číselník a dlouhý text nejdou seskupit (ADR-206).
    expect(dealFields.find((f: { key: string }) => f.key === 'cf_castka_mimo')).toMatchObject({ type: 'money', groupable: false, aggregations: ['sum', 'avg', 'min', 'max'] })
    expect(dealFields.find((f: { key: string }) => f.key === 'cf_stitky')).toMatchObject({ type: 'multi_enum', values: ['x', 'y'], groupable: false, operators: ['in', 'not_in', 'is_empty', 'is_not_empty'] })
    expect(dealFields.find((f: { key: string }) => f.key === 'cf_popis')).toMatchObject({ type: 'string', groupable: false })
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

  describe('částka s vlastní měnou, vícenásobný číselník a dlouhý text (ADR-206)', () => {
    beforeAll(async () => {
      const set = async (key: string, custom: object) => {
        const current = (await req('GET', `/v1/deals/${deal[key]}`, 'admin')).json()
        const r = await t.app.inject({ method: 'PATCH', url: `/v1/deals/${deal[key]}`, headers: { authorization: auth.admin!, 'if-match': `"${current.version}"` }, payload: { custom } })
        expect(r.statusCode, r.body).toBe(200)
      }
      await set('a1', { castka_mimo: { amount: '100.00', currency: 'EUR' }, stitky: ['x', 'y'], popis: 'Dlouhý popis obchodu s energetikou' })
      await set('a2', { castka_mimo: { amount: '50.00', currency: 'CZK' }, stitky: ['y'] })
      // Kurz EUR 25 CZK. Otevřené obchody se přepočtou posledním dostupným kurzem jako částka obchodu (ADR-177, ADR-186).
      const day = new Date().toISOString().slice(0, 10)
      await t.db.insertInto('fx.lists').values({ list_date: day, number: 1 } as never).execute()
      await t.db.insertInto('fx.rates').values([{ list_date: day, currency: 'EUR', amount: 1, rate: '25.0000' }] as never).execute()
      await t.db.insertInto('fx.days').values([{ day, list_date: day }] as never).execute()
    })

    it('součet částky s vlastní měnou přepočte každou hodnotu zvlášť, sloupec nese měnu hodnoty', async () => {
      const sum = await result('admin', { entity: 'deal', kind: 'summary', aggregates: [{ function: 'sum', field: 'cf_castka_mimo' }, { function: 'sum', field: 'amount' }] })
      expect(sum.total!.cells).toEqual([{ amount: '2550.00', currency: 'CZK' }, { amount: '500.00', currency: 'CZK' }])
      const rows = await result('admin', { entity: 'deal', kind: 'tabular', columns: ['id', 'cf_castka_mimo', 'cf_stitky'], filters: [{ field: 'cf_castka_mimo', operator: 'is_not_empty' }], sort: [{ field: 'cf_castka_mimo', direction: 'desc' }] })
      expect(rows.rows.map((r) => r.cells.slice(1))).toEqual([
        [{ amount: '100.00', currency: 'EUR' }, ['x', 'y']],
        [{ amount: '50.00', currency: 'CZK' }, ['y']],
      ])
      // Filtr částky pracuje s částkou v měně hodnoty.
      const over = await result('admin', { entity: 'deal', kind: 'tabular', columns: ['id'], filters: [{ field: 'cf_castka_mimo', operator: 'gt', value: '60' }] })
      expect(over.rows.map((r) => r.cells[0].id)).toEqual([deal.a1])
    })

    it('vícenásobný číselník: obsahuje aspoň jeden, žádný, prázdný, nejde seskupit', async () => {
      const ids = async (filter: object) => (await result('admin', { entity: 'deal', kind: 'tabular', columns: ['id'], filters: [filter] })).rows.map((r) => r.cells[0].id).sort()
      expect(await ids({ field: 'cf_stitky', operator: 'in', value: ['x'] })).toEqual([deal.a1])
      expect(await ids({ field: 'cf_stitky', operator: 'in', value: ['x', 'y'] })).toEqual([deal.a1, deal.a2].sort())
      expect(await ids({ field: 'cf_stitky', operator: 'not_in', value: ['x'] })).toEqual([deal.a2, deal.a3, deal.a4, deal.b1].sort())
      expect(await ids({ field: 'cf_stitky', operator: 'is_empty' })).toEqual([deal.a3, deal.a4, deal.b1].sort())
      expect((await preview('admin', { entity: 'deal', kind: 'tabular', columns: ['id'], filters: [{ field: 'cf_stitky', operator: 'in', value: ['neni'] }] })).statusCode).toBe(422)
      expect((await preview('admin', { entity: 'deal', kind: 'summary', groupings: [{ field: 'cf_stitky' }], aggregates: [{ function: 'count' }] })).statusCode).toBe(422)
      expect((await preview('admin', { entity: 'deal', kind: 'summary', groupings: [{ field: 'cf_popis' }], aggregates: [{ function: 'count' }] })).statusCode).toBe(422)
      expect(await ids({ field: 'cf_popis', operator: 'contains', value: 'energetik' })).toEqual([deal.a1])
    })
  })
})
