import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { contract, createTestApp, type TestApp } from './helpers.js'
import { convertCents } from '../src/modules/fx/index.js'
import { toCents, fromCents } from '../src/platform/money.js'
import { periodRange } from '../src/modules/reports/evaluate.js'
import { createDb } from '../src/platform/db.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const A = randomUUID()
const B = randomUUID()
const C = randomUUID()
const M = randomUUID()
const ADMIN = randomUUID()
const RO = randomUUID()
const BI = randomUUID()
const SVC = randomUUID()
const LEGAL = randomUUID()

type Def = Record<string, unknown>
type Result = { columns: { key: string; type: string; field: string | null }[]; rows: { cells: any[] }[]; subtotals: { cells: any[] }[]; total: { cells: any[] } | null; truncated: boolean; row_limit: number; currency: any; source: string; row_count: number }

// Reporty nad sémantickou vrstvou (ADR-183 až ADR-186).
describe.skipIf(!DATABASE_URL)('reporty: katalog, definice a vyhodnocení (ADR-183 až ADR-186)', () => {
  let t: TestApp
  const auth: Record<string, string> = {}
  let pipeline: { id: string; stages: { id: string; name: string }[] }
  let team1: string
  let team2: string
  const acc: Record<string, string> = {}
  const deal: Record<string, string> = {}

  const req = (method: string, url: string, who: string, payload?: object, headers: Record<string, string> = {}) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: auth[who]!, ...(method === 'POST' && !url.endsWith('/run') && !url.endsWith('/preview') ? { 'idempotency-key': randomUUID() } : {}), ...headers },
      ...(payload ? { payload } : {}),
    })
  const preview = (who: string, definition: Def, filters?: object[]) => req('POST', '/v1/reports/preview', who, { definition, ...(filters ? { filters } : {}) })
  const result = async (who: string, definition: Def, filters?: object[]): Promise<Result> => {
    const res = await preview(who, definition, filters)
    expect(res.statusCode, res.body).toBe(200)
    expect(contract.validateSchema('ReportResult', res.json())).toEqual([])
    return res.json()
  }
  const stage = (name: string) => pipeline.stages.find((s) => s.name === name)!.id
  const setPolicies = async (values: Record<string, unknown>) => {
    const current = await req('GET', '/v1/settings/policies', 'admin')
    const res = await req('PATCH', '/v1/settings/policies', 'admin', { values, reason: 'test reportů' }, { 'if-match': current.headers.etag as string })
    expect(res.statusCode, res.body).toBe(200)
  }
  const flag = async (key: string, enabled: boolean) => {
    const item = (await req('GET', '/v1/settings/features', 'admin')).json().items.find((i: { key: string }) => i.key === key)
    return req('PUT', `/v1/settings/features/${key}`, 'admin', { enabled, reason: 'test' }, item.version ? { 'if-match': `"${item.version}"` } : {})
  }
  // Součet částek obchodů podle vlastníka, jak ho vidí uživatel.
  const countByOwner = async (who: string) => {
    const r = await result(who, { entity: 'deal', kind: 'summary', groupings: [{ field: 'owner_id' }], aggregates: [{ function: 'count' }] })
    return Object.fromEntries(r.rows.map((row) => [row.cells[0].id, row.cells[1]]))
  }
  const insertDeal = async (key: string, d: { owner: string; account: string; currency: string; amount: string; stage: string; closed_at?: string; actual?: string; created_at?: string; expected?: string; probability?: string; loss?: string }) => {
    const id = randomUUID()
    deal[key] = id
    await t.db
      .insertInto('deals.deals')
      .values({
        id,
        name: `Obchod ${key}`,
        account_id: acc[d.account]!,
        pipeline_id: pipeline.id,
        stage_id: stage(d.stage),
        currency: d.currency,
        amount: d.amount,
        probability: d.probability ?? '0.1',
        forecast_category: 'pipeline',
        owner_id: d.owner,
        closed_at: d.closed_at ?? null,
        actual_amount: d.actual ?? null,
        expected_close_date: d.expected ?? null,
        loss_reason_code: d.loss ?? null,
        created_at: d.created_at ?? '2026-01-15T10:00:00Z',
        updated_at: new Date(),
        version: 1,
      } as never)
      .execute()
    return id
  }

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    const roles: [string, string, string[]][] = [
      ['a', A, ['sales']],
      ['b', B, ['sales']],
      ['c', C, ['sales']],
      ['m', M, ['manager']],
      ['admin', ADMIN, ['admin']],
      ['ro', RO, ['readonly']],
      ['bi', BI, ['bi']],
      ['svc', SVC, ['service']],
      ['legal', LEGAL, ['legal']],
    ]
    for (const [who, id, r] of roles) auth[who] = await t.signIn(id, r as never, { name: `Uživatel ${who}` })
    team1 = (await req('POST', '/v1/org/teams', 'admin', { name: `Tým 1 ${randomUUID()}` })).json().id
    team2 = (await req('POST', '/v1/org/teams', 'admin', { name: `Tým 2 ${randomUUID()}` })).json().id
    for (const [user, team, manager] of [[A, team1, M], [B, team1, M], [M, team1, null], [C, team2, null]] as const) {
      const res = await req('POST', '/v1/org/assignments', 'admin', { user_id: user, team_id: team, ...(manager ? { manager_id: manager } : {}), valid_from: '2020-01-01', reason: 'nástup' })
      expect(res.statusCode, res.body).toBe(201)
    }
    pipeline = (
      await req('POST', '/v1/pipelines', 'admin', {
        name: `Reporty ${randomUUID()}`,
        stages: [
          { name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10 },
          { name: 'Nabídka', probability: 0.5, forecast_category: 'best_case', order: 20 },
          { name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 30, is_won: true },
          { name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 40, is_lost: true },
        ],
      })
    ).json()
    for (const [key, owner, name] of [['a', 'a', 'Alfa'], ['b', 'b', 'Beta'], ['c', 'c', 'Gama']] as const) {
      const res = await req('POST', '/v1/accounts', owner, { name, owner_id: { a: A, b: B, c: C }[owner] })
      expect(res.statusCode, res.body).toBe(201)
      acc[key] = res.json().id
    }
    await setPolicies({ allowed_currencies: ['CZK', 'EUR'] })
    await insertDeal('d1', { owner: A, account: 'a', currency: 'CZK', amount: '1000.00', stage: 'Kvalifikace', created_at: '2026-01-15T10:00:00Z', expected: '2026-03-01', probability: '0.1' })
    await insertDeal('d2', { owner: A, account: 'a', currency: 'EUR', amount: '100.00', stage: 'Vyhráno', closed_at: '2026-02-10', actual: '100.00', created_at: '2026-01-20T10:00:00Z', probability: '1' })
    await insertDeal('d3', { owner: B, account: 'b', currency: 'CZK', amount: '3000.00', stage: 'Nabídka', created_at: '2026-02-01T23:30:00Z', probability: '0.5' })
    await insertDeal('d4', { owner: C, account: 'c', currency: 'CZK', amount: '5000.00', stage: 'Prohráno', closed_at: '2026-02-20', loss: 'price', created_at: '2026-02-03T10:00:00Z', probability: '0' })
    await insertDeal('d5', { owner: C, account: 'a', currency: 'CZK', amount: '7000.00', stage: 'Kvalifikace', created_at: '2026-03-03T10:00:00Z', probability: '0.1' })
    await insertDeal('d6', { owner: A, account: 'a', currency: 'EUR', amount: '10.00', stage: 'Kvalifikace', created_at: '2026-03-05T10:00:00Z', probability: '0.1' })
    // Kurz EUR 25 CZK potvrzený k 10. 2. 2026. Dnešek je po posledním potvrzeném dni, otevřené obchody dostanou předběžný kurz.
    await t.db.insertInto('fx.lists').values({ list_date: '2026-02-10', number: 29 } as never).execute()
    await t.db.insertInto('fx.rates').values([{ list_date: '2026-02-10', currency: 'EUR', amount: 1, rate: '25.0000' }, { list_date: '2026-02-10', currency: 'PLN', amount: 1, rate: '5.8000' }] as never).execute()
    await t.db.insertInto('fx.days').values([{ day: '2026-02-10', list_date: '2026-02-10' }, { day: '2026-02-11', list_date: '2026-02-10' }] as never).execute()
  })
  afterAll(async () => {
    await t?.close()
  })

  describe('katalog a oprávnění', () => {
    it('výchozí role: čtení má každá role kromě legal, náhled a uložení i bi, sdílení admin a manager, nic není citlivé', () => {
      expect(contract.permissions.get('crm:reports:read')).toEqual({ roles: ['admin', 'manager', 'sales', 'service', 'readonly', 'bi'], sensitive: false })
      expect(contract.permissions.get('crm:reports:write')).toEqual({ roles: ['admin', 'manager', 'sales', 'service', 'bi'], sensitive: false })
      expect(contract.permissions.get('crm:reports:share')).toEqual({ roles: ['admin', 'manager'], sensitive: false })
      expect(contract.operations.get('runReport')!.quotaCost).toBe(5)
      expect(contract.operations.get('previewReport')!.quotaCost).toBe(5)
      expect(contract.operations.get('runReport')!.parameters.some((p) => p.name === 'Idempotency-Key')).toBe(false)
    })

    it('katalog ukáže jen entity a pole, ke kterým má uživatel oprávnění, s operátory podle typu', async () => {
      const sales = (await req('GET', '/v1/reports/catalog', 'a')).json()
      expect(contract.validateSchema('ReportCatalog', sales)).toEqual([])
      expect(sales.entities.map((e: { entity: string }) => e.entity)).toEqual(['account', 'contact', 'lead', 'deal', 'activity', 'task'])
      expect(sales.time_zone).toBe('Europe/Prague')
      expect(sales.limits).toEqual({ max_rows: 5000, statement_timeout_ms: 10000 })
      const dealFields = sales.entities.find((e: { entity: string }) => e.entity === 'deal').fields
      const amount = dealFields.find((f: { key: string }) => f.key === 'amount')
      expect(amount).toMatchObject({ type: 'money', personal: false, groupable: false, aggregations: ['sum', 'avg', 'min', 'max'] })
      expect(dealFields.find((f: { key: string }) => f.key === 'created_at').periods).toEqual(['day', 'week', 'month', 'quarter', 'year'])
      expect(dealFields.find((f: { key: string }) => f.key === 'owner_id').operators).toContain('is_current_user')
      const contactFields = sales.entities.find((e: { entity: string }) => e.entity === 'contact').fields
      expect(contactFields.find((f: { key: string }) => f.key === 'last_name')).toMatchObject({ personal: true, groupable: false })
      // Služba nemá crm:leads:read a readonly crm:tasks:read nemá jen bi.
      const svc = (await req('GET', '/v1/reports/catalog', 'svc')).json()
      expect(svc.entities.map((e: { entity: string }) => e.entity)).toEqual(['account', 'contact', 'deal', 'activity', 'task'])
      const bi = (await req('GET', '/v1/reports/catalog', 'bi')).json()
      expect(bi.entities.map((e: { entity: string }) => e.entity)).toEqual(['account', 'contact', 'lead', 'deal', 'activity'])
      expect((await req('GET', '/v1/reports/catalog', 'legal')).statusCode).toBe(403)
    })

    it('entita nebo pole bez oprávnění vrací 403 a odmítnutí jde do auditu, readonly nesmí náhled', async () => {
      const res = await preview('svc', { entity: 'lead', kind: 'summary', aggregates: [{ function: 'count' }] })
      expect(res.statusCode).toBe(403)
      const denied = await t.db.selectFrom('platform.audit_events').selectAll().where('actor_id', '=', SVC).where('action', '=', 'permission.denied').execute()
      expect(denied.map((d) => d.changed_fields)).toContainEqual(['crm:leads:read'])
      expect((await preview('ro', { entity: 'deal', kind: 'summary', aggregates: [{ function: 'count' }] })).statusCode).toBe(403)
      expect((await preview('legal', { entity: 'deal', kind: 'summary', aggregates: [{ function: 'count' }] })).statusCode).toBe(403)
    })
  })

  describe('rozsah dat v dotazu (ADR-104, ADR-185)', () => {
    it('každá role z ADR-104 vidí v počtech jen svůj rozsah, ani seskupení podle vlastníka nic neprozradí', async () => {
      expect(await countByOwner('a')).toEqual({ [A]: 3 })
      expect(await countByOwner('b')).toEqual({ [B]: 1 })
      expect(await countByOwner('c')).toEqual({ [C]: 2 })
      expect(await countByOwner('m')).toEqual({ [A]: 3, [B]: 1 })
      for (const who of ['admin', 'svc', 'ro', 'bi']) {
        if (who === 'ro') continue
        expect(await countByOwner(who)).toEqual({ [A]: 3, [B]: 1, [C]: 2 })
      }
    })

    it('seskupení podle firmy nezapočte cizí obchod u vlastní firmy a celkový součet je jen v rozsahu', async () => {
      const r = await result('a', { entity: 'deal', kind: 'summary', groupings: [{ field: 'account_id' }], aggregates: [{ function: 'count' }, { function: 'sum', field: 'amount' }] })
      expect(r.rows).toHaveLength(1)
      expect(r.rows[0]!.cells[0]).toMatchObject({ id: acc.a, label: 'Alfa' })
      expect(r.rows[0]!.cells[1]).toBe(3)
      expect(r.total!.cells).toEqual([null, 3, { amount: '3750.00', currency: 'CZK' }])
      // Admin vidí u firmy Alfa i obchod d5 vlastníka C.
      const all = await result('admin', { entity: 'deal', kind: 'summary', groupings: [{ field: 'account_id' }], aggregates: [{ function: 'count' }] })
      expect(all.rows.find((row) => row.cells[0].id === acc.a)!.cells[1]).toBe(4)
    })

    it('tabulka i dodatečný filtr spuštění zůstávají v rozsahu, ani filtr na cizího vlastníka nic nevrátí', async () => {
      const r = await result('a', { entity: 'deal', kind: 'tabular', columns: ['name', 'owner_id'] }, [{ field: 'owner_id', operator: 'eq', value: C }])
      expect(r.rows).toEqual([])
      const own = await result('a', { entity: 'deal', kind: 'tabular', columns: ['name'], sort: [{ field: 'name', direction: 'asc' }] })
      expect(own.rows.map((row) => row.cells[0])).toEqual(['Obchod d1', 'Obchod d2', 'Obchod d6'])
    })

    it('popisek firmy obchodu je kontext (ADR-113), popisek firmy aktivity mimo rozsah je skrytý', async () => {
      const r = await result('c', { entity: 'deal', kind: 'tabular', columns: ['name', 'account_id'], sort: [{ field: 'name', direction: 'asc' }] })
      expect(r.rows.find((row) => row.cells[0] === 'Obchod d5')!.cells[1]).toMatchObject({ id: acc.a, label: 'Alfa' })
      await t.db.insertInto('activities.activities').values({ id: randomUUID(), kind: 'call', occurred_at: '2026-03-10T10:00:00Z', account_id: acc.a, actor_id: C, source_system: 'crm' } as never).execute()
      const acts = await result('c', { entity: 'activity', kind: 'summary', groupings: [{ field: 'account_id' }], aggregates: [{ function: 'count' }] })
      expect(acts.rows[0]!.cells[0]).toEqual({ id: acc.a, label: null, restricted: true })
    })

    it('lead bez vlastníka je v rozsahu obchodníka, cizí lead ne', async () => {
      await t.db.insertInto('leads.leads').values([
        { id: randomUUID(), last_name: 'Volný', source: 'web', status: 'new', owner_id: null, first_response_due_at: new Date(), version: 1 },
        { id: randomUUID(), last_name: 'Cizí', source: 'web', status: 'new', owner_id: C, first_response_due_at: new Date(), version: 1 },
        { id: randomUUID(), last_name: 'Vlastní', source: 'manual', status: 'contacted', owner_id: A, first_response_due_at: new Date(), version: 1 },
      ] as never).execute()
      const r = await result('a', { entity: 'lead', kind: 'summary', groupings: [{ field: 'source' }], aggregates: [{ function: 'count' }] })
      expect(r.rows.map((row) => row.cells)).toEqual([['manual', 1], ['web', 1]])
    })

    it('úkoly: řešitel v rozsahu nebo vlastní založený úkol', async () => {
      await t.db.insertInto('tasks.tasks').values([
        { id: randomUUID(), title: 'Můj', due_at: new Date(), status: 'open', assignee_id: A, created_by: A, version: 1 },
        { id: randomUUID(), title: 'Pro C ode mě', due_at: new Date(), status: 'open', assignee_id: C, created_by: A, version: 1 },
        { id: randomUUID(), title: 'Cizí', due_at: new Date(), status: 'done', assignee_id: C, created_by: C, version: 1 },
      ] as never).execute()
      const r = await result('a', { entity: 'task', kind: 'summary', groupings: [{ field: 'assignee_id' }], aggregates: [{ function: 'count' }] })
      expect(Object.fromEntries(r.rows.map((row) => [row.cells[0].id, row.cells[1]]))).toEqual({ [A]: 1, [C]: 1 })
    })

    it('aktivity: manažer nespočítá e-maily podřízených z týmu s vypnutým náhledem metadat (ADR-42)', async () => {
      await t.db.insertInto('activities.activities').values([
        { id: randomUUID(), kind: 'email', occurred_at: '2026-03-11T10:00:00Z', account_id: acc.a, actor_id: A, source_system: 'mail_m365' },
        { id: randomUUID(), kind: 'call', occurred_at: '2026-03-11T11:00:00Z', account_id: acc.a, actor_id: A, source_system: 'crm' },
      ] as never).execute()
      const kinds = async (who: string) => Object.fromEntries((await result(who, { entity: 'activity', kind: 'summary', groupings: [{ field: 'kind' }], aggregates: [{ function: 'count' }] }, [{ field: 'actor_id', operator: 'eq', value: A }])).rows.map((r) => [r.cells[0], r.cells[1]]))
      expect(await kinds('m')).toEqual({ call: 1 })
      expect(await kinds('a')).toEqual({ call: 1, email: 1 })
    })

    it('výjimka řešitele podprocesu se do reportů nepropisuje (ADR-99): legal reporty nemá a operace nemají x-scope-exception', () => {
      for (const id of ['runReport', 'previewReport', 'getReportCatalog']) expect(contract.operations.get(id)!.scopeException).toBe(false)
    })
  })

  describe('operátory, agregace a seskupení', () => {
    const names = async (filters: object[], who = 'admin') =>
      (await result(who, { entity: 'deal', kind: 'tabular', columns: ['name'], filters, sort: [{ field: 'name', direction: 'asc' }] })).rows.map((r) => r.cells[0])

    it('každý operátor podle typu pole', async () => {
      expect(await names([{ field: 'currency', operator: 'eq', value: 'EUR' }])).toEqual(['Obchod d2', 'Obchod d6'])
      expect(await names([{ field: 'name', operator: 'eq', value: 'obchod D1' }])).toEqual(['Obchod d1'])
      expect(await names([{ field: 'status', operator: 'ne', value: 'open' }])).toEqual(['Obchod d2', 'Obchod d4'])
      expect(await names([{ field: 'status', operator: 'in', value: ['won', 'lost'] }])).toEqual(['Obchod d2', 'Obchod d4'])
      expect(await names([{ field: 'status', operator: 'not_in', value: ['open'] }])).toEqual(['Obchod d2', 'Obchod d4'])
      expect(await names([{ field: 'amount', operator: 'gt', value: '5000' }])).toEqual(['Obchod d5'])
      expect(await names([{ field: 'amount', operator: 'gte', value: 5000 }])).toEqual(['Obchod d4', 'Obchod d5'])
      expect(await names([{ field: 'amount', operator: 'lt', value: '100' }])).toEqual(['Obchod d6'])
      expect(await names([{ field: 'amount', operator: 'lte', value: '100.00' }])).toEqual(['Obchod d2', 'Obchod d6'])
      expect(await names([{ field: 'amount', operator: 'between', value: ['1000', '3000'] }])).toEqual(['Obchod d1', 'Obchod d3'])
      expect(await names([{ field: 'name', operator: 'contains', value: 'BCHOD D3' }])).toEqual(['Obchod d3'])
      expect(await names([{ field: 'name', operator: 'starts_with', value: 'öbchod d4' }])).toEqual(['Obchod d4'])
      expect(await names([{ field: 'closed_at', operator: 'is_empty' }])).toEqual(['Obchod d1', 'Obchod d3', 'Obchod d5', 'Obchod d6'])
      expect(await names([{ field: 'closed_at', operator: 'is_not_empty' }])).toEqual(['Obchod d2', 'Obchod d4'])
      expect(await names([{ field: 'owner_id', operator: 'is_current_user' }], 'c')).toEqual(['Obchod d4', 'Obchod d5'])
      expect(await names([{ field: 'owner_id', operator: 'in_team', value: team1 }])).toEqual(['Obchod d1', 'Obchod d2', 'Obchod d3', 'Obchod d6'])
      expect(await names([{ field: 'owner_id', operator: 'in_team', value: team2 }])).toEqual(['Obchod d4', 'Obchod d5'])
      expect(await names([{ field: 'closed_at', operator: 'between', value: ['2026-02-01', '2026-02-15'] }])).toEqual(['Obchod d2'])
      expect(await names([{ field: 'created_at', operator: 'gte', value: '2026-03-01T00:00:00+01:00' }])).toEqual(['Obchod d5', 'Obchod d6'])
      expect(await names([{ field: 'on_hold', operator: 'eq', value: false }])).toHaveLength(6)
      expect(await names([{ field: 'loss_reason_code', operator: 'eq', value: 'price' }])).toEqual(['Obchod d4'])
      expect(await names([{ field: 'stage_id', operator: 'eq', value: stage('Nabídka') }])).toEqual(['Obchod d3'])
      // Relativní období: obchod vytvořený dnes je v aktuálním měsíci i roce.
      const today = await insertDeal('today', { owner: B, account: 'b', currency: 'CZK', amount: '1.00', stage: 'Kvalifikace', created_at: new Date().toISOString() })
      try {
        expect(await names([{ field: 'created_at', operator: 'in_period', value: { unit: 'day', offset: 0 } }])).toEqual(['Obchod today'])
        expect(await names([{ field: 'created_at', operator: 'in_period', value: { unit: 'week', offset: 0 } }])).toEqual(['Obchod today'])
        expect(await names([{ field: 'created_at', operator: 'in_period', value: { unit: 'day', offset: -1 } }])).toEqual([])
        expect(await names([{ field: 'expected_close_date', operator: 'in_period', value: { unit: 'month', offset: -((new Date().getUTCFullYear() - 2026) * 12 + new Date().getUTCMonth() - 2) } }])).toEqual(['Obchod d1'])
      } finally {
        await t.db.deleteFrom('deals.deals').where('id', '=', today).execute()
      }
    })

    it('operátor mimo typ, chybějící nebo navíc hodnota a neplatná hodnota vrací 422 s cestou pole', async () => {
      const bad = async (filter: object) => {
        const res = await preview('admin', { entity: 'deal', kind: 'tabular', columns: ['name'], filters: [filter] })
        expect(res.statusCode, JSON.stringify(filter)).toBe(422)
        return res.json().errors[0].field
      }
      expect(await bad({ field: 'amount', operator: 'contains', value: '1' })).toBe('definition.filters.0.operator')
      expect(await bad({ field: 'amount', operator: 'gt' })).toBe('definition.filters.0.value')
      expect(await bad({ field: 'closed_at', operator: 'is_empty', value: '2026-01-01' })).toBe('definition.filters.0.value')
      expect(await bad({ field: 'status', operator: 'eq', value: 'pending' })).toBe('definition.filters.0.value')
      expect(await bad({ field: 'closed_at', operator: 'eq', value: '2026-02-30' })).toBe('definition.filters.0.value')
      expect(await bad({ field: 'owner_id', operator: 'eq', value: 'neni-uuid' })).toBe('definition.filters.0.value')
      expect(await bad({ field: 'amount', operator: 'between', value: ['10', '1'] })).toBe('definition.filters.0.value')
      expect(await bad({ field: 'neni', operator: 'eq', value: 'x' })).toBe('definition.filters.0.field')
    })

    it('agregace počet, součet, průměr, minimum a maximum nad číslem, penězi, datem a okamžikem', async () => {
      const r = await result('admin', {
        entity: 'deal',
        kind: 'summary',
        filters: [{ field: 'currency', operator: 'eq', value: 'CZK' }],
        aggregates: [
          { function: 'count' },
          { function: 'sum', field: 'amount' },
          { function: 'avg', field: 'amount' },
          { function: 'min', field: 'amount' },
          { function: 'max', field: 'amount' },
          { function: 'avg', field: 'probability' },
          { function: 'sum', field: 'probability' },
          { function: 'min', field: 'closed_at' },
          { function: 'max', field: 'created_at' },
          { function: 'max', field: 'reopened_count' },
        ],
      })
      expect(r.rows).toEqual([])
      expect(r.total!.cells).toEqual([
        4,
        { amount: '16000.00', currency: 'CZK' },
        { amount: '4000.00', currency: 'CZK' },
        { amount: '1000.00', currency: 'CZK' },
        { amount: '7000.00', currency: 'CZK' },
        '0.175',
        '0.7',
        '2026-02-20',
        '2026-03-03T10:00:00.000Z',
        '0',
      ])
      expect(r.currency).toMatchObject({ target: 'CZK', converted: false, provisional: false })
      const bad = await preview('admin', { entity: 'deal', kind: 'summary', aggregates: [{ function: 'sum', field: 'closed_at' }] })
      expect([bad.statusCode, bad.json().errors[0].field]).toEqual([422, 'definition.aggregates.0.function'])
      expect((await preview('admin', { entity: 'deal', kind: 'summary', aggregates: [{ function: 'count', field: 'amount' }] })).statusCode).toBe(422)
      expect((await preview('admin', { entity: 'deal', kind: 'summary', aggregates: [{ function: 'sum' }] })).statusCode).toBe(422)
    })

    it('dvě úrovně seskupení s obdobím v pásmu firmy, mezisoučty, celkový součet a řazení podle agregace', async () => {
      const r = await result('admin', {
        entity: 'deal',
        kind: 'summary',
        groupings: [{ field: 'created_at', period: 'month' }, { field: 'status' }],
        aggregates: [{ function: 'count' }, { function: 'sum', field: 'amount' }],
        filters: [{ field: 'currency', operator: 'eq', value: 'CZK' }],
      })
      expect(r.columns.map((c) => [c.key, c.type])).toEqual([['group_1', 'period'], ['group_2', 'enum'], ['agg_1', 'count'], ['agg_2', 'money']])
      // d3 vznikl 1. 2. 2026 ve 23:30 UTC, tedy 2. 2. v Praze. Měsíc se počítá v pásmu firmy.
      expect(r.rows.map((row) => [row.cells[0], row.cells[1], row.cells[2]])).toEqual([
        ['2026-01-01', 'open', 1],
        ['2026-02-01', 'lost', 1],
        ['2026-02-01', 'open', 1],
        ['2026-03-01', 'open', 1],
      ])
      expect(r.subtotals.map((s) => [s.cells[0], s.cells[1], s.cells[2], s.cells[3].amount])).toEqual([
        ['2026-01-01', null, 1, '1000.00'],
        ['2026-02-01', null, 2, '8000.00'],
        ['2026-03-01', null, 1, '7000.00'],
      ])
      expect(r.total!.cells.slice(0, 3)).toEqual([null, null, 4])
      const sorted = await result('admin', { entity: 'deal', kind: 'summary', groupings: [{ field: 'owner_id' }], aggregates: [{ function: 'count' }], sort: [{ aggregate: 0, direction: 'desc' }] })
      expect(sorted.rows.map((row) => row.cells[1])).toEqual([3, 2, 1])
      expect(sorted.rows[0]!.cells[0]).toMatchObject({ id: A, label: 'Uživatel a' })
      // Hodnota mimo hranici dne: týden začíná pondělím.
      expect(periodRange('2026-12-25', 'week', 0)).toEqual({ from: '2026-12-21', to: '2026-12-28' })
      expect(periodRange('2026-12-25', 'quarter', -1)).toEqual({ from: '2026-07-01', to: '2026-10-01' })
      expect(periodRange('2026-01-15', 'month', -1)).toEqual({ from: '2025-12-01', to: '2026-01-01' })
    })

    it('neplatné seskupení a řazení vrací 422', async () => {
      const field = async (def: Def) => (await preview('admin', def)).json().errors?.[0]?.field
      expect(await field({ entity: 'deal', kind: 'summary', groupings: [{ field: 'created_at' }], aggregates: [{ function: 'count' }] })).toBe('definition.groupings.0.period')
      expect(await field({ entity: 'deal', kind: 'summary', groupings: [{ field: 'status', period: 'month' }], aggregates: [{ function: 'count' }] })).toBe('definition.groupings.0.period')
      expect(await field({ entity: 'deal', kind: 'summary', groupings: [{ field: 'amount' }], aggregates: [{ function: 'count' }] })).toBe('definition.groupings.0.field')
      expect(await field({ entity: 'contact', kind: 'summary', groupings: [{ field: 'last_name' }], aggregates: [{ function: 'count' }] })).toBe('definition.groupings.0.field')
      expect(await field({ entity: 'deal', kind: 'summary', groupings: [{ field: 'status' }], aggregates: [{ function: 'count' }], sort: [{ field: 'name', direction: 'asc' }] })).toBe('definition.sort.0.field')
      expect(await field({ entity: 'deal', kind: 'summary', aggregates: [{ function: 'count' }], sort: [{ aggregate: 3, direction: 'asc' }] })).toBe('definition.sort.0.aggregate')
      expect(await field({ entity: 'deal', kind: 'tabular', columns: [] })).toBe('definition.columns')
      expect(await field({ entity: 'deal', kind: 'summary', columns: ['name'], aggregates: [{ function: 'count' }] })).toBe('definition.columns')
      expect(await field({ entity: 'deal', kind: 'summary' })).toBe('definition.aggregates')
    })
  })

  describe('přepočet měn (ADR-177, ADR-186)', () => {
    it('částka v jiné měně se přepočte kurzem k datu uzavření, otevřený obchod posledním kurzem jako předběžný', async () => {
      const r = await result('a', { entity: 'deal', kind: 'summary', groupings: [{ field: 'currency' }], aggregates: [{ function: 'sum', field: 'amount' }, { function: 'sum', field: 'actual_amount' }] })
      expect(r.rows.map((row) => [row.cells[0], row.cells[1], row.cells[2]])).toEqual([
        ['CZK', { amount: '1000.00', currency: 'CZK' }, null],
        ['EUR', { amount: '2750.00', currency: 'CZK' }, { amount: '2500.00', currency: 'CZK' }],
      ])
      expect(r.currency).toEqual({ mode: 'legal_entity', target: 'CZK', converted: true, provisional: true, rate_date_from: '2026-02-10', rate_date_to: '2026-02-10' })
    })

    it('mód group přepočte do group_currency a SQL zaokrouhluje stejně jako convertCents', async () => {
      await setPolicies({ group_currency: 'EUR' })
      const r = await result('a', { entity: 'deal', kind: 'summary', aggregates: [{ function: 'sum', field: 'amount' }], currency_mode: 'group' })
      expect(r.total!.cells[0]).toEqual({ amount: '150.00', currency: 'EUR' })
      await setPolicies({ group_currency: 'CZK' })
      // Hraniční částky: zaokrouhlení poloviny od nuly na setiny v SQL i v JS.
      for (const amount of ['0.01', '0.02', '123.45', '999999.99', '33.33']) {
        await t.db.updateTable('deals.deals').set({ amount, currency: 'PLN' } as never).where('id', '=', deal.d6!).execute()
        const conv = await result('a', { entity: 'deal', kind: 'summary', filters: [{ field: 'currency', operator: 'eq', value: 'PLN' }], aggregates: [{ function: 'sum', field: 'amount' }], currency_mode: 'group' })
        const js = fromCents(convertCents(toCents(amount), { amount: 1, rate: '5.8' }, { amount: 1, rate: '1' }))
        expect(conv.total!.cells[0]).toEqual({ amount: js, currency: 'CZK' })
      }
      await t.db.updateTable('deals.deals').set({ amount: '10.00', currency: 'EUR' } as never).where('id', '=', deal.d6!).execute()
    })

    it('chybějící kurz k datu uzavření vrací 409 exchange-rate-missing a audit failed, starší kurz se nedosazuje', async () => {
      const id = await insertDeal('hole', { owner: C, account: 'c', currency: 'EUR', amount: '5.00', stage: 'Vyhráno', closed_at: '2026-01-05', actual: '5.00' })
      try {
      const res = await preview('c', { entity: 'deal', kind: 'summary', aggregates: [{ function: 'sum', field: 'amount' }] })
      expect(res.statusCode).toBe(409)
      expect(res.json().type).toBe('https://crm.example.cz/problems/exchange-rate-missing')
      expect(res.json().detail).toContain('2026-01-05')
      const audit = await t.db.selectFrom('platform.audit_events').selectAll().where('actor_id', '=', C).where('action', '=', 'report.run').orderBy('occurred_at', 'desc').executeTakeFirstOrThrow()
      expect(audit.outcome).toBe('failed')
      // Počet bez peněz kurz nepotřebuje.
      expect((await preview('c', { entity: 'deal', kind: 'summary', aggregates: [{ function: 'count' }] })).statusCode).toBe(200)
      } finally {
        await t.db.deleteFrom('deals.deals').where('id', '=', id).execute()
      }
    })
  })

  describe('osobní údaje a výmaz (ADR-186)', () => {
    it('anonymizovaný kontakt zůstává v počtech, report ukáže značku a popisek nese anonymized', async () => {
      const contact = (await req('POST', '/v1/contacts', 'a', { first_name: 'Jana', last_name: 'Nováková', email: 'jana@example.cz', owner_id: A, account_id: acc.a })).json()
      await t.db.insertInto('activities.activities').values({ id: randomUUID(), kind: 'meeting', occurred_at: '2026-03-12T10:00:00Z', contact_id: contact.id, actor_id: A, source_system: 'crm' } as never).execute()
      const before = await result('a', { entity: 'activity', kind: 'summary', groupings: [{ field: 'contact_id' }], aggregates: [{ function: 'count' }], filters: [{ field: 'contact_id', operator: 'is_not_empty' }] })
      expect(before.rows[0]!.cells[0]).toEqual({ id: contact.id, label: 'Jana Nováková' })
      await t.db.updateTable('core.contacts').set({ first_name: null, last_name: 'anonymized', email: null, phone: null, anonymized_at: new Date() } as never).where('id', '=', contact.id).execute()
      const after = await result('a', { entity: 'activity', kind: 'summary', groupings: [{ field: 'contact_id' }], aggregates: [{ function: 'count' }], filters: [{ field: 'contact_id', operator: 'is_not_empty' }] })
      expect(after.rows[0]!.cells).toEqual([{ id: contact.id, label: null, anonymized: true }, 1])
      const contacts = await result('a', { entity: 'contact', kind: 'tabular', columns: ['last_name', 'email', 'anonymized'] })
      expect(contacts.rows.map((r) => r.cells)).toContainEqual(['anonymized', null, true])
      expect(contacts.columns.map((c) => (c as { personal?: boolean }).personal)).toEqual([true, true, false])
      const counts = await result('a', { entity: 'contact', kind: 'summary', groupings: [{ field: 'anonymized' }], aggregates: [{ function: 'count' }] })
      expect(counts.rows.map((r) => r.cells)).toEqual([[true, 1]])
    })

    it('náhled smí filtrovat osobní údaj podle hodnoty, uložená definice ne', async () => {
      const def = { entity: 'contact', kind: 'tabular', columns: ['last_name'], filters: [{ field: 'last_name', operator: 'starts_with', value: 'Nov' }] }
      expect((await preview('a', def)).statusCode).toBe(200)
      const saved = await req('POST', '/v1/reports', 'a', { name: 'Noví', visibility: 'private', definition: def })
      expect([saved.statusCode, saved.json().errors?.[0]?.field]).toEqual([422, 'definition.filters.0.value'])
      const empty = await req('POST', '/v1/reports', 'a', { name: 'Bez e-mailu', visibility: 'private', definition: { ...def, filters: [{ field: 'email', operator: 'is_empty' }] } })
      expect(empty.statusCode).toBe(201)
    })
  })

  describe('uložené reporty a viditelnost (ADR-184)', () => {
    const definition = { entity: 'deal', kind: 'summary', groupings: [{ field: 'owner_id' }], aggregates: [{ function: 'count' }] }

    it('soukromý report vidí a mění jen autor, If-Match hlídá verzi, archivovaný nejde spustit', async () => {
      const created = await req('POST', '/v1/reports', 'a', { name: 'Moje obchody', name_translations: { 'cs-CZ': 'Moje obchody' }, visibility: 'private', definition })
      expect(created.statusCode, created.body).toBe(201)
      const r = created.json()
      expect(contract.validateSchema('Report', r)).toEqual([])
      expect((await req('GET', `/v1/reports/${r.id}`, 'b')).statusCode).toBe(404)
      expect((await req('GET', `/v1/reports/${r.id}`, 'admin')).statusCode).toBe(404)
      expect((await req('GET', '/v1/reports', 'a')).json().items.map((x: { id: string }) => x.id)).toContain(r.id)
      expect((await req('PATCH', `/v1/reports/${r.id}`, 'a', { name: 'X' })).statusCode).toBe(422)
      expect((await req('PATCH', `/v1/reports/${r.id}`, 'a', { name: 'X' }, { 'if-match': '"2"' })).statusCode).toBe(412)
      const renamed = await req('PATCH', `/v1/reports/${r.id}`, 'a', { name: 'Moje', definition: { ...definition, aggregates: [{ function: 'count' }, { function: 'sum', field: 'amount' }] } }, { 'if-match': '"1"' })
      expect([renamed.statusCode, renamed.json().version]).toEqual([200, 2])
      expect((await req('PATCH', `/v1/reports/${r.id}`, 'a', { definition: { ...definition, entity: 'lead' } }, { 'if-match': '"2"' })).statusCode).toBe(422)
      const run = await req('POST', `/v1/reports/${r.id}/run`, 'a')
      expect(run.statusCode, run.body).toBe(200)
      expect(run.headers['cache-control']).toBe('no-store')
      expect(run.json().rows[0].cells[2]).toEqual({ amount: '3750.00', currency: 'CZK' })
      expect((await req('POST', `/v1/reports/${r.id}/archive`, 'a', undefined, { 'if-match': '"2"' })).statusCode).toBe(200)
      expect((await req('POST', `/v1/reports/${r.id}/run`, 'a')).statusCode).toBe(409)
      expect((await req('GET', '/v1/reports', 'a')).json().items.map((x: { id: string }) => x.id)).not.toContain(r.id)
    })

    it('report týmu sdílí jen držitel crm:reports:share s vlastním týmem, každý ho spustí ve svém rozsahu dat', async () => {
      expect((await req('POST', '/v1/reports', 'a', { name: 'Tým', visibility: 'team', team_id: team1, definition })).statusCode).toBe(403)
      expect((await req('POST', '/v1/reports', 'm', { name: 'Tým 2', visibility: 'team', team_id: team2, definition })).statusCode).toBe(422)
      expect((await req('POST', '/v1/reports', 'm', { name: 'Bez týmu', visibility: 'team', definition })).statusCode).toBe(422)
      expect((await req('POST', '/v1/reports', 'm', { name: 'Soukromý s týmem', visibility: 'private', team_id: team1, definition })).statusCode).toBe(422)
      const shared = (await req('POST', '/v1/reports', 'm', { name: 'Obchody týmu', visibility: 'team', team_id: team1, definition })).json()
      expect((await req('GET', '/v1/reports', 'b')).json().items.map((x: { id: string }) => x.id)).toContain(shared.id)
      expect((await req('GET', `/v1/reports/${shared.id}`, 'c')).statusCode).toBe(404)
      // Manažer vidí tým, obchodník jen sebe, i když report vytvořil manažer.
      const byM = (await req('POST', `/v1/reports/${shared.id}/run`, 'm')).json()
      const byA = (await req('POST', `/v1/reports/${shared.id}/run`, 'a')).json()
      expect(byM.rows).toHaveLength(2)
      expect(byA.rows.map((r: { cells: { id: string }[] }) => r.cells[0]!.id)).toEqual([A])
      expect((await req('PATCH', `/v1/reports/${shared.id}`, 'b', { name: 'Cizí' }, { 'if-match': '"1"' })).statusCode).toBe(403)
      // Dodatečný filtr spuštění pro dashboard.
      const filtered = (await req('POST', `/v1/reports/${shared.id}/run`, 'm', { filters: [{ field: 'owner_id', operator: 'eq', value: B }] })).json()
      expect(filtered.rows.map((r: { cells: { id: string }[] }) => r.cells[0]!.id)).toEqual([B])
      const changes = await t.db.selectFrom('platform.audit_events').select('action').where('entity_id', '=', shared.id).execute()
      expect(changes.map((c) => c.action)).toContain('report.created')
    })

    it('report firmy zakládá a mění jen správce a vidí ho každý s crm:reports:read', async () => {
      expect((await req('POST', '/v1/reports', 'm', { name: 'Firma', visibility: 'company', definition })).statusCode).toBe(403)
      const company = (await req('POST', '/v1/reports', 'admin', { name: 'Pipeline firmy', visibility: 'company', definition })).json()
      for (const who of ['a', 'c', 'ro', 'bi']) expect((await req('GET', `/v1/reports/${company.id}`, who)).statusCode).toBe(200)
      expect((await req('GET', '/v1/reports?visibility=company', 'ro')).json().items.map((x: { id: string }) => x.id)).toContain(company.id)
      expect((await req('PATCH', `/v1/reports/${company.id}`, 'm', { name: 'X' }, { 'if-match': '"1"' })).statusCode).toBe(403)
      // readonly spustí report firmy ve svém rozsahu (vše), ale neuloží vlastní.
      expect((await req('POST', `/v1/reports/${company.id}/run`, 'ro')).json().rows).toHaveLength(3)
      expect((await req('POST', '/v1/reports', 'ro', { name: 'Můj', visibility: 'private', definition })).statusCode).toBe(403)
    })

    it('opakování založení se stejným klíčem vrátí stejný report (ADR-142)', async () => {
      const key = randomUUID()
      const send = () => t.app.inject({ method: 'POST', url: '/v1/reports', headers: { authorization: auth.a!, 'idempotency-key': key }, payload: { name: 'Jednou', visibility: 'private', definition } })
      const first = await send()
      const second = await send()
      expect([first.statusCode, second.statusCode, second.headers['idempotent-replayed']]).toEqual([201, 201, 'true'])
      expect(second.json().id).toBe(first.json().id)
    })
  })

  describe('strop řádků, čas dotazu, audit a kill switch (ADR-185)', () => {
    it('strop řádků z definice a z politiky, celkový součet počítá i řádky nad stropem', async () => {
      const r = await result('admin', { entity: 'deal', kind: 'tabular', columns: ['name'], aggregates: [{ function: 'count' }], sort: [{ field: 'name', direction: 'asc' }], limit: 2 })
      expect([r.rows.length, r.truncated, r.row_limit, r.total!.cells[1]]).toEqual([2, true, 2, 6])
      await setPolicies({ report_max_rows: 100 })
      const capped = await result('admin', { entity: 'deal', kind: 'tabular', columns: ['name'], limit: 50000 })
      expect([capped.row_limit, capped.truncated]).toEqual([100, false])
      await setPolicies({ report_max_rows: 5000 })
    })

    it('dotaz delší než politika report_statement_timeout_ms ukončí databáze a odpověď je 422 report-timeout s auditem failed', async () => {
      await setPolicies({ report_statement_timeout_ms: 1000 })
      // Výhradní zámek tabulky obchodů v jiném spojení zdrží dotaz reportu déle než limit.
      const locker = new pg.Client({ connectionString: t.ownerDatabaseUrl })
      await locker.connect()
      await locker.query('BEGIN')
      await locker.query('LOCK TABLE deals.deals IN ACCESS EXCLUSIVE MODE')
      try {
        const started = Date.now()
        const res = await preview('b', { entity: 'deal', kind: 'summary', aggregates: [{ function: 'count' }] })
        expect(res.statusCode, res.body).toBe(422)
        expect(res.json().type).toBe('https://crm.example.cz/problems/report-timeout')
        expect(Date.now() - started).toBeLessThan(8000)
      } finally {
        await locker.query('ROLLBACK')
        await locker.end()
      }
      const audit = await t.db.selectFrom('platform.audit_events').selectAll().where('actor_id', '=', B).where('action', '=', 'report.run').orderBy('occurred_at', 'desc').executeTakeFirstOrThrow()
      expect(audit.outcome).toBe('failed')
      await setPolicies({ report_statement_timeout_ms: 10000 })
    })

    it('audit spuštění nese report, entitu a názvy polí, ne hodnoty filtrů ani výsledek', async () => {
      const r = (await req('POST', '/v1/reports', 'b', { name: 'Audit', visibility: 'private', definition: { entity: 'deal', kind: 'summary', groupings: [{ field: 'stage_id' }], aggregates: [{ function: 'sum', field: 'amount' }] } })).json()
      expect((await req('POST', `/v1/reports/${r.id}/run`, 'b', { filters: [{ field: 'name', operator: 'contains', value: 'tajné' }] })).statusCode).toBe(200)
      const row = await t.db.selectFrom('platform.audit_events').selectAll().where('entity_id', '=', r.id).where('action', '=', 'report.run').executeTakeFirstOrThrow()
      expect(row).toMatchObject({ actor_id: B, entity_type: 'report', outcome: 'success', reason: null })
      expect(row.changed_fields).toEqual(['entity:deal', 'amount', 'name', 'stage_id'])
      expect(JSON.stringify(row)).not.toContain('tajné')
    })

    it('vypnutý modul reports vrací 503, vypnutý modul zdroje zmizí z katalogu a jeho report vrací 503', async () => {
      expect((await flag('module.reports', false)).statusCode).toBe(200)
      expect((await req('GET', '/v1/reports/catalog', 'a')).statusCode).toBe(503)
      expect((await preview('a', { entity: 'deal', kind: 'summary', aggregates: [{ function: 'count' }] })).statusCode).toBe(503)
      expect((await flag('module.reports', true)).statusCode).toBe(200)
      // Zdroj úkolů je volitelný: vypnutí úkolů reporty neblokují (ADR-155, ADR-183). Import na úkolech závisí, vypíná se první.
      expect((await flag('module.import', false)).statusCode).toBe(200)
      const off = await flag('module.tasks', false)
      expect(off.statusCode, off.body).toBe(200)
      expect((await req('GET', '/v1/reports/catalog', 'a')).json().entities.map((e: { entity: string }) => e.entity)).not.toContain('task')
      const res = await preview('a', { entity: 'task', kind: 'summary', aggregates: [{ function: 'count' }] })
      expect([res.statusCode, res.json().detail]).toEqual([503, expect.stringContaining('tasks')])
      expect((await flag('module.tasks', true)).statusCode).toBe(200)
      expect((await flag('module.import', true)).statusCode).toBe(200)
    })

    it('vypnutý konektor kurzů reporty neblokuje, jen report s přepočtem vrátí 409 (ADR-162)', async () => {
      const off = await flag('module.fx', false)
      expect(off.statusCode, off.body).toBe(200)
      try {
        const res = await preview('a', { entity: 'deal', kind: 'summary', aggregates: [{ function: 'sum', field: 'amount' }] })
        expect([res.statusCode, res.json().type]).toEqual([409, 'https://crm.example.cz/problems/conflict'])
        expect(res.json().detail).toContain('fx')
        const czk = await result('a', { entity: 'deal', kind: 'summary', filters: [{ field: 'currency', operator: 'eq', value: 'CZK' }], aggregates: [{ function: 'sum', field: 'amount' }] })
        expect(czk.total!.cells).toEqual([{ amount: '1000.00', currency: 'CZK' }])
      } finally {
        expect((await flag('module.fx', true)).statusCode).toBe(200)
      }
    })
  })
})

describe.skipIf(!DATABASE_URL)('kvóta spuštění reportu (ADR-163)', () => {
  let t: TestApp
  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!, { testQuotaLimits: false, policies: { api_quota_realtime_burst: 10, api_quota_realtime_per_minute: 60, api_quota_bulk_burst: 5, api_quota_bulk_per_minute: 10 } })
  })
  afterAll(async () => {
    await t?.close()
  })

  it('spuštění stojí 5 tokenů z poolu klienta: web projde dvakrát, integrace jednou, pak 429', async () => {
    const web = await t.signIn(randomUUID(), ['sales'], { azp: 'crm-web' })
    const bulk = `Bearer ${await t.token(randomUUID(), ['sales'], { azp: 'crm-integrace' })}`
    const run = (authorization: string) => t.app.inject({ method: 'POST', url: '/v1/reports/preview', headers: { authorization }, payload: { definition: { entity: 'deal', kind: 'summary', aggregates: [{ function: 'count' }] } } })
    // Přihlášení spotřebovalo jeden token webu, zbývá devět: jedno spuštění projde, druhé už ne.
    expect((await run(web)).statusCode).toBe(200)
    const limited = await run(web)
    expect(limited.statusCode).toBe(429)
    expect(Number(limited.headers['retry-after'])).toBeGreaterThanOrEqual(1)
    expect((await run(bulk)).statusCode).toBe(200)
    expect((await run(bulk)).statusCode).toBe(429)
  })
})

describe.skipIf(!DATABASE_URL)('čtecí replika pro reporty (ADR-185)', () => {
  let t: TestApp
  beforeAll(async () => {
    // Samostatný pool jako replika. V testu míří na stejnou databázi, ověřuje se, že report čte z poolu repliky.
    t = await createTestApp(DATABASE_URL!, { analytics: (url) => ({ db: createDb(url, { max: 2 }).db, replica: true, poolMax: 2 }) })
  })
  afterAll(async () => {
    await t?.close()
  })

  it('report s nastavenou replikou čte z ní a výsledek to uvádí, uložení definice jde do primární databáze', async () => {
    const auth = await t.signIn(randomUUID(), ['admin'])
    const res = await t.app.inject({ method: 'POST', url: '/v1/reports/preview', headers: { authorization: auth }, payload: { definition: { entity: 'account', kind: 'summary', aggregates: [{ function: 'count' }] } } })
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json()).toMatchObject({ source: 'replica', total: { cells: [0] } })
  })
})
