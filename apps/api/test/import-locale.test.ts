import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { contract, createTestApp, type TestApp } from './helpers.js'
import type { ImportConfig } from '../src/platform/config.js'
import { startFakeHubSpot, type FakeHubSpot, type FakeObject } from './fake-hubspot.js'
import { toLocale } from '../src/modules/import/normalize.js'

// Jazyk komunikace v importu (ADR-238, ADR-253). HubSpot má standardní vlastnost kontaktu hs_language s hodnotami
// jako en-us nebo pt-br, leady z HubSpotu jsou kontakty. Import ji převede na BCP 47, nepřijatou hodnotu vynechá s varováním.
function databaseUrl(): string {
  const url = process.env.TEST_DATABASE_URL
  if (!url) throw new Error('Testy importu potřebují TEST_DATABASE_URL na Postgres 16')
  return url
}

const ADMIN = randomUUID()
const SALES = randomUUID()
const obj = (id: string, properties: Record<string, string | null>): FakeObject => ({ id, properties })

describe('převod jazyka komunikace na BCP 47 (ADR-253)', () => {
  it('jazyk a region v libovolném zápisu, mapa hodnot má přednost, jiné tvary null', () => {
    expect(toLocale('en-us')).toBe('en-US')
    expect(toLocale(' pt_BR ')).toBe('pt-BR')
    expect(toLocale('CS')).toBe('cs')
    expect(toLocale('zh-Hant')).toBeNull()
    expect(toLocale('es-419')).toBeNull()
    expect(toLocale('en;cs')).toBeNull()
    expect(toLocale('English')).toBeNull()
    expect(toLocale('English', [{ source_value: 'English', locale: 'en' }])).toBe('en')
    expect(toLocale('')).toBeNull()
    expect(toLocale(null)).toBeNull()
  })
})

describe('mapování a běh importu s jazykem komunikace (ADR-253)', () => {
  let t: TestApp
  let hs: FakeHubSpot
  const auth: Record<string, string> = {}
  let stageId: string
  const config = (): ImportConfig => ({ enabled: ['hubspot'], sources: { hubspot: { token: hs.token, baseUrl: hs.url } }, timeBudgetSeconds: 30, requestTimeoutMs: 2000 })
  const req = (method: string, url: string, payload?: object, ifMatch?: string) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: auth.admin!, ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) },
      ...(payload ? { payload } : {}),
    })
  const runToEnd = async (id: string) => {
    for (let i = 0; i < 30; i++) {
      await t.scheduler.run('import.runner')
      const r = (await req('GET', `/v1/import/runs/${id}`)).json()
      if (!['queued', 'running'].includes(r.status)) return r
    }
    throw new Error('běh importu neskončil')
  }
  const start = async (payload: object) => {
    const res = await req('POST', '/v1/import/runs', { source: 'hubspot', ...payload })
    expect(res.statusCode, res.body).toBe(202)
    return res.json() as { id: string }
  }
  const baseMapping = () => ({
    deal_stages: [{ source_pipeline_id: 'default', source_stage_id: 'qualified', stage_id: stageId }],
    lead_stages: [{ source_pipeline_id: 'lead', source_stage_id: 'NEW', status: 'new' }, { source_pipeline_id: 'lead', source_stage_id: '_none', status: 'new' }],
    owners: [{ source_owner_id: '501', user_id: SALES }],
    ico_property: null,
  })

  beforeAll(async () => {
    hs = await startFakeHubSpot({
      dealPipelines: [{ id: 'default', label: 'Prodej', stages: [{ id: 'qualified', label: 'Kvalifikace', metadata: { probability: '0.2', isClosed: 'false' } }] }],
      leadStatuses: [{ label: 'Nový', value: 'NEW' }],
      owners: [{ id: '501', firstName: 'Jana' }],
      objects: {
        companies: [],
        contacts: [
          obj('k1', { firstname: 'Eva', lastname: 'Anglická', hs_language: 'en-us', hubspot_owner_id: '501' }),
          obj('k2', { firstname: 'Jan', lastname: 'Český', hs_language: 'cs', hubspot_owner_id: '501' }),
          obj('k3', { firstname: 'Li', lastname: 'Tradiční', hs_language: 'zh-Hant', hubspot_owner_id: '501' }),
          obj('k4', { firstname: 'Ana', lastname: 'Bez jazyka', hs_language: null, hubspot_owner_id: '501' }),
          obj('k5', { firstname: 'Paul', lastname: 'Popisek', hs_language: 'Deutsch', hubspot_owner_id: '501' }),
          obj('k6', { firstname: 'Rui', lastname: 'Lead', lifecyclestage: 'lead', hs_lead_status: 'NEW', hs_language: 'pt-br', hubspot_owner_id: '501' }),
        ],
        deals: [],
        calls: [],
        emails: [],
        meetings: [],
        notes: [],
        tasks: [],
      },
    })
    t = await createTestApp(databaseUrl(), { importConfig: config() })
    auth.admin = await t.signIn(ADMIN, ['admin'])
    await t.signIn(SALES, ['sales'])
    const pipeline = (await req('POST', '/v1/pipelines', { name: 'Import jazyka', stages: [{ name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10 }, { name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 40, is_won: true }, { name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 50, is_lost: true }] })).json()
    stageId = pipeline.stages[0].id
  })
  afterAll(async () => {
    await t?.close()
    await hs?.close()
  })

  it('výchozí mapování HubSpotu čte hs_language, chyby mapy hodnot vrací 422 s cestou a null mapování vypne', async () => {
    const empty = await req('GET', '/v1/import/sources/hubspot/mapping')
    expect(empty.json().preferred_locale).toEqual({ contacts: { source_property: 'hs_language' }, leads: { source_property: 'hs_language' } })
    expect(contract.validateSchema('ImportMapping', empty.json())).toEqual([])
    const bad = await req('PUT', '/v1/import/sources/hubspot/mapping', {
      ...baseMapping(),
      preferred_locale: { contacts: { source_property: 'hs_language', value_map: [{ source_value: 'Deutsch', locale: 'de' }, { source_value: 'Deutsch', locale: 'de-AT' }] }, leads: null },
    })
    expect(bad.statusCode).toBe(422)
    expect(bad.json().errors.map((e: { field: string }) => e.field)).toEqual(['preferred_locale.contacts.value_map[1].source_value'])
    expect((await req('PUT', '/v1/import/sources/hubspot/mapping', { ...baseMapping(), preferred_locale: { contacts: { source_property: 'hs_language', value_map: [{ source_value: 'Deutsch', locale: 'deutsch' }] } } })).statusCode).toBe(422)
    // Bez preferred_locale se uloží výchozí hodnota zdroje výslovně.
    const plain = await req('PUT', '/v1/import/sources/hubspot/mapping', baseMapping())
    expect(plain.statusCode, plain.body).toBe(200)
    expect(plain.json().preferred_locale).toEqual({ contacts: { source_property: 'hs_language' }, leads: { source_property: 'hs_language' } })
    const off = await req('PUT', '/v1/import/sources/hubspot/mapping', { ...baseMapping(), preferred_locale: { contacts: null, leads: null } }, `"${plain.json().version}"`)
    expect(off.json().preferred_locale).toEqual({ contacts: null, leads: null })
    const saved = await req('PUT', '/v1/import/sources/hubspot/mapping', { ...baseMapping(), preferred_locale: { contacts: { source_property: 'hs_language', value_map: [{ source_value: 'Deutsch', locale: 'de' }] }, leads: { source_property: 'hs_language' } } }, `"${off.json().version}"`)
    expect(saved.statusCode, saved.body).toBe(200)
    expect(contract.validateSchema('ImportMapping', saved.json())).toEqual([])
    // Audit nese jen název změněné části mapování, ne hodnoty.
    const audit = await t.db.selectFrom('platform.audit_events').select('changed_fields').where('action', '=', 'import.mapping_replaced').orderBy('occurred_at', 'desc').limit(1).executeTakeFirstOrThrow()
    expect(audit.changed_fields).toEqual(['preferred_locale'])
  })

  it('zkušební běh hlásí nepřevedený jazyk jako varování bez hodnoty a ostrý běh převede ostatní záznamy s jazykem', async () => {
    const dry = await runToEnd((await start({ mode: 'dry_run', scope: { objects: ['contacts', 'leads'] } })).id)
    expect(dry.status, JSON.stringify(dry)).toBe('completed')
    expect(dry.counts.contacts).toMatchObject({ created: 5, failed: 0 })
    expect(dry.counts.leads).toMatchObject({ created: 1, failed: 0 })
    const issues = (await req('GET', `/v1/import/runs/${dry.id}/issues?limit=200`)).json().items as { source_id: string; field: string; code: string; severity: string }[]
    const locale = issues.filter((i) => i.field === 'preferred_locale')
    expect(locale.map((i) => `${i.source_id}:${i.severity}:${i.code}`)).toEqual(['k3:warning:api.import.jazyk_nejde_prevest'])
    expect(JSON.stringify(issues)).not.toContain('zh-Hant')
    // Zdroj dostal požadavek s vlastností jazyka.
    expect(hs.requests.some((r) => r.path.endsWith('/contacts') && (r.query.properties ?? '').split(',').includes('hs_language'))).toBe(true)

    const live = await runToEnd((await start({ mode: 'live', dry_run_id: dry.id })).id)
    expect(live.status, JSON.stringify(live)).toBe('completed')
    const contacts = await t.db.selectFrom('core.contacts').select(['origin_id', 'preferred_locale']).where('origin_system', 'like', 'hubspot:%').orderBy('origin_id').execute()
    expect(contacts).toEqual([
      { origin_id: 'k1', preferred_locale: 'en-US' },
      { origin_id: 'k2', preferred_locale: 'cs' },
      { origin_id: 'k3', preferred_locale: null },
      { origin_id: 'k4', preferred_locale: null },
      { origin_id: 'k5', preferred_locale: 'de' },
    ])
    const leads = await t.db.selectFrom('leads.leads').select(['origin_id', 'preferred_locale']).where('origin_system', 'like', 'hubspot:%').execute()
    expect(leads).toEqual([{ origin_id: 'k6', preferred_locale: 'pt-BR' }])
  })
})
