import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { contract, createTestApp, type TestApp } from './helpers.js'
import { periodRange } from '../src/modules/reports/evaluate.js'
import { createDb } from '../src/platform/db.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const A = randomUUID()
const B = randomUUID()
const C = randomUUID()
const M = randomUUID()
const ADMIN = randomUUID()
const SVC = randomUUID()
const BI = randomUUID()
const RO = randomUUID()

type Def = Record<string, unknown>
type Comp = { id?: string; report_id: string; x: number; y: number; w: number; h: number; period_field?: string | null }
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Prague' }).format(new Date())
const at = (day: string) => `${day}T10:00:00Z`

// Grafy a dashboardy (ADR-189 až ADR-192): zobrazení v definici, srovnání s předchozím obdobím, dashboard jako záznam
// s viditelností a If-Match, komponenty s oprávněními a rozsahem dat spouštějícího, filtr dashboardu, kvóta a souběh,
// výběr záznamu ve filtru a popisky po výmazu.
describe.skipIf(!DATABASE_URL)('grafy a dashboardy reportů (ADR-189 až ADR-192)', () => {
  let t: TestApp
  const auth: Record<string, string> = {}
  let team1: string
  let team2: string
  let pipeline: { id: string; stages: { id: string; name: string }[] }
  const acc: Record<string, string> = {}
  const rep: Record<string, string> = {}
  let legalEntity: string
  const thisMonth = periodRange(today(), 'month', 0)
  const lastMonth = periodRange(today(), 'month', -1)

  const req = (method: string, url: string, who: string, payload?: object, headers: Record<string, string> = {}) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: auth[who]!, ...(method === 'POST' && !url.endsWith('/run') && !url.endsWith('/preview') ? { 'idempotency-key': randomUUID() } : {}), ...headers },
      ...(payload ? { payload } : {}),
    })
  const saveReport = async (who: string, name: string, definition: Def, visibility = 'company', team?: string) => {
    const res = await req('POST', '/v1/reports', who, { name, visibility, ...(team ? { team_id: team } : {}), definition })
    expect(res.statusCode, res.body).toBe(201)
    return res.json().id as string
  }
  const createDashboard = (who: string, body: Record<string, unknown>) => req('POST', '/v1/dashboards', who, { name: 'Přehled', visibility: 'private', components: [], ...body })
  const runComponent = async (who: string, dashboard: string, component: string, filter?: object) => {
    const res = await req('POST', `/v1/dashboards/${dashboard}/components/${component}/run`, who, filter ? { filter } : {})
    expect(res.statusCode, res.body).toBe(200)
    expect(contract.validateSchema('DashboardComponentResult', res.json())).toEqual([])
    return res.json()
  }
  const setPolicies = async (values: Record<string, unknown>) => {
    const current = await req('GET', '/v1/settings/policies', 'admin')
    const res = await req('PATCH', '/v1/settings/policies', 'admin', { values, reason: 'test dashboardů' }, { 'if-match': current.headers.etag as string })
    expect(res.statusCode, res.body).toBe(200)
  }
  const insertDeal = async (owner: string, account: string, amount: string, createdAt: string, stage = 'Kvalifikace', contact: string | null = null) => {
    const id = randomUUID()
    await t.db
      .insertInto('deals.deals')
      .values({ id, name: `Obchod ${amount}`, account_id: account, primary_contact_id: contact, pipeline_id: pipeline.id, stage_id: pipeline.stages.find((s) => s.name === stage)!.id, currency: 'CZK', amount, probability: '0.1', forecast_category: 'pipeline', owner_id: owner, created_at: createdAt, updated_at: new Date(), version: 1 } as never)
      .execute()
    return id
  }
  const COUNT = { entity: 'deal', kind: 'summary', aggregates: [{ function: 'count' }] }
  const total = (r: { result: { total: { cells: unknown[] } } }) => r.result.total.cells[0]

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    const roles: [string, string, string[]][] = [
      ['a', A, ['sales']],
      ['b', B, ['sales']],
      ['c', C, ['sales']],
      ['m', M, ['manager']],
      ['admin', ADMIN, ['admin']],
      ['svc', SVC, ['service']],
      ['bi', BI, ['bi']],
      ['ro', RO, ['readonly']],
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
        name: `Dashboardy ${randomUUID()}`,
        stages: [
          { name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10 },
          { name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 20, is_won: true },
          { name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 30, is_lost: true },
        ],
      })
    ).json()
    for (const [key, owner] of [['a', A], ['b', B], ['c', C]] as const) acc[key] = (await req('POST', '/v1/accounts', key, { name: `Firma ${key}`, owner_id: owner })).json().id
    legalEntity = (await t.db.selectFrom('core.legal_entities').select('id').executeTakeFirstOrThrow()).id
    // Tento měsíc: A dva obchody, B jeden, C jeden. Minulý měsíc: A jeden. Dřív: A jeden.
    await insertDeal(A, acc.a!, '100.00', at(thisMonth.from))
    await insertDeal(A, acc.a!, '200.00', at(thisMonth.from))
    await insertDeal(B, acc.b!, '300.00', at(thisMonth.from))
    await insertDeal(C, acc.c!, '400.00', at(thisMonth.from))
    await insertDeal(A, acc.a!, '500.00', at(lastMonth.from))
    await insertDeal(A, acc.a!, '600.00', '2020-01-15T10:00:00Z')
    await t.db.insertInto('activities.activities').values([
      { id: randomUUID(), kind: 'call', occurred_at: at(thisMonth.from), account_id: acc.a, actor_id: A, source_system: 'crm' },
      { id: randomUUID(), kind: 'meeting', occurred_at: at(lastMonth.from), account_id: acc.a, actor_id: A, source_system: 'crm' },
    ] as never).execute()
    await t.db.insertInto('leads.leads').values({ id: randomUUID(), last_name: 'Nový', source: 'web', status: 'new', owner_id: A, first_response_due_at: new Date(), version: 1 } as never).execute()
    rep.deals = await saveReport('admin', 'Obchody', COUNT)
    rep.dealsByOwner = await saveReport('admin', 'Obchody podle vlastníka', { ...COUNT, groupings: [{ field: 'owner_id' }], display: { type: 'bar' } })
    rep.activities = await saveReport('admin', 'Aktivity podle druhu', { entity: 'activity', kind: 'summary', groupings: [{ field: 'kind' }], aggregates: [{ function: 'count' }], display: { type: 'pie' } })
    rep.leads = await saveReport('admin', 'Leady', { entity: 'lead', kind: 'summary', aggregates: [{ function: 'count' }] })
    rep.tasks = await saveReport('admin', 'Úkoly', { entity: 'task', kind: 'summary', aggregates: [{ function: 'count' }] })
    rep.team1 = await saveReport('m', 'Obchody týmu', COUNT, 'team', team1)
    rep.privateA = await saveReport('a', 'Moje obchody', COUNT, 'private')
  })
  afterAll(async () => {
    await t?.close()
  })

  describe('zobrazení jako součást definice (ADR-189)', () => {
    const preview = (who: string, definition: Def, filters?: object[]) => req('POST', '/v1/reports/preview', who, { definition, ...(filters ? { filters } : {}) })

    it('graf odpovídá tvaru souhrnu, jinak 422 u definition.display', async () => {
      const cases: [Def, string][] = [
        [{ entity: 'deal', kind: 'tabular', columns: ['name'], display: { type: 'bar' } }, 'definition.display.type'],
        [{ ...COUNT, display: { type: 'bar' } }, 'definition.display.type'],
        [{ ...COUNT, groupings: [{ field: 'owner_id' }], display: { type: 'line' } }, 'definition.display.type'],
        [{ ...COUNT, groupings: [{ field: 'owner_id' }, { field: 'status' }], display: { type: 'pie' } }, 'definition.display.type'],
        [{ ...COUNT, groupings: [{ field: 'owner_id' }], display: { type: 'metric' } }, 'definition.display.type'],
        [{ ...COUNT, groupings: [{ field: 'owner_id' }], display: { type: 'bar', stacked: true } }, 'definition.display.stacked'],
        [{ ...COUNT, groupings: [{ field: 'owner_id' }], display: { type: 'bar', aggregate: 1 } }, 'definition.display.aggregate'],
        [{ ...COUNT, display: { type: 'table', compare: 'previous_period' } }, 'definition.display.compare'],
      ]
      for (const [definition, field] of cases) {
        const res = await preview('a', definition)
        expect(res.statusCode, JSON.stringify(definition)).toBe(422)
        expect(res.json().errors.map((e: { field: string }) => e.field)).toContain(field)
      }
      for (const display of [{ type: 'bar', stacked: true }, { type: 'line' }]) {
        const ok = await preview('a', { ...COUNT, groupings: [{ field: 'created_at', period: 'month' }, { field: 'status' }], display })
        expect(ok.statusCode, ok.body).toBe(200)
      }
      expect((await preview('a', { ...COUNT, groupings: [{ field: 'status' }], display: { type: 'donut' } })).statusCode).toBe(200)
    })

    it('uložený report nese display a starší definice bez něj zůstává tabulkou', async () => {
      const r = (await req('GET', `/v1/reports/${rep.dealsByOwner}`, 'a')).json()
      expect(r.definition.display).toEqual({ type: 'bar' })
      expect((await req('GET', `/v1/reports/${rep.deals}`, 'a')).json().definition.display).toBeUndefined()
    })

    it('číslo s trendem vrací stejný výpočet za předchozí období ve stejném rozsahu dat', async () => {
      const metric = { ...COUNT, aggregates: [{ function: 'count' }, { function: 'sum', field: 'amount' }], filters: [{ field: 'created_at', operator: 'in_period', value: { unit: 'month', offset: 0 } }], display: { type: 'metric', compare: 'previous_period' } }
      const res = await preview('a', metric)
      expect(res.statusCode, res.body).toBe(200)
      const body = res.json()
      expect(contract.validateSchema('ReportResult', body)).toEqual([])
      expect(body.total.cells).toEqual([2, { amount: '300.00', currency: 'CZK' }])
      expect(body.comparison).toMatchObject({ status: 'ok', total: { cells: [1, { amount: '500.00', currency: 'CZK' }] }, current_from: thisMonth.from, previous_from: lastMonth.from })
      // Vedoucí týmu vidí i obchody B, předchozí měsíc má jen obchod A.
      const m = (await preview('m', metric)).json()
      expect(m.total.cells[0]).toBe(3)
      expect(m.comparison.total.cells[0]).toBe(1)
      const none = (await preview('a', { ...metric, filters: [] })).json()
      expect(none.comparison).toMatchObject({ status: 'no_period', total: null })
      const two = (await preview('a', metric, [{ field: 'created_at', operator: 'in_period', value: { unit: 'year', offset: 0 } }])).json()
      expect(two.comparison.status).toBe('ambiguous_period')
      expect((await preview('a', COUNT)).json().comparison).toBeNull()
    })
  })

  describe('dashboard jako záznam (ADR-190)', () => {
    it('viditelnost private, team a company s oprávněními jako u reportů', async () => {
      const comp = { report_id: rep.deals!, x: 0, y: 0, w: 6, h: 2 }
      expect((await createDashboard('a', { visibility: 'company', components: [comp] })).statusCode).toBe(403)
      expect((await createDashboard('a', { visibility: 'team', team_id: team1, components: [comp] })).statusCode).toBe(403)
      expect((await createDashboard('m', { visibility: 'team', team_id: team2, components: [comp] })).statusCode).toBe(422)
      expect((await createDashboard('ro', { components: [comp] })).statusCode).toBe(403)
      const priv = await createDashboard('a', { name: 'Můj přehled', components: [comp] })
      expect(priv.statusCode, priv.body).toBe(201)
      expect(contract.validateSchema('Dashboard', priv.json())).toEqual([])
      expect(priv.json().components[0]).toMatchObject({ report_id: rep.deals, report: { available: true, name: 'Obchody', entity: 'deal', display: { type: 'table' } } })
      expect(priv.headers.etag).toBe('"1"')
      const team = await createDashboard('m', { name: 'Tým', visibility: 'team', team_id: team1, components: [comp] })
      expect(team.statusCode, team.body).toBe(201)
      const company = await createDashboard('admin', { name: 'Firma', visibility: 'company', components: [comp] })
      expect(company.statusCode, company.body).toBe(201)
      const names = async (who: string) => (await req('GET', '/v1/dashboards', who)).json().items.map((d: { name: string }) => d.name)
      expect(await names('a')).toEqual(expect.arrayContaining(['Můj přehled', 'Tým', 'Firma']))
      expect(await names('b')).toEqual(expect.arrayContaining(['Tým', 'Firma']))
      expect(await names('b')).not.toContain('Můj přehled')
      expect(await names('c')).toEqual(['Firma'])
      expect((await req('GET', `/v1/dashboards/${priv.json().id}`, 'b')).statusCode).toBe(404)
      expect((await req('GET', `/v1/dashboards/${team.json().id}`, 'c')).statusCode).toBe(404)
      expect((await req('GET', `/v1/dashboards/${team.json().id}`, 'admin')).statusCode).toBe(200)
      // Změny sdílených dashboardů se auditují, soukromé ne.
      const audit = await t.db.selectFrom('platform.audit_events').select(['action', 'entity_id']).where('entity_type', '=', 'dashboard').execute()
      expect(audit.map((a) => a.entity_id)).toEqual(expect.arrayContaining([team.json().id, company.json().id]))
      expect(audit.map((a) => a.entity_id)).not.toContain(priv.json().id)
    })

    it('úprava s If-Match, správa jen autorem nebo správcem a archivace', async () => {
      const d = (await createDashboard('m', { name: 'Tým B', visibility: 'team', team_id: team1, components: [] })).json()
      expect((await req('PATCH', `/v1/dashboards/${d.id}`, 'b', { name: 'X' }, { 'if-match': '"1"' })).statusCode).toBe(403)
      expect((await req('PATCH', `/v1/dashboards/${d.id}`, 'm', { name: 'X' }, { 'if-match': '"9"' })).statusCode).toBe(412)
      const upd = await req('PATCH', `/v1/dashboards/${d.id}`, 'm', { name: 'Tým C', components: [{ report_id: rep.team1, x: 0, y: 0, w: 12, h: 1 }] }, { 'if-match': '"1"' })
      expect(upd.statusCode, upd.body).toBe(200)
      expect(upd.json().version).toBe(2)
      const componentId = upd.json().components[0].id
      // Komponenta s id si id zachová.
      const keep = await req('PATCH', `/v1/dashboards/${d.id}`, 'm', { components: [{ id: componentId, report_id: rep.team1, x: 0, y: 1, w: 6, h: 1 }] }, { 'if-match': '"2"' })
      expect(keep.json().components[0].id).toBe(componentId)
      const arch = await req('POST', `/v1/dashboards/${d.id}/archive`, 'm', undefined, { 'if-match': '"3"' })
      expect(arch.statusCode, arch.body).toBe(200)
      expect(arch.json().status).toBe('archived')
      expect((await req('GET', '/v1/dashboards', 'm')).json().items.map((x: { id: string }) => x.id)).not.toContain(d.id)
      expect((await req('POST', `/v1/dashboards/${d.id}/components/${componentId}/run`, 'm', {})).statusCode).toBe(409)
    })

    it('mřížka bez překryvu, reporty pro publikum dashboardu a pole období', async () => {
      const errorsOf = async (who: string, body: Record<string, unknown>) => {
        const res = await createDashboard(who, body)
        expect(res.statusCode, res.body).toBe(422)
        return res.json().errors.map((e: { field: string }) => e.field)
      }
      expect(await errorsOf('a', { components: [{ report_id: rep.deals, x: 8, y: 0, w: 6, h: 1 }] })).toContain('components.0.w')
      expect(await errorsOf('a', { components: [{ report_id: rep.deals, x: 0, y: 0, w: 6, h: 2 }, { report_id: rep.deals, x: 3, y: 1, w: 6, h: 1 }] })).toContain('components.1')
      // Cizí soukromý report, report týmu na dashboardu firmy a neexistující report.
      expect(await errorsOf('b', { components: [{ report_id: rep.privateA, x: 0, y: 0, w: 6, h: 1 }] })).toContain('components.0.report_id')
      expect(await errorsOf('admin', { visibility: 'company', components: [{ report_id: rep.team1, x: 0, y: 0, w: 6, h: 1 }] })).toContain('components.0.report_id')
      expect(await errorsOf('m', { visibility: 'team', team_id: team1, components: [{ report_id: rep.privateA, x: 0, y: 0, w: 6, h: 1 }] })).toContain('components.0.report_id')
      expect(await errorsOf('a', { components: [{ report_id: randomUUID(), x: 0, y: 0, w: 6, h: 1 }] })).toContain('components.0.report_id')
      expect(await errorsOf('a', { components: [{ report_id: rep.deals, x: 0, y: 0, w: 6, h: 1, period_field: 'amount' }] })).toContain('components.0.period_field')
      expect(await errorsOf('a', { filter: { team_id: randomUUID() }, components: [] })).toContain('filter.team_id')
      expect((await createDashboard('a', { components: [{ report_id: rep.deals, x: 0, y: 0, w: 6, h: 1, period_field: 'expected_close_date' }] })).statusCode).toBe(201)
    })

    it('politika dashboard_max_components omezí počet komponent a snížení nepůsobí zpětně', async () => {
      const comps = (n: number): Comp[] => Array.from({ length: n }, (_, i) => ({ report_id: rep.deals!, x: (i % 4) * 3, y: Math.floor(i / 4), w: 3, h: 1 }))
      await setPolicies({ dashboard_max_components: 4 })
      try {
        const over = await createDashboard('a', { components: comps(5) })
        expect(over.statusCode).toBe(422)
        expect(over.json().errors[0].field).toBe('components')
        const d = (await createDashboard('a', { components: comps(4) })).json()
        await setPolicies({ dashboard_max_components: 2 })
        expect((await req('GET', `/v1/dashboards/${d.id}`, 'a')).json().components).toHaveLength(4)
        const same = await req('PATCH', `/v1/dashboards/${d.id}`, 'a', { components: comps(3) }, { 'if-match': '"1"' })
        expect(same.statusCode, same.body).toBe(200)
        expect((await req('PATCH', `/v1/dashboards/${d.id}`, 'a', { components: comps(4) }, { 'if-match': '"2"' })).statusCode).toBe(422)
      } finally {
        await setPolicies({ dashboard_max_components: 12 })
      }
    })
  })

  describe('komponenty s oprávněními a rozsahem dat spouštějícího (ADR-185, ADR-190)', () => {
    let dash: { id: string; components: { id: string; report_id: string }[] }
    const comp = (report: string) => dash.components.find((c) => c.report_id === report)!.id

    beforeAll(async () => {
      const res = await createDashboard('admin', {
        name: 'Firemní přehled',
        visibility: 'company',
        components: [
          { report_id: rep.deals, x: 0, y: 0, w: 4, h: 1 },
          { report_id: rep.dealsByOwner, x: 4, y: 0, w: 4, h: 1 },
          { report_id: rep.activities, x: 8, y: 0, w: 4, h: 1 },
          { report_id: rep.leads, x: 0, y: 1, w: 4, h: 1 },
          { report_id: rep.tasks, x: 4, y: 1, w: 4, h: 1 },
        ],
      })
      expect(res.statusCode, res.body).toBe(201)
      dash = res.json()
    })

    it('každý vidí jen svůj rozsah dat, sdílený dashboard nic neotevře', async () => {
      expect(total(await runComponent('a', dash.id, comp(rep.deals!)))).toBe(4)
      expect(total(await runComponent('b', dash.id, comp(rep.deals!)))).toBe(1)
      expect(total(await runComponent('m', dash.id, comp(rep.deals!)))).toBe(5)
      expect(total(await runComponent('admin', dash.id, comp(rep.deals!)))).toBe(6)
      const byOwner = await runComponent('b', dash.id, comp(rep.dealsByOwner!))
      expect(byOwner.result.rows.map((r: { cells: { id: string }[] }) => r.cells[0]!.id)).toEqual([B])
      const audit = await t.db.selectFrom('platform.audit_events').select(['entity_id', 'outcome']).where('actor_id', '=', B).where('action', '=', 'report.run').execute()
      expect(audit).toContainEqual({ entity_id: rep.dealsByOwner, outcome: 'success' })
    })

    it('chybějící oprávnění, vypnutý modul a archivovaný report jsou nedostupná komponenta, ne chyba stránky', async () => {
      const svc = await runComponent('svc', dash.id, comp(rep.leads!))
      expect(svc).toMatchObject({ status: 'unavailable', reason: 'forbidden', missing_permissions: ['crm:leads:read'], result: null })
      const denied = await t.db.selectFrom('platform.audit_events').select(['changed_fields', 'entity_id']).where('actor_id', '=', SVC).where('action', '=', 'permission.denied').execute()
      expect(denied).toContainEqual({ changed_fields: ['crm:leads:read'], entity_id: rep.leads })
      expect((await runComponent('bi', dash.id, comp(rep.tasks!))).reason).toBe('forbidden')
      expect((await runComponent('svc', dash.id, comp(rep.deals!))).status).toBe('ok')
      const flag = async (key: string, enabled: boolean) => {
        const item = (await req('GET', '/v1/settings/features', 'admin')).json().items.find((i: { key: string }) => i.key === key)
        const res = await req('PUT', `/v1/settings/features/${key}`, 'admin', { enabled, reason: 'test' }, item.version ? { 'if-match': `"${item.version}"` } : {})
        expect(res.statusCode, res.body).toBe(200)
      }
      // Úkoly vypne správce až po importu, který na nich závisí (ADR-155).
      await flag('module.import', false)
      await flag('module.tasks', false)
      try {
        expect((await runComponent('a', dash.id, comp(rep.tasks!))).reason).toBe('module_disabled')
      } finally {
        await flag('module.tasks', true)
        await flag('module.import', true)
      }
      expect((await runComponent('a', dash.id, comp(rep.tasks!))).status).toBe('ok')
    })

    it('report, který spouštějící nevidí, ani jeho název dashboard neprozradí', async () => {
      const own = await saveReport('admin', 'Skrytý', COUNT)
      const d = (await createDashboard('admin', { name: 'S komponentou', visibility: 'company', components: [{ report_id: own, x: 0, y: 0, w: 6, h: 1 }] })).json()
      // Report se mezitím stal soukromým reportem správce (například přímou opravou dat), čtenář ho nevidí.
      await t.db.updateTable('reports.reports').set({ visibility: 'private' } as never).where('id', '=', own).execute()
      const view = (await req('GET', `/v1/dashboards/${d.id}`, 'a')).json()
      expect(view.components[0].report).toEqual({ available: false, reason: 'not_found' })
      expect(await runComponent('a', d.id, d.components[0].id)).toMatchObject({ status: 'unavailable', reason: 'not_found', result: null })
      await t.db.updateTable('reports.reports').set({ visibility: 'company', status: 'archived' } as never).where('id', '=', own).execute()
      expect((await req('GET', `/v1/dashboards/${d.id}`, 'a')).json().components[0].report).toEqual({ available: false, reason: 'archived' })
      expect((await runComponent('a', d.id, d.components[0].id)).reason).toBe('archived')
      expect((await req('POST', `/v1/dashboards/${d.id}/components/${randomUUID()}/run`, 'a', {})).statusCode).toBe(404)
    })
  })

  describe('filtr dashboardu (ADR-190)', () => {
    let dash: { id: string; components: { id: string; report_id: string }[] }
    const comp = (report: string) => dash.components.find((c) => c.report_id === report)!.id

    beforeAll(async () => {
      dash = (
        await createDashboard('admin', {
          name: 'Filtrovaný přehled',
          visibility: 'company',
          filter: { period: { unit: 'month', offset: 0 } },
          components: [
            { report_id: rep.deals, x: 0, y: 0, w: 6, h: 1 },
            { report_id: rep.activities, x: 6, y: 0, w: 6, h: 1 },
          ],
        })
      ).json()
    })

    it('uložené období platí na výchozí pole entity a divák ho může změnit bez uložení', async () => {
      const saved = await runComponent('admin', dash.id, comp(rep.deals!))
      expect(total(saved)).toBe(4)
      expect(saved.applied_filters).toEqual(['period'])
      expect(total(await runComponent('admin', dash.id, comp(rep.deals!), { period: { unit: 'month', offset: -1 } }))).toBe(1)
      expect(total(await runComponent('admin', dash.id, comp(rep.deals!), {}))).toBe(6)
      const activities = await runComponent('admin', dash.id, comp(rep.activities!))
      expect(activities.result.rows.map((r: { cells: unknown[] }) => r.cells)).toEqual([['call', 1]])
    })

    it('tým, vlastník, current_user, subjekt a záznam podle dashboard_filters, chybějící pole entity se ignoruje', async () => {
      const deals = comp(rep.deals!)
      expect(total(await runComponent('admin', dash.id, deals, { team_id: team1 }))).toBe(5)
      expect(total(await runComponent('admin', dash.id, deals, { team_id: team2 }))).toBe(1)
      expect(total(await runComponent('admin', dash.id, deals, { owner: B }))).toBe(1)
      expect(total(await runComponent('a', dash.id, deals, { owner: 'current_user' }))).toBe(4)
      expect(total(await runComponent('admin', dash.id, deals, { record: { kind: 'account', id: acc.c } }))).toBe(1)
      const withEntity = await runComponent('admin', dash.id, deals, { legal_entity_id: legalEntity })
      expect(total(withEntity)).toBe(6)
      expect(withEntity.applied_filters).toEqual(['legal_entity'])
      // Aktivita nemá právní subjekt ani odkaz na lead podle dashboard_filters? Lead odkaz má, subjekt ne.
      const act = await runComponent('admin', dash.id, comp(rep.activities!), { legal_entity_id: legalEntity, record: { kind: 'account', id: acc.a } })
      expect(act.applied_filters).toEqual(['record'])
      expect(act.ignored_filters).toEqual(['legal_entity'])
      // Filtr dashboardu rozsah nerozšíří: obchodník A filtrem na vlastníka B nic nevidí.
      expect(total(await runComponent('a', dash.id, deals, { owner: B }))).toBe(0)
      expect(total(await runComponent('a', dash.id, deals, { record: { kind: 'account', id: acc.b } }))).toBe(0)
    })

    it('komponenta s period_field null období nepoužije a s jiným polem použije to', async () => {
      const d = (
        await createDashboard('admin', {
          visibility: 'company',
          filter: { period: { unit: 'month', offset: 0 } },
          components: [
            { report_id: rep.deals, x: 0, y: 0, w: 6, h: 1, period_field: null },
            { report_id: rep.dealsByOwner, x: 6, y: 0, w: 6, h: 1, period_field: 'expected_close_date' },
          ],
        })
      ).json()
      const none = await runComponent('admin', d.id, d.components[0].id)
      expect(total(none)).toBe(6)
      expect(none.ignored_filters).toEqual(['period'])
      const expected = await runComponent('admin', d.id, d.components[1].id)
      expect(expected.result.rows).toEqual([])
    })
  })

  describe('výběr záznamu ve filtru a popisky (ADR-192)', () => {
    it('uložená definice nese id záznamu a popisek respektuje rozsah dat, oprávnění a výmaz', async () => {
      const contact = (await req('POST', '/v1/contacts', 'a', { first_name: 'Petra', last_name: 'Malá', account_id: acc.a, owner_id: A })).json()
      await insertDeal(A, acc.a!, '50.00', at(thisMonth.from), 'Kvalifikace', contact.id)
      const id = await saveReport('a', 'Obchody kontaktu', { ...COUNT, filters: [{ field: 'primary_contact_id', operator: 'eq', value: contact.id }] }, 'private')
      const saved = (await req('GET', `/v1/reports/${id}`, 'a')).json()
      expect(saved.definition.filters[0].value).toBe(contact.id)
      const labels = async (who: string, kind: string, ids: string[]) => {
        const res = await req('GET', `/v1/reports/ref-labels?kind=${kind}&ids=${ids.join(',')}`, who)
        expect(res.statusCode, res.body).toBe(200)
        expect(contract.validateSchema('ReportRefLabels', res.json())).toEqual([])
        expect(res.headers['cache-control']).toBe('no-store')
        return res.json().items
      }
      expect(await labels('a', 'contact', [contact.id])).toEqual([{ id: contact.id, label: 'Petra Malá' }])
      expect(await labels('a', 'account', [acc.a!, acc.c!])).toEqual([{ id: acc.a, label: 'Firma a' }, { id: acc.c, label: null, restricted: true }])
      expect(await labels('b', 'contact', [contact.id])).toEqual([{ id: contact.id, label: null, restricted: true }])
      expect(await labels('a', 'deal', [randomUUID()])).toMatchObject([{ restricted: true }])
      expect((await req('GET', `/v1/reports/ref-labels?kind=contact&ids=${contact.id}`, 'bi')).statusCode).toBe(200)
      expect((await req('GET', '/v1/reports/ref-labels?kind=contact&ids=x', 'a')).statusCode).toBe(422)
      expect((await req('GET', `/v1/reports/ref-labels?kind=task&ids=${contact.id}`, 'a')).statusCode).toBe(422)
      const run = async () => (await req('POST', `/v1/reports/${id}/run`, 'a', {})).json()
      expect((await run()).total.cells[0]).toBe(1)
      // Po výmazu zůstává id v definici, popisek nese anonymized a počty se nemění (ADR-186).
      await t.db.updateTable('core.contacts').set({ first_name: null, last_name: 'anonymized', email: null, phone: null, anonymized_at: new Date() } as never).where('id', '=', contact.id).execute()
      expect(await labels('a', 'contact', [contact.id])).toEqual([{ id: contact.id, label: null, anonymized: true }])
      expect((await run()).total.cells[0]).toBe(1)
      // Odkaz na lead a obchod jde filtrovat podle id i v náhledu, seznam id přes in.
      const res = await req('POST', '/v1/reports/preview', 'a', { definition: { ...COUNT, filters: [{ field: 'account_id', operator: 'in', value: [acc.a, acc.b] }] } })
      expect(res.json().total.cells[0]).toBe(5)
    })
  })

  describe('kvóta a souběh (ADR-191)', () => {
    it('každá komponenta stojí 5 tokenů, dashboard kvótu neobejde', async () => {
      expect(contract.operations.get('runDashboardComponent')!.quotaCost).toBe(5)
      const q = await createTestApp(DATABASE_URL!, { testQuotaLimits: false, policies: { api_quota_realtime_burst: 10, api_quota_realtime_per_minute: 10 } })
      try {
        const who = `Bearer ${await q.token(randomUUID(), ['admin'], { azp: 'crm-web' })}`
        const send = (url: string, payload?: object) => q.app.inject({ method: url.includes('/run') ? 'POST' : 'POST', url, headers: { authorization: who, ...(url.endsWith('/run') ? {} : { 'idempotency-key': randomUUID() }) }, payload: payload ?? {} })
        const r = (await send('/v1/reports', { name: 'K', visibility: 'private', definition: COUNT })).json()
        const d = (await send('/v1/dashboards', { name: 'K', visibility: 'private', components: [0, 3, 6, 9].map((x) => ({ report_id: r.id, x, y: 0, w: 3, h: 1 })) })).json()
        const codes = []
        for (const c of d.components) codes.push((await send(`/v1/dashboards/${d.id}/components/${c.id}/run`)).statusCode)
        // Burst 10 tokenů: zápisy stály 2, zbývá 8, projde jedna komponenta za 5 a další čekají na doplnění.
        expect(codes[0]).toBe(200)
        expect(codes).toContain(429)
        const limited = await send(`/v1/dashboards/${d.id}/components/${d.components[3].id}/run`)
        expect(limited.statusCode).toBe(429)
        expect(Number(limited.headers['retry-after'])).toBeGreaterThanOrEqual(1)
      } finally {
        await q.close()
      }
    })

    it('souběh vyhodnocení jednoho uživatele nezabere celý pool reportů a čekání nedrží hlavní pool', async () => {
      const s = await createTestApp(DATABASE_URL!, { analytics: (url) => ({ db: createDb(url, { max: 2 }).db, replica: false, poolMax: 2 }) })
      try {
        const who = await s.signIn(randomUUID(), ['admin'])
        const send = (url: string, payload: object) => s.app.inject({ method: 'POST', url, headers: { authorization: who, ...(url.endsWith('/run') ? {} : { 'idempotency-key': randomUUID() }) }, payload })
        const r = (await send('/v1/reports', { name: 'S', visibility: 'private', definition: { ...COUNT, groupings: [{ field: 'owner_id' }] } })).json()
        const d = (await send('/v1/dashboards', { name: 'S', visibility: 'private', components: Array.from({ length: 8 }, (_, i) => ({ report_id: r.id, x: (i % 4) * 3, y: Math.floor(i / 4), w: 3, h: 1 })) })).json()
        const results = await Promise.all(d.components.map((c: { id: string }) => send(`/v1/dashboards/${d.id}/components/${c.id}/run`, {})))
        expect(results.map((x) => x.statusCode)).toEqual(Array(8).fill(200))
        const metrics = s.metrics.render()
        // Pool 2 spojení, jednomu uživateli nejvýš jedno vyhodnocení naráz, ostatní čekaly ve frontě.
        expect(metrics).toMatch(/crm_report_admissions_total\{outcome="queued"\} [1-9]/)
        expect(metrics).toContain('crm_report_evaluations_running 0')
      } finally {
        await s.close()
      }
    })
  })
})
