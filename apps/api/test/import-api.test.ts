import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { contract, createTestApp, type TestApp } from './helpers.js'
import type { ImportConfig } from '../src/platform/config.js'
import { startFakeHubSpot, type FakeHubSpot } from './fake-hubspot.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const ADMIN = randomUUID()
const SALES = randomUUID()
const INACTIVE = randomUUID()

// Zdroj je zapnutý proti falešnému serveru HubSpot, pracovník v tomto souboru neběží.
const importConfig = (hs: FakeHubSpot, token = hs.token): ImportConfig => ({ enabled: ['hubspot'], sources: { hubspot: { token, baseUrl: hs.url } }, rateReserve: 0, timeBudgetSeconds: 5, requestTimeoutMs: 1000 })

describe.skipIf(!DATABASE_URL)('modul import: mapování a běhy přes API (ADR-143, ADR-146, ADR-147)', () => {
  let t: TestApp
  let hs: FakeHubSpot
  const auth: Record<string, string> = {}
  let pipeline: { id: string; stages: { id: string; name: string }[] }
  const stage = (name: string) => pipeline.stages.find((s) => s.name === name)!.id

  const req = (method: string, url: string, who: string, payload?: object, ifMatch?: string) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: auth[who]!, ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) },
      ...(payload ? { payload } : {}),
    })
  const mapping = (extra: object = {}) => ({ deal_stages: [], lead_stages: [], owners: [], ico_property: null, ...extra })

  beforeAll(async () => {
    hs = await startFakeHubSpot({ dealPipelines: [{ id: 'default', label: 'Prodej', stages: [{ id: 'appointmentscheduled', label: 'Schůzka', metadata: { probability: '0.2', isClosed: 'false' } }] }], owners: [{ id: '501', firstName: 'Jana', email: 'jana@example.cz' }] })
    t = await createTestApp(DATABASE_URL!, { importConfig: importConfig(hs) })
    auth.admin = await t.signIn(ADMIN, ['admin'])
    auth.sales = await t.signIn(SALES, ['sales'])
    await t.signIn(INACTIVE, ['sales'])
    await t.db.updateTable('platform.users').set({ active: false }).where('id', '=', INACTIVE).execute()
    pipeline = (
      await req('POST', '/v1/pipelines', 'admin', {
        name: 'Import',
        stages: [
          { name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10 },
          { name: 'Nabídka', probability: 0.4, forecast_category: 'best_case', order: 20, gates: [{ process_type: 'discount_approval', required_outcome: 'approved' }] },
          { name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 40, is_won: true },
          { name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 50, is_lost: true },
        ],
      })
    ).json()
  })
  afterAll(async () => {
    await t?.close()
    await hs?.close()
  })

  it('všechny operace importu vyžadují crm:settings:admin a odmítnutí se audituje (ADR-149)', async () => {
    const id = randomUUID()
    const calls: [string, string, object?][] = [
      ['GET', '/v1/import/sources'],
      ['GET', '/v1/import/sources/hubspot/catalog'],
      ['GET', '/v1/import/sources/hubspot/mapping'],
      ['PUT', '/v1/import/sources/hubspot/mapping', mapping()],
      ['POST', '/v1/import/runs', { source: 'hubspot', mode: 'dry_run' }],
      ['GET', '/v1/import/runs'],
      ['GET', `/v1/import/runs/${id}`],
      ['GET', `/v1/import/runs/${id}/issues`],
      ['POST', `/v1/import/runs/${id}/cancel`],
    ]
    for (const [method, url, body] of calls) expect((await req(method, url, 'sales', body, '"1"')).statusCode, `${method} ${url}`).toBe(403)
    const denied = await t.db.selectFrom('platform.audit_events').select('entity_id').where('action', '=', 'permission.denied').where('actor_id', '=', SALES).execute()
    expect(denied.map((d) => d.entity_id)).toEqual(expect.arrayContaining(['listImportSources', 'createImportRun', 'cancelImportRun']))
  })

  it('zdroje bez tajemství, mapování ve verzi 0 bez uložení', async () => {
    const sources = await req('GET', '/v1/import/sources', 'admin')
    expect(sources.statusCode).toBe(200)
    expect(sources.json().items).toEqual([
      { source: 'hubspot', enabled: true, configured: true, mapping_version: 0 },
      { source: 'salesforce', enabled: false, configured: false, mapping_version: 0 },
    ])
    expect(JSON.stringify(sources.json())).not.toContain(hs.token)
    const m = await req('GET', '/v1/import/sources/hubspot/mapping', 'admin')
    expect(m.headers.etag).toBe('"0"')
    expect(contract.validateSchema('ImportMapping', m.json())).toEqual([])
    expect(m.json()).toMatchObject({ version: 0, deal_stages: [], changed_by: null })
    expect((await req('GET', '/v1/import/sources/pipedrive/mapping', 'admin')).statusCode).toBe(422)
  })

  it('katalog zdroje se čte živě a nic neukládá, odmítnutý token vrací 502 bez textu zdroje', async () => {
    const res = await req('GET', '/v1/import/sources/hubspot/catalog', 'admin')
    expect(res.statusCode).toBe(200)
    expect(contract.validateSchema('ImportSourceCatalog', res.json())).toEqual([])
    expect(res.json()).toMatchObject({ source: 'hubspot', account_id: '4242', currency: 'CZK', owners: [{ id: '501', name: 'Jana', email: 'jana@example.cz', archived: false }] })
    expect(res.json().deal_pipelines[0].stages[0]).toEqual({ id: 'appointmentscheduled', label: 'Schůzka', archived: false, closed: false, won: null, probability: 0.2 })
    const other = await createTestApp(DATABASE_URL!, { importConfig: importConfig(hs, 'jiny-token') })
    try {
      const admin = await other.signIn(randomUUID(), ['admin'])
      const bad = await other.app.inject({ method: 'GET', url: '/v1/import/sources/hubspot/catalog', headers: { authorization: admin } })
      expect(bad.statusCode).toBe(502)
      expect(bad.json().detail).toContain('source_unauthorized')
      expect(bad.body).not.toContain('INVALID_AUTHENTICATION')
    } finally {
      await other.close()
    }
  })

  it('mapování odmítne neexistující, archivovanou a uzavřenou fázi, zdvojení, neaktivního uživatele a diskvalifikaci bez důvodu', async () => {
    const put = (body: object) => req('PUT', '/v1/import/sources/hubspot/mapping', 'admin', mapping(body))
    const fields = async (body: object) => {
      const res = await put(body)
      expect(res.statusCode).toBe(422)
      return res.json().errors.map((e: { field: string }) => e.field)
    }
    expect(await fields({ deal_stages: [{ source_pipeline_id: 'p', source_stage_id: 's', stage_id: randomUUID() }] })).toEqual(['deal_stages[0].stage_id'])
    expect(await fields({ deal_stages: [{ source_pipeline_id: 'p', source_stage_id: 's', stage_id: stage('Vyhráno') }] })).toEqual(['deal_stages[0].stage_id'])
    expect(
      await fields({
        deal_stages: [
          { source_pipeline_id: 'p', source_stage_id: 's', stage_id: stage('Kvalifikace') },
          { source_pipeline_id: 'p', source_stage_id: 's', stage_id: stage('Nabídka') },
        ],
      }),
    ).toEqual(['deal_stages[1].source_stage_id'])
    expect(await fields({ owners: [{ source_owner_id: '1', user_id: INACTIVE }] })).toEqual(['owners[0].user_id'])
    expect(await fields({ lead_stages: [{ source_pipeline_id: 'l', source_stage_id: 'x', status: 'disqualified' }] })).toEqual(['lead_stages[0].disqualification_reason_code'])
    expect(await fields({ lead_stages: [{ source_pipeline_id: 'l', source_stage_id: 'x', status: 'new', disqualification_reason_code: 'lost' }] })).toEqual(['lead_stages[0].disqualification_reason_code'])
    expect((await put({ lead_stages: [{ source_pipeline_id: 'l', source_stage_id: 'x', status: 'converted' }] })).statusCode).toBe(422)
    expect(await t.db.selectFrom('import.mappings').selectAll().execute()).toEqual([])
  })

  it('uložení zvýší verzi, fáze s branou projde (ADR-147), další uložení vyžaduje If-Match a audit nenese hodnoty', async () => {
    const body = mapping({
      deal_stages: [{ source_pipeline_id: 'default', source_stage_id: 'appointmentscheduled', stage_id: stage('Nabídka') }],
      lead_stages: [{ source_pipeline_id: 'lp', source_stage_id: 'bad', status: 'disqualified', disqualification_reason_code: 'lost' }],
      owners: [{ source_owner_id: '501', user_id: SALES }],
      ico_property: 'ico_cz',
    })
    const first = await req('PUT', '/v1/import/sources/hubspot/mapping', 'admin', body)
    expect(first.statusCode).toBe(200)
    expect(first.headers.etag).toBe('"1"')
    expect(first.json()).toMatchObject({ version: 1, changed_by: ADMIN, ico_property: 'ico_cz' })
    expect((await req('PUT', '/v1/import/sources/hubspot/mapping', 'admin', body)).statusCode).toBe(428)
    expect((await req('PUT', '/v1/import/sources/hubspot/mapping', 'admin', body, '"7"')).statusCode).toBe(412)
    const second = await req('PUT', '/v1/import/sources/hubspot/mapping', 'admin', { ...body, ico_property: null }, '"1"')
    expect(second.json().version).toBe(2)
    const audit = await t.db.selectFrom('platform.audit_events').selectAll().where('action', '=', 'import.mapping_replaced').orderBy('occurred_at').execute()
    expect(audit.map((a) => [a.entity_id, a.changed_fields, a.reason])).toEqual([
      ['hubspot', ['deal_stages', 'lead_stages', 'owners', 'ico_property'], 'version:1'],
      ['hubspot', ['ico_property'], 'version:2'],
    ])
    expect(JSON.stringify(audit)).not.toContain('appointmentscheduled')
    expect(JSON.stringify(audit)).not.toContain('ico_cz')
  })

  it('zkušební běh s výchozím rozsahem, jeden aktivní běh, zrušení a ostrý běh jen ze zkušebního', async () => {
    const created = await req('POST', '/v1/import/runs', 'admin', { source: 'hubspot', mode: 'dry_run' })
    expect(created.statusCode).toBe(202)
    const run = created.json()
    expect(contract.validateSchema('ImportRun', run)).toEqual([])
    const today = new Date()
    expect(run).toMatchObject({ status: 'queued', mode: 'dry_run', mapping_version: 2, default_phone_prefix: '+420', created_by: ADMIN, scope: { objects: ['accounts', 'contacts', 'leads', 'deals', 'activities', 'tasks'], deals: 'open', attachments: false } })
    expect(run.scope.activities_since.slice(0, 4)).toBe(String(today.getUTCFullYear() - 2))
    expect((await req('POST', '/v1/import/runs', 'admin', { source: 'hubspot', mode: 'dry_run' })).statusCode).toBe(409)
    expect((await req('POST', '/v1/import/runs', 'admin', { source: 'hubspot', mode: 'live', dry_run_id: run.id })).statusCode).toBe(409)
    expect((await req('POST', `/v1/import/runs/${run.id}/cancel`, 'admin', undefined, '"9"')).statusCode).toBe(412)
    const cancelled = await req('POST', `/v1/import/runs/${run.id}/cancel`, 'admin', undefined, '"1"')
    expect(cancelled.json()).toMatchObject({ status: 'cancelled', version: 2 })
    expect((await req('POST', `/v1/import/runs/${run.id}/cancel`, 'admin', undefined, '"2"')).statusCode).toBe(409)
    expect((await req('POST', '/v1/import/runs', 'admin', { source: 'hubspot', mode: 'live' })).statusCode).toBe(422)
    expect((await req('POST', '/v1/import/runs', 'admin', { source: 'hubspot', mode: 'live', dry_run_id: run.id, scope: { objects: ['accounts'] } })).statusCode).toBe(422)
    expect((await req('POST', '/v1/import/runs', 'admin', { source: 'hubspot', mode: 'live', dry_run_id: run.id })).statusCode).toBe(409)
    expect((await req('POST', '/v1/import/runs', 'admin', { source: 'hubspot', mode: 'dry_run', scope: { attachments: true } })).statusCode).toBe(422)
    // Rezerva limitu API platí jen pro zdroj salesforce (C7).
    const reserve = await req('POST', '/v1/import/runs', 'admin', { source: 'hubspot', mode: 'dry_run', scope: { min_remaining_api_requests: 10 } })
    expect(reserve.statusCode).toBe(422)
    expect(reserve.json().errors).toMatchObject([{ field: 'scope.min_remaining_api_requests' }])
    expect((await req('POST', '/v1/import/runs', 'admin', { source: 'hubspot', mode: 'dry_run', default_owner_id: INACTIVE })).statusCode).toBe(422)
    // Zrušený zkušební běh nepublikuje událost, publikuje jen ostrý běh.
    expect(await t.db.selectFrom('platform.outbox').select('type').where('type', '=', 'import.run_completed').execute()).toEqual([])
    const list = await req('GET', '/v1/import/runs?status=cancelled', 'admin')
    expect(list.json().items.map((r: { id: string }) => r.id)).toEqual([run.id])
    expect((await req('GET', `/v1/import/runs/${run.id}/issues`, 'admin')).json()).toEqual({ items: [], next_cursor: null })
    expect((await req('GET', `/v1/import/runs/${randomUUID()}`, 'admin')).statusCode).toBe(404)
  })

  it('opakování založení a zrušení se stejným Idempotency-Key vrátí aktuální stav běhu (ADR-142)', async () => {
    const key = randomUUID()
    const post = (url: string, payload?: object, ifMatch?: string) =>
      t.app.inject({ method: 'POST', url, headers: { authorization: auth.admin!, 'idempotency-key': key, ...(ifMatch ? { 'if-match': ifMatch } : {}) }, ...(payload ? { payload } : {}) })
    const first = await post('/v1/import/runs', { source: 'hubspot', mode: 'dry_run' })
    expect(first.statusCode).toBe(202)
    expect(first.headers['idempotent-replayed']).toBeUndefined()
    const again = await post('/v1/import/runs', { source: 'hubspot', mode: 'dry_run' })
    expect(again.statusCode).toBe(202)
    expect(again.headers['idempotent-replayed']).toBe('true')
    expect(again.json().id).toBe(first.json().id)
    const cancelKey = randomUUID()
    const cancel = () => t.app.inject({ method: 'POST', url: `/v1/import/runs/${first.json().id}/cancel`, headers: { authorization: auth.admin!, 'idempotency-key': cancelKey, 'if-match': '"1"' } })
    expect((await cancel()).statusCode).toBe(200)
    const repeated = await cancel()
    expect(repeated.statusCode).toBe(200)
    expect(repeated.headers['idempotent-replayed']).toBe('true')
    expect(repeated.json()).toMatchObject({ status: 'cancelled', version: 2 })
    expect(repeated.headers.etag).toBe('"2"')
  })

  it('vypnutý zdroj vrací 409', async () => {
    const off = await createTestApp(DATABASE_URL!)
    try {
      const admin = await off.signIn(randomUUID(), ['admin'])
      const res = await off.app.inject({ method: 'POST', url: '/v1/import/runs', headers: { authorization: admin, 'idempotency-key': randomUUID() }, payload: { source: 'hubspot', mode: 'dry_run' } })
      expect(res.statusCode).toBe(409)
      expect((await off.app.inject({ method: 'GET', url: '/v1/import/sources/hubspot/catalog', headers: { authorization: admin } })).statusCode).toBe(409)
      const sources = await off.app.inject({ method: 'GET', url: '/v1/import/sources', headers: { authorization: admin } })
      expect(sources.json().items).toEqual([
        { source: 'hubspot', enabled: false, configured: false, mapping_version: 0 },
        { source: 'salesforce', enabled: false, configured: false, mapping_version: 0 },
      ])
    } finally {
      await off.close()
    }
  })
})
