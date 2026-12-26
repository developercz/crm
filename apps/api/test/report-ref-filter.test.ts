import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { contract, createTestApp, type TestApp } from './helpers.js'
import { FeatureFlags } from '../src/platform/features.js'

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
type Result = { rows: { cells: any[] }[]; total: { cells: any[] } | null }

// Filtr reportu přes odkaz na jinou entitu (ADR-187). Odkazovanou entitu dodává její modul jako poddotaz nad svým zdrojem
// a vždy s jejím filtrem rozsahu dat, proto záznam s odkazem mimo rozsah podmínku nesplní nikdy.
describe.skipIf(!DATABASE_URL)('reporty: filtr přes odkaz (ADR-187)', () => {
  let t: TestApp
  const auth: Record<string, string> = {}
  let team1: string
  let team2: string
  let stages: Record<string, string>
  let pipelineId: string
  const acc: Record<string, string> = {}
  const con: Record<string, string> = {}
  const lead: Record<string, string> = {}
  const deal: Record<string, string> = {}
  const act: Record<string, string> = {}
  const task: Record<string, string> = {}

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
  // Id záznamů entity, které report s filtry vrátí, seřazené podle klíče v mapě.
  const ids = async (who: string, entity: string, filters: object[]) => {
    const r = await result(who, { entity, kind: 'tabular', columns: ['id'], filters })
    return r.rows.map((row) => row.cells[0].id as string)
  }
  const keysOf = (map: Record<string, string>, found: string[]) => Object.entries(map).filter(([, id]) => found.includes(id)).map(([k]) => k).sort()
  const flag = async (key: string, enabled: boolean) => {
    const item = (await req('GET', '/v1/settings/features', 'admin')).json().items.find((i: { key: string }) => i.key === key)
    const res = await req('PUT', `/v1/settings/features/${key}`, 'admin', { enabled, reason: 'test' }, item.version ? { 'if-match': `"${item.version}"` } : {})
    expect(res.statusCode, res.body).toBe(200)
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
    const pipeline = (
      await req('POST', '/v1/pipelines', 'admin', {
        name: `Odkazy ${randomUUID()}`,
        stages: [
          { name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10 },
          { name: 'Nabídka', probability: 0.5, forecast_category: 'best_case', order: 20 },
          { name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 30, is_won: true },
          { name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 40, is_lost: true },
        ],
      })
    ).json()
    pipelineId = pipeline.id
    stages = Object.fromEntries(pipeline.stages.map((s: { id: string; name: string }) => [s.name, s.id]))
    // Firmy: Alfa obchodníka A, Beta obchodníka B, Gama a archivovaná Delta obchodníka C z jiného týmu.
    for (const [key, owner, name, ico] of [['alfa', 'a', 'Alfa', '11111111'], ['beta', 'b', 'Beta', null], ['gama', 'c', 'Gama', null], ['delta', 'c', 'Delta', null]] as const) {
      const res = await req('POST', '/v1/accounts', owner, { name, owner_id: { a: A, b: B, c: C }[owner], ...(ico ? { ico } : {}) })
      expect(res.statusCode, res.body).toBe(201)
      acc[key] = res.json().id
    }
    await t.db.updateTable('core.accounts').set({ status: 'archived' } as never).where('id', '=', acc.delta!).execute()
    for (const [key, owner, account, last, email] of [['ka', 'a', 'alfa', 'Adamová', 'adamova@example.cz'], ['kc', 'c', 'gama', 'Cibulka', null]] as const) {
      const res = await req('POST', '/v1/contacts', owner, { first_name: 'Test', last_name: last, ...(email ? { email } : {}), owner_id: { a: A, c: C }[owner], account_id: acc[account] })
      expect(res.statusCode, res.body).toBe(201)
      con[key] = res.json().id
    }
    // Leady: vlastní A, cizí C a lead bez vlastníka, který je v rozsahu každého držitele crm:leads:read (ADR-104).
    for (const [key, owner, source] of [['la', A, 'web'], ['lc', C, 'referral'], ['free', null, 'eshop']] as const) {
      lead[key] = randomUUID()
      await t.db.insertInto('leads.leads').values({ id: lead[key], last_name: `Lead ${key}`, source, status: 'new', owner_id: owner, first_response_due_at: new Date(), version: 1 } as never).execute()
    }
    // Obchody: dA2 vlastní A u cizí firmy Gama s cizím hlavním kontaktem, dC vlastní C u firmy Alfa obchodníka A.
    const deals: [string, string, string, string | null, string][] = [
      ['da1', A, 'alfa', 'ka', 'Kvalifikace'],
      ['da2', A, 'gama', 'kc', 'Nabídka'],
      ['db', B, 'beta', null, 'Nabídka'],
      ['dc', C, 'alfa', null, 'Kvalifikace'],
      ['dd', C, 'delta', null, 'Prohráno'],
    ]
    for (const [key, owner, account, contact, stage] of deals) {
      deal[key] = randomUUID()
      await t.db
        .insertInto('deals.deals')
        .values({ id: deal[key], name: `Obchod ${key}`, account_id: acc[account]!, primary_contact_id: contact ? con[contact]! : null, pipeline_id: pipelineId, stage_id: stages[stage]!, currency: 'CZK', amount: '1000.00', probability: '0.1', forecast_category: 'pipeline', owner_id: owner, closed_at: stage === 'Prohráno' ? '2026-02-01' : null, updated_at: new Date(), version: 1 } as never)
        .execute()
    }
    // Aktivity obchodníka A: u vlastního obchodu u cizí firmy, u cizího obchodu, u cizího leadu, u leadu bez vlastníka
    // a u cizího kontaktu. Všechny jsou v rozsahu A, odkazované záznamy často ne.
    const acts: [string, Record<string, string>][] = [
      ['on_da2', { deal_id: deal.da2!, account_id: acc.gama! }],
      ['on_da1', { deal_id: deal.da1!, account_id: acc.alfa! }],
      ['on_dc', { deal_id: deal.dc!, account_id: acc.alfa! }],
      ['on_lc', { lead_id: lead.lc! }],
      ['on_free', { lead_id: lead.free! }],
      ['on_kc', { contact_id: con.kc! }],
      ['on_ka', { contact_id: con.ka! }],
    ]
    for (const [key, refs] of acts) {
      act[key] = randomUUID()
      await t.db.insertInto('activities.activities').values({ id: act[key], kind: 'call', occurred_at: '2026-03-10T10:00:00Z', actor_id: A, source_system: 'crm', ...refs } as never).execute()
    }
    const tasks: [string, Record<string, string>][] = [
      ['on_la', { lead_id: lead.la! }],
      ['on_lc', { lead_id: lead.lc! }],
      ['on_dc', { deal_id: deal.dc! }],
      ['on_da1', { deal_id: deal.da1! }],
      ['on_gama', { account_id: acc.gama! }],
      ['on_alfa', { account_id: acc.alfa! }],
    ]
    for (const [key, refs] of tasks) {
      task[key] = randomUUID()
      await t.db.insertInto('tasks.tasks').values({ id: task[key], title: `Úkol ${key}`, due_at: new Date(), status: 'open', assignee_id: A, created_by: A, version: 1, ...refs } as never).execute()
    }
  })
  afterAll(async () => {
    vi.restoreAllMocks()
    await t?.close()
  })

  describe('katalog a kontrakt', () => {
    it('kontrakt uvádí filter_through jen u odkazů na entity katalogu podle skutečných vazeb', () => {
      const through = [...contract.reportCatalog.entities.values()].flatMap((e) => [...e.fields.values()].filter((f) => f.filterThrough).map((f) => `${e.entity}.${f.key}>${f.ref}`))
      expect(through.sort()).toEqual([
        'activity.account_id>account',
        'activity.contact_id>contact',
        'activity.deal_id>deal',
        'activity.lead_id>lead',
        'contact.account_id>account',
        'deal.account_id>account',
        'deal.primary_contact_id>contact',
        'task.account_id>account',
        'task.deal_id>deal',
        'task.lead_id>lead',
      ])
    })

    it('katalog vrací filter_through jen u odkazu na entitu, kterou uživatel smí číst', async () => {
      const through = async (who: string) => {
        const c = (await req('GET', '/v1/reports/catalog', who)).json()
        expect(contract.validateSchema('ReportCatalog', c)).toEqual([])
        return c.entities.flatMap((e: { entity: string; fields: { key: string; filter_through: boolean }[] }) => e.fields.filter((f) => f.filter_through).map((f) => `${e.entity}.${f.key}`)).sort()
      }
      expect(await through('a')).toEqual(['activity.account_id', 'activity.contact_id', 'activity.deal_id', 'activity.lead_id', 'contact.account_id', 'deal.account_id', 'deal.primary_contact_id', 'task.account_id', 'task.deal_id', 'task.lead_id'])
      // Služba leady nečte, odkaz na lead tedy filtr přes odkaz nenabídne. bi úkoly nečte vůbec.
      expect(await through('svc')).toEqual(['activity.account_id', 'activity.contact_id', 'activity.deal_id', 'contact.account_id', 'deal.account_id', 'deal.primary_contact_id', 'task.account_id', 'task.deal_id'])
      expect(await through('bi')).toEqual(['activity.account_id', 'activity.contact_id', 'activity.deal_id', 'activity.lead_id', 'contact.account_id', 'deal.account_id', 'deal.primary_contact_id'])
    })
  })

  describe('každá vazba filtruje podle pole odkazované entity', () => {
    it('kontakt a obchod přes firmu, obchod přes hlavní kontakt', async () => {
      expect(keysOf(con, await ids('admin', 'contact', [{ field: 'account_id', ref_field: 'name', operator: 'eq', value: 'alfa' }]))).toEqual(['ka'])
      expect(keysOf(deal, await ids('admin', 'deal', [{ field: 'account_id', ref_field: 'status', operator: 'eq', value: 'archived' }]))).toEqual(['dd'])
      expect(keysOf(deal, await ids('admin', 'deal', [{ field: 'account_id', ref_field: 'owner_id', operator: 'in_team', value: team2 }]))).toEqual(['da2', 'dd'])
      expect(keysOf(deal, await ids('admin', 'deal', [{ field: 'account_id', ref_field: 'ico', operator: 'is_not_empty' }]))).toEqual(['da1', 'dc'])
      expect(keysOf(deal, await ids('admin', 'deal', [{ field: 'primary_contact_id', ref_field: 'email', operator: 'is_empty' }]))).toEqual(['da2'])
      expect(keysOf(deal, await ids('admin', 'deal', [{ field: 'primary_contact_id', ref_field: 'owner_id', operator: 'eq', value: A }]))).toEqual(['da1'])
    })

    it('aktivita přes obchod, lead, kontakt a firmu', async () => {
      expect(keysOf(act, await ids('admin', 'activity', [{ field: 'deal_id', ref_field: 'stage_id', operator: 'eq', value: stages.Nabídka }]))).toEqual(['on_da2'])
      expect(keysOf(act, await ids('admin', 'activity', [{ field: 'deal_id', ref_field: 'status', operator: 'eq', value: 'open' }]))).toEqual(['on_da1', 'on_da2', 'on_dc'])
      expect(keysOf(act, await ids('admin', 'activity', [{ field: 'lead_id', ref_field: 'source', operator: 'in', value: ['referral', 'eshop'] }]))).toEqual(['on_free', 'on_lc'])
      expect(keysOf(act, await ids('admin', 'activity', [{ field: 'contact_id', ref_field: 'owner_id', operator: 'eq', value: C }]))).toEqual(['on_kc'])
      expect(keysOf(act, await ids('admin', 'activity', [{ field: 'account_id', ref_field: 'name', operator: 'starts_with', value: 'gam' }]))).toEqual(['on_da2'])
    })

    it('úkol přes lead, obchod a firmu', async () => {
      expect(keysOf(task, await ids('admin', 'task', [{ field: 'lead_id', ref_field: 'source', operator: 'eq', value: 'web' }]))).toEqual(['on_la'])
      expect(keysOf(task, await ids('admin', 'task', [{ field: 'deal_id', ref_field: 'owner_id', operator: 'eq', value: C }]))).toEqual(['on_dc'])
      expect(keysOf(task, await ids('admin', 'task', [{ field: 'account_id', ref_field: 'owner_id', operator: 'is_current_user' }]))).toEqual([])
      expect(keysOf(task, await ids('a', 'task', [{ field: 'account_id', ref_field: 'owner_id', operator: 'is_current_user' }]))).toEqual(['on_alfa'])
    })

    it('filtr přes odkaz se kombinuje s ostatními filtry a funguje v souhrnu i ve filtrech spuštění', async () => {
      const r = await result('admin', { entity: 'deal', kind: 'summary', groupings: [{ field: 'account_id' }], aggregates: [{ function: 'count' }], filters: [{ field: 'account_id', ref_field: 'status', operator: 'eq', value: 'active' }] }, [{ field: 'owner_id', operator: 'eq', value: C }])
      expect(r.rows.map((row) => [row.cells[0].label, row.cells[1]])).toEqual([['Alfa', 1]])
    })
  })

  describe('rozsah dat odkazované entity pro každou roli z ADR-104', () => {
    const active = [{ field: 'account_id', ref_field: 'status', operator: 'eq', value: 'active' }]

    it('obchodník: vlastní obchod u cizí firmy přes odkaz nesplní žádnou podmínku, ani negaci', async () => {
      expect(keysOf(deal, await ids('a', 'deal', []))).toEqual(['da1', 'da2'])
      expect(keysOf(deal, await ids('a', 'deal', active))).toEqual(['da1'])
      for (const flt of [
        { operator: 'ne', ref_field: 'status', value: 'archived' },
        { operator: 'not_in', ref_field: 'status', value: ['archived'] },
        { operator: 'is_empty', ref_field: 'ico' },
        { operator: 'is_not_empty', ref_field: 'name' },
        { operator: 'eq', ref_field: 'owner_id', value: C },
      ]) {
        const found = keysOf(deal, await ids('a', 'deal', [{ field: 'account_id', ...flt }]))
        expect(found, JSON.stringify(flt)).not.toContain('da2')
      }
    })

    it('obchodník nezjistí, zda firma mimo jeho rozsah s danou hodnotou existuje: odpověď je stejná s ní i bez ní', async () => {
      const probe = (name: string) => result('a', { entity: 'deal', kind: 'summary', aggregates: [{ function: 'count' }], filters: [{ field: 'account_id', ref_field: 'name', operator: 'eq', value: name }] })
      const exists = await probe('Gama')
      const missing = await probe('Neexistuje')
      expect(exists.total!.cells).toEqual([0])
      expect(missing.total!.cells).toEqual(exists.total!.cells)
      // Ani kontakt mimo rozsah u vlastního obchodu, ani cizí lead u vlastní aktivity a úkolu.
      expect(await ids('a', 'deal', [{ field: 'primary_contact_id', ref_field: 'email', operator: 'is_empty' }])).toEqual([])
      expect(keysOf(act, await ids('a', 'activity', [{ field: 'lead_id', ref_field: 'source', operator: 'is_not_empty' }]))).toEqual(['on_free'])
      expect(keysOf(act, await ids('a', 'activity', [{ field: 'deal_id', ref_field: 'status', operator: 'eq', value: 'open' }]))).toEqual(['on_da1', 'on_da2'])
      expect(keysOf(task, await ids('a', 'task', [{ field: 'lead_id', ref_field: 'status', operator: 'eq', value: 'new' }]))).toEqual(['on_la'])
      expect(keysOf(task, await ids('a', 'task', [{ field: 'account_id', ref_field: 'status', operator: 'is_not_empty' }]))).toEqual(['on_alfa'])
    })

    it('manažer: firmy svého týmu ano, firma jiného týmu ne', async () => {
      expect(keysOf(deal, await ids('m', 'deal', []))).toEqual(['da1', 'da2', 'db'])
      expect(keysOf(deal, await ids('m', 'deal', active))).toEqual(['da1', 'db'])
    })

    it('admin, service a bi mají rozsah vše a vidí obchody u všech firem', async () => {
      for (const who of ['admin', 'svc', 'bi']) expect(keysOf(deal, await ids(who, 'deal', active)), who).toEqual(['da1', 'da2', 'db', 'dc'])
    })

    it('readonly spustí uložený report firmy s filtrem přes odkaz ve svém rozsahu, legal reporty nemá', async () => {
      const created = await req('POST', '/v1/reports', 'admin', { name: 'Obchody aktivních firem', visibility: 'company', definition: { entity: 'deal', kind: 'tabular', columns: ['id'], filters: active } })
      expect(created.statusCode, created.body).toBe(201)
      const run = (who: string) => req('POST', `/v1/reports/${created.json().id}/run`, who)
      const byRo = (await run('ro')).json()
      expect(keysOf(deal, byRo.rows.map((r: { cells: { id: string }[] }) => r.cells[0]!.id))).toEqual(['da1', 'da2', 'db', 'dc'])
      const byA = (await run('a')).json()
      expect(keysOf(deal, byA.rows.map((r: { cells: { id: string }[] }) => r.cells[0]!.id))).toEqual(['da1'])
      expect((await run('legal')).statusCode).toBe(403)
    })

    it('service bez crm:leads:read dostane u filtru přes lead 403 s auditem, bi bez úkolů také', async () => {
      const res = await preview('svc', { entity: 'task', kind: 'tabular', columns: ['id'], filters: [{ field: 'lead_id', ref_field: 'source', operator: 'eq', value: 'web' }] })
      expect(res.statusCode).toBe(403)
      const denied = await t.db.selectFrom('platform.audit_events').select('changed_fields').where('actor_id', '=', SVC).where('action', '=', 'permission.denied').execute()
      expect(denied.map((d) => d.changed_fields)).toContainEqual(['crm:leads:read'])
      expect((await preview('bi', { entity: 'task', kind: 'tabular', columns: ['id'], filters: [{ field: 'deal_id', ref_field: 'status', operator: 'eq', value: 'open' }] })).statusCode).toBe(403)
      // bi přes aktivitu na lead smí, leady čte.
      expect((await preview('bi', { entity: 'activity', kind: 'tabular', columns: ['id'], filters: [{ field: 'lead_id', ref_field: 'source', operator: 'eq', value: 'web' }] })).statusCode).toBe(200)
    })
  })

  describe('osobní údaje a validace', () => {
    it('osobní údaj přes odkaz jde filtrovat jen jako prázdný nebo vyplněný, v náhledu, uložení i filtru spuštění', async () => {
      const byName = { field: 'primary_contact_id', ref_field: 'last_name', operator: 'eq', value: 'Adamová' }
      const res = await preview('admin', { entity: 'deal', kind: 'tabular', columns: ['id'], filters: [byName] })
      expect([res.statusCode, res.json().errors?.[0]?.field]).toEqual([422, 'definition.filters.0.operator'])
      const saved = await req('POST', '/v1/reports', 'a', { name: 'Podle jména', visibility: 'private', definition: { entity: 'deal', kind: 'tabular', columns: ['id'], filters: [byName] } })
      expect([saved.statusCode, saved.json().errors?.[0]?.field]).toEqual([422, 'definition.filters.0.operator'])
      const ok = await req('POST', '/v1/reports', 'a', { name: 'S kontaktem', visibility: 'private', definition: { entity: 'deal', kind: 'tabular', columns: ['id'], filters: [{ field: 'primary_contact_id', ref_field: 'email', operator: 'is_not_empty' }] } })
      expect(ok.statusCode, ok.body).toBe(201)
      const run = await req('POST', `/v1/reports/${ok.json().id}/run`, 'a', { filters: [{ field: 'primary_contact_id', ref_field: 'phone', operator: 'contains', value: '777' }] })
      expect([run.statusCode, run.json().errors?.[0]?.field]).toEqual([422, 'filters.0.operator'])
      for (const [entity, f] of [['activity', 'lead_id'], ['task', 'lead_id'], ['activity', 'contact_id']] as const) {
        const r = await preview('admin', { entity, kind: 'tabular', columns: ['id'], filters: [{ field: f, ref_field: f === 'lead_id' ? 'company_name' : 'first_name', operator: 'starts_with', value: 'X' }] })
        expect(r.statusCode, `${entity}.${f}`).toBe(422)
      }
    })

    it('odkaz bez filter_through, neznámé pole odkazu a operátor mimo jeho typ vrací 422 s cestou', async () => {
      const bad = async (filter: object) => {
        const res = await preview('admin', { entity: 'deal', kind: 'tabular', columns: ['id'], filters: [filter] })
        expect(res.statusCode, JSON.stringify(filter)).toBe(422)
        return res.json().errors[0].field
      }
      expect(await bad({ field: 'stage_id', ref_field: 'name', operator: 'eq', value: 'x' })).toBe('definition.filters.0.ref_field')
      expect(await bad({ field: 'owner_id', ref_field: 'name', operator: 'eq', value: 'x' })).toBe('definition.filters.0.ref_field')
      expect(await bad({ field: 'account_id', ref_field: 'neni', operator: 'eq', value: 'x' })).toBe('definition.filters.0.ref_field')
      expect(await bad({ field: 'account_id', ref_field: 'status', operator: 'contains', value: 'a' })).toBe('definition.filters.0.operator')
      expect(await bad({ field: 'account_id', ref_field: 'status', operator: 'eq', value: 'smazana' })).toBe('definition.filters.0.value')
      // Jen jedna úroveň: pole odkazované entity, které je samo odkazem, se porovná jako hodnota, dál nevede.
      expect(await bad({ field: 'account_id', ref_field: 'owner_id', operator: 'eq', value: 'neni-uuid' })).toBe('definition.filters.0.value')
    })

    it('audit spuštění nese pole přes odkaz jako odkaz.pole bez hodnot', async () => {
      const marker = 'Hodnota-ktera-nesmi-do-auditu'
      expect((await preview('b', { entity: 'deal', kind: 'tabular', columns: ['id'], filters: [{ field: 'account_id', ref_field: 'name', operator: 'eq', value: marker }] })).statusCode).toBe(200)
      const audit = await t.db.selectFrom('platform.audit_events').selectAll().where('actor_id', '=', B).where('action', '=', 'report.run').orderBy('occurred_at', 'desc').executeTakeFirstOrThrow()
      expect(audit.changed_fields).toEqual(['entity:deal', 'account_id', 'account_id.name', 'id'])
      expect(JSON.stringify(audit)).not.toContain(marker)
    })
  })

  describe('uložený report týmu s filtrem přes odkaz', () => {
    it('každý člen týmu ho spustí ve svém rozsahu, včetně rozsahu odkazované entity', async () => {
      const shared = await req('POST', '/v1/reports', 'm', { name: 'Úkoly k webovým leadům', visibility: 'team', team_id: team1, definition: { entity: 'task', kind: 'summary', aggregates: [{ function: 'count' }], filters: [{ field: 'lead_id', ref_field: 'source', operator: 'in', value: ['web', 'referral'] }] } })
      expect(shared.statusCode, shared.body).toBe(201)
      const total = async (who: string) => (await req('POST', `/v1/reports/${shared.json().id}/run`, who)).json().total.cells[0]
      // A vidí úkoly k vlastnímu leadu, k cizímu leadu obchodníka C ne. Manažer leady C také nevidí.
      expect(await total('a')).toBe(1)
      expect(await total('m')).toBe(1)
      expect(await total('b')).toBe(0)
    })
  })

  describe('kill switch modulů zdroje a odkazu (ADR-155)', () => {
    it('vypnuté úkoly: katalog je vynechá a report úkolů s filtrem přes odkaz vrací 503, aktivity běží dál', async () => {
      // Import závisí na úkolech, vypne se první (ADR-137).
      await flag('module.import', false)
      await flag('module.tasks', false)
      try {
        const c = (await req('GET', '/v1/reports/catalog', 'a')).json()
        expect(c.entities.map((e: { entity: string }) => e.entity)).not.toContain('task')
        const res = await preview('a', { entity: 'task', kind: 'tabular', columns: ['id'], filters: [{ field: 'deal_id', ref_field: 'status', operator: 'eq', value: 'open' }] })
        expect([res.statusCode, res.json().type]).toEqual([503, 'https://crm.example.cz/problems/module-disabled'])
        expect(keysOf(act, await ids('a', 'activity', [{ field: 'deal_id', ref_field: 'stage_id', operator: 'eq', value: stages.Nabídka }]))).toEqual(['on_da2'])
      } finally {
        await flag('module.tasks', true)
        await flag('module.import', true)
      }
    })

    it('vypnutý modul odkazované entity vrací 503 a katalog u odkazu filtr nenabídne', async () => {
      // Odkazované entity jsou dnes v nevypnutelných modulech. Pravidlo platí pro budoucí vazby, test vypne modul leadů
      // náhradou čtení flagů, jako by šel vypnout.
      const original = FeatureFlags.prototype.moduleEnabled
      const spy = vi.spyOn(FeatureFlags.prototype, 'moduleEnabled').mockImplementation(function (this: FeatureFlags, id: string) {
        return id === 'leads' ? Promise.resolve(false) : original.call(this, id)
      })
      try {
        const res = await preview('a', { entity: 'task', kind: 'tabular', columns: ['id'], filters: [{ field: 'lead_id', ref_field: 'source', operator: 'eq', value: 'web' }] })
        expect([res.statusCode, res.json().type]).toEqual([503, 'https://crm.example.cz/problems/module-disabled'])
        expect(res.json().detail).toContain('leads')
        const c = (await req('GET', '/v1/reports/catalog', 'a')).json()
        const taskFields = c.entities.find((e: { entity: string }) => e.entity === 'task').fields
        expect(taskFields.find((f: { key: string }) => f.key === 'lead_id').filter_through).toBe(false)
        expect(taskFields.find((f: { key: string }) => f.key === 'deal_id').filter_through).toBe(true)
      } finally {
        spy.mockRestore()
      }
    })
  })
})
