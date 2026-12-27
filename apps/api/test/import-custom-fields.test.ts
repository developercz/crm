import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import { contract, createTestApp, type TestApp } from './helpers.js'
import type { ImportConfig } from '../src/platform/config.js'
import { startFakeHubSpot, type FakeHubSpot, type FakeObject } from './fake-hubspot.js'
import { toDecimal } from '../src/modules/import/custom.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const ADMIN = randomUUID()
const SALES = randomUUID()
const MANAGER = randomUUID()

// Hodnoty zdroje, které nesmí být v problémech běhu, přehledu porušení, auditu ani událostech (ADR-143, ADR-198, ADR-204).
const VALUES = ['1980-05-17', 'Tajná poznámka', 'nezname-odvetvi', 'dvanact']

const obj = (id: string, properties: Record<string, string | null>, associations?: FakeObject['associations']): FakeObject => ({ id, properties, ...(associations ? { associations } : {}) })

describe('převod desetinného čísla zdroje (ADR-204)', () => {
  it('tečka i čárka, mezery, zaokrouhlení polovinou od nuly na počet míst, neplatné null', () => {
    expect(toDecimal('1 234,567', 2)).toBe('1234.57')
    expect(toDecimal('12', 0)).toBe('12')
    expect(toDecimal('12.5', 0)).toBe('13')
    expect(toDecimal('-0.005', 2)).toBe('-0.01')
    expect(toDecimal('-0.004', 2)).toBe('0.00')
    expect(toDecimal('1e3', 0)).toBeNull()
    expect(toDecimal('dvanact', 0)).toBeNull()
  })
})

describe.skipIf(!DATABASE_URL)('mapování vlastních polí v importu a přehled porušení pravidel (ADR-204)', () => {
  let t: TestApp
  let hs: FakeHubSpot
  const auth: Record<string, string> = {}
  let stageId: string
  const config = (): ImportConfig => ({ enabled: ['hubspot'], sources: { hubspot: { token: hs.token, baseUrl: hs.url } }, timeBudgetSeconds: 30, requestTimeoutMs: 2000 })
  const req = (method: string, url: string, who: string, payload?: object, ifMatch?: string) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: auth[who]!, ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) },
      ...(payload ? { payload } : {}),
    })
  const getRun = async (id: string) => (await req('GET', `/v1/import/runs/${id}`, 'admin')).json()
  const issues = async (id: string) => (await req('GET', `/v1/import/runs/${id}/issues?limit=200`, 'admin')).json().items as { object: string; source_id: string | null; field: string | null; code: string; severity: string }[]
  const runToEnd = async (id: string) => {
    for (let i = 0; i < 30; i++) {
      await t.scheduler.run('import.runner')
      const r = await getRun(id)
      if (!['queued', 'running'].includes(r.status)) return r
    }
    throw new Error('běh importu neskončil')
  }
  const start = async (payload: object) => {
    const res = await req('POST', '/v1/import/runs', 'admin', { source: 'hubspot', ...payload })
    expect(res.statusCode, res.body).toBe(202)
    return res.json() as { id: string }
  }
  const field = async (body: object) => {
    const r = await req('POST', '/v1/settings/custom-fields', 'admin', body)
    expect(r.statusCode, r.body).toBe(201)
    return r.json() as { id: string; version: number }
  }
  const baseMapping = () => ({
    deal_stages: [{ source_pipeline_id: 'default', source_stage_id: 'qualified', stage_id: stageId }],
    lead_stages: [{ source_pipeline_id: 'lead', source_stage_id: 'NEW', status: 'new' }, { source_pipeline_id: 'lead', source_stage_id: '_none', status: 'new' }],
    owners: [{ source_owner_id: '501', user_id: SALES }, { source_owner_id: '502', user_id: MANAGER }],
    ico_property: null,
  })
  const CUSTOM = [
    { object: 'accounts', source_property: 'industry', field_key: 'obor', value_map: [{ source_value: 'TECH', code: 'it' }, { source_value: 'ENERGY', code: 'energetika' }] },
    { object: 'accounts', source_property: 'licences', field_key: 'licence' },
    { object: 'accounts', source_property: 'founded', field_key: 'zalozeno' },
    { object: 'accounts', source_property: 'account_manager', field_key: 'spravce' },
    { object: 'accounts', source_property: 'legacy', field_key: 'stare' },
    { object: 'contacts', source_property: 'birth', field_key: 'narozeni' },
    { object: 'contacts', source_property: 'vip', field_key: 'vip' },
    { object: 'contacts', source_property: 'tags', field_key: 'stitky' },
    { object: 'contacts', source_property: 'note', field_key: 'poznamka' },
    { object: 'leads', source_property: 'budget_band', field_key: 'pasmo', value_map: [{ source_value: 'B', code: 'b' }] },
    { object: 'deals', source_property: 'budget', field_key: 'rozpocet' },
    { object: 'deals', source_property: 'partner_company', field_key: 'partner' },
    { object: 'deals', source_property: 'last_touch', field_key: 'kontakt_v' },
  ]
  let mappingVersion = 0
  let obligatoryRuleId: string

  beforeAll(async () => {
    hs = await startFakeHubSpot({
      dealPipelines: [{ id: 'default', label: 'Prodej', stages: [{ id: 'qualified', label: 'Kvalifikace', metadata: { probability: '0.2', isClosed: 'false' } }] }],
      leadStatuses: [{ label: 'Nový', value: 'NEW' }],
      owners: [{ id: '501', firstName: 'Jana' }, { id: '502', firstName: 'Petr' }],
      properties: { companies: [{ name: 'industry', label: 'Odvětví', type: 'enumeration', options: [{ label: 'Technologie', value: 'TECH' }] }], contacts: [], deals: [] },
      objects: {
        companies: [
          obj('c1', { name: 'Alfa', hubspot_owner_id: '501', industry: 'TECH', licences: '1 234,5', founded: '1999-12-31T00:00:00Z', account_manager: '502', legacy: 'x' }),
          obj('c2', { name: 'Beta', hubspot_owner_id: '501', industry: 'nezname-odvetvi', licences: 'dvanact', founded: 'neplatne', account_manager: '999', legacy: null }),
          obj('c3', { name: 'Gama', hubspot_owner_id: '501', industry: null, licences: null, founded: null, account_manager: null }),
        ],
        contacts: [
          obj('k1', { firstname: 'Eva', lastname: 'Malá', birth: '1980-05-17', vip: 'Yes', tags: 'a; b ;a', note: 'Tajná poznámka', hubspot_owner_id: '501' }, { companies: [{ id: 'c1' }] }),
          obj('k2', { firstname: 'Jan', lastname: 'Dlouhý', birth: null, vip: 'mozna', tags: 'a;neni', note: 'x'.repeat(40), hubspot_owner_id: '501' }),
          // Kontakt ve fázi lead je lead CRM a jeho vlastnosti se mapují na pole leadu (ADR-160).
          obj('k3', { firstname: 'Lucie', lastname: 'Leadová', lifecyclestage: 'lead', hs_lead_status: 'NEW', budget_band: 'B', vip: 'true', hubspot_owner_id: '501' }),
        ],
        deals: [
          obj('d1', { dealname: 'Dodávka', amount: '100', deal_currency_code: 'EUR', pipeline: 'default', dealstage: 'qualified', budget: '2500.505', partner_company: 'c3', last_touch: '1767225600000', hubspot_owner_id: '501' }, { companies: [{ id: 'c1' }] }),
          obj('d2', { dealname: 'Servis', amount: '100', deal_currency_code: null, pipeline: 'default', dealstage: 'qualified', budget: null, partner_company: 'neni', last_touch: null, hubspot_owner_id: '501' }, { companies: [{ id: 'c2' }] }),
        ],
        calls: [],
        emails: [],
        meetings: [],
        notes: [],
        tasks: [],
      },
    })
    t = await createTestApp(DATABASE_URL!, { importConfig: config() })
    auth.admin = await t.signIn(ADMIN, ['admin'])
    auth.sales = await t.signIn(SALES, ['sales'])
    auth.manager = await t.signIn(MANAGER, ['manager'])
    const pipeline = (await req('POST', '/v1/pipelines', 'admin', { name: 'Import', stages: [{ name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10 }, { name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 40, is_won: true }, { name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 50, is_lost: true }] })).json()
    stageId = pipeline.stages[0].id
    const options = (codes: string[]) => codes.map((code) => ({ code, label: code }))
    await field({ entity: 'account', key: 'obor', type: 'picklist', label: 'Obor', options: options(['it', 'energetika']) })
    await field({ entity: 'account', key: 'licence', type: 'number', label: 'Licence', scale: 0 })
    await field({ entity: 'account', key: 'zalozeno', type: 'date', label: 'Založeno' })
    await field({ entity: 'account', key: 'spravce', type: 'user', label: 'Správce' })
    // Výchozí hodnota se při importu nedoplní, protože ve zdroji nebyla (ADR-204).
    await field({ entity: 'account', key: 'segment', type: 'picklist', label: 'Segment', options: options(['smb', 'ent']), default_value: 'smb' })
    const stare = await field({ entity: 'account', key: 'stare', type: 'text', label: 'Staré' })
    await field({ entity: 'contact', key: 'narozeni', type: 'date', label: 'Narozeni', personal: true })
    await field({ entity: 'contact', key: 'vip', type: 'boolean', label: 'VIP' })
    await field({ entity: 'contact', key: 'stitky', type: 'multi_picklist', label: 'Štítky', options: options(['a', 'b']) })
    await field({ entity: 'contact', key: 'poznamka', type: 'text', label: 'Poznámka', max_length: 20 })
    await field({ entity: 'lead', key: 'pasmo', type: 'picklist', label: 'Pásmo', options: options(['a', 'b']) })
    await field({ entity: 'deal', key: 'rozpocet', type: 'money', label: 'Rozpočet' })
    await field({ entity: 'deal', key: 'partner', type: 'record', label: 'Partner', ref_entity: 'account' })
    await field({ entity: 'deal', key: 'kontakt_v', type: 'datetime', label: 'Poslední kontakt' })

    // Mapování: chyby cílového pole, zdvojení a mapy hodnot vrací 422 s cestou.
    const bad = await req('PUT', '/v1/import/sources/hubspot/mapping', 'admin', {
      ...baseMapping(),
      custom_fields: [
        { object: 'accounts', source_property: 'x', field_key: 'neni' },
        { object: 'accounts', source_property: 'a', field_key: 'licence', value_map: [{ source_value: 'x', code: 'y' }] },
        { object: 'accounts', source_property: 'b', field_key: 'licence' },
        { object: 'accounts', source_property: 'c', field_key: 'obor', value_map: [{ source_value: 'T', code: 'it' }, { source_value: 'T', code: 'neni' }] },
      ],
    })
    expect(bad.statusCode).toBe(422)
    expect(bad.json().errors.map((e: { field: string }) => e.field).sort()).toEqual([
      'custom_fields[0].field_key',
      'custom_fields[1].value_map',
      'custom_fields[2].field_key',
      'custom_fields[3].value_map[1].code',
      'custom_fields[3].value_map[1].source_value',
    ])
    // Mapování bez custom_fields je platné a uloží prázdný seznam (zpětná kompatibilita zápisu).
    const plain = await req('PUT', '/v1/import/sources/hubspot/mapping', 'admin', baseMapping())
    expect(plain.statusCode, plain.body).toBe(200)
    expect(plain.json().custom_fields).toEqual([])
    const saved = await req('PUT', '/v1/import/sources/hubspot/mapping', 'admin', { ...baseMapping(), custom_fields: CUSTOM }, '"1"')
    expect(saved.statusCode, saved.body).toBe(200)
    expect(contract.validateSchema('ImportMapping', saved.json())).toEqual([])
    mappingVersion = saved.json().version
    // Pole archivované po uložení mapování: hodnota se při běhu nepřevede, záznam ano.
    expect((await req('PATCH', `/v1/settings/custom-fields/${stare.id}`, 'admin', { status: 'archived' }, `"${stare.version}"`)).statusCode).toBe(200)

    // Aktivní pravidla: firma bez oboru a obchod bez rozpočtu. Import je nevynucuje, přehled je spočítá.
    const rule = async (body: object) => {
      const r = await req('POST', '/v1/settings/validation-rules', 'admin', body)
      expect(r.statusCode, r.body).toBe(201)
      return r.json().id as string
    }
    obligatoryRuleId = await rule({ entity: 'account', name: 'Firma s oborem', operations: ['create', 'update'], condition: { field: 'custom.obor', op: 'is_empty' }, error_field: 'custom.obor', message: 'Doplňte obor' })
    await rule({ entity: 'deal', name: 'Obchod s rozpočtem', operations: ['create'], condition: { field: 'custom.rozpocet', op: 'is_empty' }, error_field: 'custom.rozpocet', message: 'Doplňte rozpočet' })
    // Pravidlo jen na úpravu se při založení nepočítá, neaktivní také ne.
    await rule({ entity: 'contact', name: 'Jen úprava', operations: ['update'], condition: { field: 'last_name', op: 'is_not_empty' }, error_field: 'last_name', message: 'x' })
    await rule({ entity: 'contact', name: 'Neaktivní', active: false, operations: ['create'], condition: { field: 'last_name', op: 'is_not_empty' }, error_field: 'last_name', message: 'x' })
  })
  afterAll(async () => {
    await t?.close()
    await hs?.close()
  })

  it('katalog zdroje nabídne vlastnosti objektů pro mapování', async () => {
    const r = await req('GET', '/v1/import/sources/hubspot/catalog', 'admin')
    expect(r.statusCode, r.body).toBe(200)
    expect(contract.validateSchema('ImportSourceCatalog', r.json())).toEqual([])
    expect(r.json().properties.accounts).toEqual([{ name: 'industry', label: 'Odvětví', type: 'enumeration', options: [{ value: 'TECH', label: 'Technologie' }] }])
  })

  it('zkušební běh: varování u nepřevedených hodnot bez hodnot, přehled porušení pravidel jen s počty', async () => {
    const before = Number((await sql<{ n: string }>`SELECT count(*) AS n FROM core.accounts`.execute(t.db)).rows[0]!.n)
    const run = await runToEnd((await start({ mode: 'dry_run' })).id)
    expect(run.status).toBe('completed')
    expect(contract.validateSchema('ImportRun', run)).toEqual([])
    expect(Number((await sql<{ n: string }>`SELECT count(*) AS n FROM core.accounts`.execute(t.db)).rows[0]!.n)).toBe(before)
    // Nepřevedená hodnota záznam nezastaví: všechny záznamy by vznikly.
    expect(run.counts.accounts).toMatchObject({ read: 3, created: 3, failed: 0 })
    expect(run.counts.contacts).toMatchObject({ created: 2, failed: 0 })
    expect(run.counts.leads).toMatchObject({ created: 1 })
    expect(run.counts.deals).toMatchObject({ created: 2, failed: 0 })
    const list = (await issues(run.id)).filter((i) => i.field?.startsWith('custom.'))
    expect(list.every((i) => i.severity === 'warning')).toBe(true)
    expect(list.map((i) => `${i.source_id}:${i.field}:${i.code}`).sort()).toEqual([
      'c1:custom.stare:api.import.hodnota_pole_neprevedena',
      'c2:custom.licence:api.import.hodnota_nejde_prevest',
      'c2:custom.obor:api.import.hodnota_neni_v_ciselniku',
      'c2:custom.spravce:api.import.vlastnik_nemapovany',
      'c2:custom.zalozeno:api.import.hodnota_nejde_prevest',
      'd2:custom.partner:api.import.zaznam_odkazu_nenalezen',
      'k2:custom.poznamka:api.import.hodnota_pole_neprevedena',
      'k2:custom.stitky:api.import.hodnota_neni_v_ciselniku',
      'k2:custom.vip:api.import.hodnota_nejde_prevest',
    ])
    // Odkaz obchodu d1 na firmu c3 ze dřívější stránky zkušebního běhu se nehlásí, ostrý běh ho převede.
    // Přehled: firmy c2 a c3 bez oboru. Obchody firem, které zkušební běh jen plánuje, nevznikly, proto je přehled nepočítá.
    // Pravidla jen na úpravu a neaktivní se nepočítají.
    expect(run.rule_violations.map((v: { name: string; entity: string; count: number }) => [v.entity, v.name, v.count])).toEqual([['account', 'Firma s oborem', 2]])
    const text = JSON.stringify([run, await issues(run.id)])
    for (const v of VALUES) expect(text).not.toContain(v)
  })

  it('ostrý běh uloží převedené hodnoty, nepřevedené vynechá, výchozí hodnoty nedoplní a nic nevyzradí do auditu ani událostí', async () => {
    const dry = (await req('GET', '/v1/import/runs?limit=1', 'admin')).json().items[0]
    expect(dry.mapping_version).toBe(mappingVersion)
    const live = await runToEnd((await start({ mode: 'live', dry_run_id: dry.id })).id)
    expect(live.status, JSON.stringify(live)).toBe('completed')
    expect(live.rule_violations).toEqual([])
    const custom = async (table: string, originId: string) =>
      (await sql<{ id: string; custom: Record<string, unknown> }>`SELECT id, custom FROM ${sql.raw(table)} WHERE origin_id = ${originId}`.execute(t.db)).rows[0]!
    const c1 = await custom('core.accounts', 'c1')
    expect(c1.custom).toEqual({ obor: 'it', licence: '1235', zalozeno: '1999-12-31', spravce: MANAGER })
    expect((await custom('core.accounts', 'c2')).custom).toEqual({})
    expect((await custom('core.contacts', 'k1')).custom).toEqual({ narozeni: '1980-05-17', vip: true, stitky: ['a', 'b'], poznamka: 'Tajná poznámka' })
    expect((await custom('core.contacts', 'k2')).custom).toEqual({})
    expect((await custom('leads.leads', 'k3')).custom).toEqual({ pasmo: 'b' })
    const c3 = await custom('core.accounts', 'c3')
    expect((await custom('deals.deals', 'd1')).custom).toEqual({ rozpocet: { amount: '2500.51', currency: 'EUR' }, partner: c3.id, kontakt_v: '2026-01-01T00:00:00.000Z' })
    // Hodnoty jsou čitelné přes API ve tvaru CustomValues.
    const deal = await req('GET', `/v1/deals/${(await custom('deals.deals', 'd1')).id}`, 'admin')
    expect(deal.json().custom.rozpocet).toEqual({ amount: '2500.51', currency: 'EUR' })
    // Audit importu nese názvy polí custom.<klíč> bez hodnot, události ani audit hodnoty nemají.
    const audit = (await sql<{ changed_fields: string[] }>`SELECT changed_fields FROM platform.audit_events WHERE entity_id = ${c1.id} AND action = 'account.imported'`.execute(t.db)).rows[0]!
    expect(audit.changed_fields).toEqual(expect.arrayContaining(['custom.obor', 'custom.licence']))
    const dump = JSON.stringify([
      (await sql`SELECT data FROM platform.outbox`.execute(t.db)).rows,
      (await sql`SELECT changed_fields, reason FROM platform.audit_events`.execute(t.db)).rows,
      await issues(live.id),
    ])
    for (const v of VALUES) expect(dump).not.toContain(v)
    // Pravidlo, které by import porušil, se uplatní až při další úpravě firmy (ADR-201).
    const c2 = await custom('core.accounts', 'c2')
    const row = (await req('GET', `/v1/accounts/${c2.id}`, 'admin')).json()
    const patch = await req('PATCH', `/v1/accounts/${c2.id}`, 'admin', { name: 'Beta 2' }, `"${row.version}"`)
    expect(patch.statusCode).toBe(422)
    expect(patch.json().errors[0].field).toBe('custom.obor')
    expect(obligatoryRuleId).toBeTruthy()
  })

  it('další zkušební běh započte obchod k převedené firmě, už převedené záznamy se nepočítají', async () => {
    hs.objects.deals!.push(obj('d3', { dealname: 'Nový', amount: '5', deal_currency_code: null, pipeline: 'default', dealstage: 'qualified', budget: null, hubspot_owner_id: '501' }, { companies: [{ id: 'c1' }] }))
    const run = await runToEnd((await start({ mode: 'dry_run' })).id)
    expect(run.counts.deals).toMatchObject({ created: 1, existing: 2 })
    expect(run.rule_violations).toEqual([{ rule_id: expect.any(String), entity: 'deal', name: 'Obchod s rozpočtem', count: 1 }])
  })
})
