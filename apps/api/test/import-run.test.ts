import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import { DEFAULT_LEGAL_ENTITY, contract, createTestApp, type TestApp } from './helpers.js'
import { importRunnerJob } from '../src/modules/import/pipeline.js'
import { importAdapters } from '../src/modules/import/index.js'
import type { ImportConfig } from '../src/platform/config.js'
import { startFakeHubSpot, type FakeHubSpot, type FakeObject } from './fake-hubspot.js'
import { testGateway } from './outbound-helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const ADMIN = randomUUID()
const APPROVER = randomUUID()
const SALES = randomUUID()
const RECENT = new Date(Date.now() - 30 * 86_400_000).toISOString()
const OLD = new Date(Date.now() - 900 * 86_400_000).toISOString()

// Osobní údaje testovacích dat, které se nesmí objevit v auditu, problémech ani událostech (ADR-143).
const PERSONAL = ['Eva', 'Malá', 'eva@example.cz', '777 123 456', '+420777123456', 'Nováček', 'dup@example.cz', 'Leadová', 'lucie@example.cz']

const obj = (id: string, properties: Record<string, string | null>, associations?: FakeObject['associations']): FakeObject => ({ id, properties, ...(associations ? { associations } : {}) })

function sourceData(): Record<string, FakeObject[]> {
  return {
    companies: [
      obj('c1', { name: 'Alfa s.r.o.', hubspot_owner_id: '501', ico_cz: '123 456 78' }),
      obj('c2', { name: null, hubspot_owner_id: '501' }),
      obj('c3', { name: 'Gama HS', hubspot_owner_id: '501', ico_cz: '87654321' }),
    ],
    contacts: [
      obj('k1', { firstname: 'Eva', lastname: 'Malá', email: 'Eva@Example.cz', phone: '777 123 456', hubspot_owner_id: '501' }, { companies: [{ id: 'c1', type: 'contact_to_company' }] }),
      obj('k2', { firstname: 'Bez', lastname: null, email: null, phone: null, hubspot_owner_id: '501' }),
      obj('k3', { firstname: 'Petr', lastname: 'Nováček', email: 'dup@example.cz', phone: 'nedostupný', hubspot_owner_id: '501' }),
      // Kontakt ve fázi životního cyklu lead je v CRM lead, ne kontakt (ADR-160).
      obj('k4', { firstname: 'Lucie', lastname: 'Leadová', email: 'lucie@example.cz', phone: null, company: null, lifecyclestage: 'lead', hs_lead_status: 'NEW', hubspot_owner_id: '501' }, { companies: [{ id: 'c1', type: 'contact_to_company' }] }),
    ],
    deals: [
      obj('d1', { dealname: 'Dodávka', amount: '1500.555', deal_currency_code: null, closedate: '2027-03-31T00:00:00Z', pipeline: 'default', dealstage: 'qualified', hubspot_owner_id: '501' }, { companies: [{ id: 'c1' }], contacts: [{ id: 'k1' }] }),
      obj('d2', { dealname: 'Pokročilý', amount: '90000', deal_currency_code: 'EUR', closedate: null, pipeline: 'default', dealstage: 'proposal', hubspot_owner_id: '501' }, { companies: [{ id: 'c1' }] }),
      obj('d3', { dealname: 'Vyhraný', amount: '10', deal_currency_code: null, closedate: null, pipeline: 'default', dealstage: 'closedwon', hubspot_owner_id: '501' }, { companies: [{ id: 'c1' }] }),
      // CHF není ve výchozí politice allowed_currencies (CZK a EUR), import obchod v ní odmítne (ADR-181).
      obj('d4', { dealname: 'Frankový', amount: '10', deal_currency_code: 'CHF', closedate: null, pipeline: 'default', dealstage: 'qualified', hubspot_owner_id: '501' }, { companies: [{ id: 'c1' }] }),
      obj('d5', { dealname: 'Bez firmy', amount: '10', deal_currency_code: null, closedate: null, pipeline: 'default', dealstage: 'qualified', hubspot_owner_id: '501' }),
    ],
    calls: [
      obj('call1', { hs_timestamp: RECENT, hs_call_title: 'Hovor s paní Malou', hs_call_body: `<p>Paní <b>Malá</b> volala</p>${'x'.repeat(2000)}`, hs_call_duration: '120000', hubspot_owner_id: '501' }, { contacts: [{ id: 'k1' }], deals: [{ id: 'd1' }] }),
      obj('call2', { hs_timestamp: OLD, hs_call_title: 'Starý hovor', hs_call_body: null, hs_call_duration: null, hubspot_owner_id: '501' }, { contacts: [{ id: 'k1' }] }),
    ],
    emails: [obj('e1', { hs_timestamp: RECENT, hs_email_subject: 'Nabídka', hs_email_text: 'Dobrý den, posílám nabídku. S pozdravem Eva Malá', hubspot_owner_id: '501' }, { contacts: [{ id: 'k1' }] })],
    meetings: [],
    notes: [
      obj('n1', { hs_timestamp: RECENT, hs_note_body: 'Poznámka k firmě', hubspot_owner_id: '501' }, { companies: [{ id: 'c1' }] }),
      obj('n2', { hs_timestamp: RECENT, hs_note_body: 'Poznámka k leadu', hubspot_owner_id: '501' }, { contacts: [{ id: 'k4' }] }),
    ],
    tasks: [
      obj('t1', { hs_task_subject: 'Zavolat zpět', hs_task_status: 'NOT_STARTED', hs_timestamp: '2027-01-15T09:00:00Z', hubspot_owner_id: '501' }, { deals: [{ id: 'd1' }] }),
      obj('t2', { hs_task_subject: 'Hotový', hs_task_status: 'COMPLETED', hs_timestamp: '2026-01-15T09:00:00Z', hubspot_owner_id: '501' }, { deals: [{ id: 'd1' }] }),
    ],
  }
}

describe.skipIf(!DATABASE_URL)('běh importu z HubSpotu (ADR-143, ADR-146, ADR-147)', () => {
  let t: TestApp
  let hs: FakeHubSpot
  const auth: Record<string, string> = {}
  let pipeline: { id: string; stages: { id: string; name: string }[] }
  let dupContactId: string
  let icoHolderId: string
  const stage = (name: string) => pipeline.stages.find((s) => s.name === name)!.id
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
  const dryThenLive = async (dryPayload: object = {}) => {
    const dry = await runToEnd((await start({ mode: 'dry_run', ...dryPayload })).id)
    expect(dry.status).toBe('completed')
    return { dry, live: await runToEnd((await start({ mode: 'live', dry_run_id: dry.id })).id) }
  }
  const domainCounts = async () => {
    const n = async (q: string) => Number((await sql.raw<{ n: string }>(`SELECT count(*) AS n FROM ${q}`).execute(t.db)).rows[0]!.n)
    return { accounts: await n('core.accounts'), contacts: await n('core.contacts'), leads: await n('leads.leads'), deals: await n('deals.deals'), activities: await n('activities.activities'), tasks: await n('tasks.tasks'), candidates: await n('dedupe.candidates') }
  }

  beforeAll(async () => {
    hs = await startFakeHubSpot({
      dealPipelines: [
        {
          id: 'default',
          label: 'Prodej',
          stages: [
            { id: 'qualified', label: 'Kvalifikace', metadata: { probability: '0.2', isClosed: 'false' } },
            { id: 'proposal', label: 'Nabídka', metadata: { probability: '0.6', isClosed: 'false' } },
            { id: 'closedwon', label: 'Vyhráno', metadata: { probability: '1.0', isClosed: 'true' } },
          ],
        },
      ],
      leadStatuses: [{ label: 'Nový', value: 'NEW' }],
      owners: [{ id: '501', firstName: 'Jana', email: 'jana@example.cz' }],
      objects: sourceData(),
      pageSize: 2,
    })
    t = await createTestApp(DATABASE_URL!, { importConfig: config() })
    auth.admin = await t.signIn(ADMIN, ['admin'])
    auth.approver = await t.signIn(APPROVER, ['admin'])
    auth.sales = await t.signIn(SALES, ['sales'])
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
    dupContactId = (await req('POST', '/v1/contacts', 'sales', { last_name: 'Existující', email: 'dup@example.cz', owner_id: SALES })).json().id
    icoHolderId = (await req('POST', '/v1/accounts', 'sales', { name: 'Gama CRM', ico: '87654321', owner_id: SALES })).json().id
    const mapping = await req('PUT', '/v1/import/sources/hubspot/mapping', 'admin', {
      deal_stages: [
        { source_pipeline_id: 'default', source_stage_id: 'qualified', stage_id: stage('Kvalifikace') },
        { source_pipeline_id: 'default', source_stage_id: 'proposal', stage_id: stage('Nabídka') },
      ],
      lead_stages: [
        { source_pipeline_id: 'lead', source_stage_id: 'NEW', status: 'new' },
        { source_pipeline_id: 'lead', source_stage_id: '_none', status: 'new' },
      ],
      owners: [{ source_owner_id: '501', user_id: SALES }],
      ico_property: 'ico_cz',
    })
    expect(mapping.statusCode).toBe(200)
    // Aktivní validační pravidla, která by odmítla každé založení firmy, kontaktu, leadu i obchodu. Import je nevyhodnocuje
    // (ADR-201), takže všechny ostatní testy běhu musí projít beze změny.
    for (const [entity, field] of [['account', 'name'], ['contact', 'last_name'], ['lead', 'last_name'], ['deal', 'name']] as const) {
      const r = await req('POST', '/v1/settings/validation-rules', 'admin', { entity, name: `Vše ${entity}`, operations: ['create'], condition: { field, op: 'is_not_empty' }, error_field: field, message: 'Zakládat ručně nejde' })
      expect(r.statusCode, r.body).toBe(201)
    }
  })
  afterAll(async () => {
    await t?.close()
    await hs?.close()
  })

  it('zkušební běh nezmění data, vrátí počty a problémy jen s klíči bez hodnot', async () => {
    const before = await domainCounts()
    const run = await runToEnd((await start({ mode: 'dry_run' })).id)
    expect(contract.validateSchema('ImportRun', run)).toEqual([])
    expect(run.status).toBe('completed')
    expect(run.source_account_id).toBe('4242')
    expect(await domainCounts()).toEqual(before)
    expect(run.counts.accounts).toMatchObject({ read: 3, created: 2, failed: 1, dedupe_candidates: 1 })
    expect(run.counts.contacts).toMatchObject({ read: 3, created: 2, failed: 1, dedupe_candidates: 1 })
    expect(run.counts.leads).toMatchObject({ read: 1, created: 1 })
    expect(run.counts.deals).toMatchObject({ read: 5, created: 2, out_of_scope: 1, failed: 2 })
    expect(run.counts.activities).toMatchObject({ read: 5, created: 4, out_of_scope: 1 })
    expect(run.counts.tasks).toMatchObject({ read: 2, created: 1, out_of_scope: 1 })
    const found = await issues(run.id)
    expect(found.map((i) => `${i.object}:${i.source_id}:${i.field}:${i.code}`).sort()).toEqual(
      [
        'accounts:c2:name:api.import.chybi_nazev',
        'accounts:c3:ico:api.import.ico_ma_jina_firma',
        'contacts:k2:last_name:api.import.chybi_prijmeni',
        'contacts:k3:phone:api.import.neplatny_telefon',
        'deals:d4:currency:api.import.nepodporovana_mena',
        'deals:d5:account_id:api.import.obchod_bez_firmy',
      ].sort(),
    )
    for (const i of found) expect(contract.validateSchema('ImportIssue', i)).toEqual([])
    const text = JSON.stringify(found)
    for (const p of PERSONAL) expect(text).not.toContain(p)
    expect(await t.db.selectFrom('import.run_planned').selectAll().execute()).toEqual([])
    expect(await t.db.selectFrom('platform.outbox').select('type').where('type', 'like', 'import.%').execute()).toEqual([])
  })

  it('ostrý běh založí záznamy s původem, jen jednu událost a audit bez osobních údajů, obchod ve fázi s branou podle ADR-147', async () => {
    const before = await domainCounts()
    const { live } = await dryThenLive()
    expect(live.status).toBe('completed')
    expect(live.counts.accounts).toMatchObject({ created: 2, failed: 1 })
    const after = await domainCounts()
    expect(after).toEqual({ ...before, accounts: before.accounts + 2, contacts: before.contacts + 2, leads: before.leads + 1, deals: before.deals + 2, activities: before.activities + 4, tasks: before.tasks + 1, candidates: before.candidates + 2 })

    const accounts = (await req('GET', '/v1/accounts?limit=200', 'admin')).json().items as { name: string; ico: string | null; owner_id: string; origin: unknown }[]
    expect(accounts.find((a) => a.name === 'Alfa s.r.o.')).toMatchObject({ ico: '12345678', owner_id: SALES, origin: { system: 'hubspot:4242', object: 'companies', id: 'c1' } })
    expect(accounts.find((a) => a.name === 'Gama HS')!.ico).toBeNull()
    const contacts = (await req('GET', '/v1/contacts?limit=200', 'admin')).json().items as { id: string; last_name: string; email: string | null; phone: string | null; account_name: string | null; origin: { id: string } | null }[]
    const eva = contacts.find((c) => c.origin?.id === 'k1')!
    expect(eva).toMatchObject({ last_name: 'Malá', email: 'eva@example.cz', phone: '+420777123456', account_name: 'Alfa s.r.o.' })
    expect(contacts.find((c) => c.origin?.id === 'k3')!.phone).toBeNull()
    for (const c of contacts) expect(contract.validateSchema('Contact', c)).toEqual([])

    const lead = (await req('GET', '/v1/leads?limit=200', 'admin')).json().items.find((l: { origin: { id: string } | null }) => l.origin?.id === 'k4')
    expect(lead).toMatchObject({ first_name: 'Lucie', last_name: 'Leadová', email: 'lucie@example.cz', company_name: 'Alfa s.r.o.', source: 'import', status: 'new', owner_id: SALES, origin: { system: 'hubspot:4242', object: 'contacts', id: 'k4' } })
    expect(contacts.some((c) => c.origin?.id === 'k4')).toBe(false)
    const leadActivities = (await req('GET', `/v1/activities?lead_id=${lead.id}`, 'admin')).json().items as { origin: { id: string } }[]
    expect(leadActivities.map((a) => a.origin.id)).toEqual(['n2'])

    const deals = (await req('GET', '/v1/deals?limit=200', 'admin')).json().items as { id: string; name: string; amount: { amount: string; currency: string }; stage_id: string; probability: number; primary_contact_id: string | null; origin: { id: string } | null; expected_close_date?: string }[]
    const d1 = deals.find((d) => d.origin?.id === 'd1')!
    expect(d1).toMatchObject({ amount: { amount: '1500.56', currency: 'CZK' }, stage_id: stage('Kvalifikace'), probability: 0.1, primary_contact_id: eva.id, expected_close_date: '2027-03-31' })
    const d2 = deals.find((d) => d.origin?.id === 'd2')!
    expect(d2).toMatchObject({ stage_id: stage('Nabídka'), amount: { amount: '90000.00', currency: 'EUR' } })
    const history = (await req('GET', `/v1/deals/${d2.id}/history`, 'admin')).json().items
    expect(history).toMatchObject([{ change_type: 'created', cause: 'import', actor_id: ADMIN, to_stage_id: stage('Nabídka') }])
    for (const h of history) expect(contract.validateSchema('DealHistoryEntry', h)).toEqual([])
    // Záznamy běhu patří do výchozího právního subjektu, volba subjektu pro běh přibude s G1 (ADR-176).
    for (const table of ['core.accounts', 'core.contacts', 'leads.leads', 'deals.deals'] as const) {
      const entities = await t.db.selectFrom(table).select('legal_entity_id').where('origin_system', '=', 'hubspot:4242').execute()
      expect(entities.length).toBeGreaterThan(0)
      expect(new Set(entities.map((e) => e.legal_entity_id))).toEqual(new Set([DEFAULT_LEGAL_ENTITY]))
    }
    const gated = await t.db.selectFrom('platform.audit_events').select(['entity_id', 'reason', 'actor_id']).where('action', '=', 'deal.imported_gated_stage').execute()
    expect(gated).toEqual([{ entity_id: d2.id, reason: `import_run:${live.id}`, actor_id: ADMIN }])

    const activities = (await req('GET', `/v1/activities?contact_id=${eva.id}`, 'admin')).json().items as { kind: string; subject?: string; body_snippet?: string; source_system: string; origin: { object: string; id: string } | null; duration_seconds: number | null }[]
    const call = activities.find((a) => a.origin?.id === 'call1')!
    expect(call).toMatchObject({ kind: 'call', source_system: 'crm', duration_seconds: 120, origin: { system: 'hubspot:4242', object: 'calls', id: 'call1' } })
    expect(call.body_snippet!.length).toBeLessThanOrEqual(1000)
    expect(call.body_snippet!.startsWith('Paní Malá volala')).toBe(true)
    expect(call.body_snippet).not.toContain('<')
    expect(activities.map((a) => a.origin?.id).sort()).toEqual(['call1', 'e1'])
    const task = (await req('GET', `/v1/tasks?deal_id=${d1.id}`, 'admin')).json().items
    expect(task).toMatchObject([{ title: 'Zavolat zpět', due_at: '2027-01-15T09:00:00.000Z', assignee_id: SALES, origin: { object: 'tasks', id: 't1' } }])

    // Shody jdou do fronty deduplikace: kontakt podle e-mailu a firma se stejným IČO (ADR-68).
    const candidates = await t.db.selectFrom('dedupe.candidates').select(['entity_type', 'candidate_id', 'status']).execute()
    expect(candidates).toEqual(expect.arrayContaining([
      { entity_type: 'contact', candidate_id: dupContactId, status: 'open' },
      { entity_type: 'account', candidate_id: icoHolderId, status: 'open' },
    ]))

    // Jediná událost importu za běh, žádné události jednotlivých záznamů (ADR-143).
    const events = await t.db.selectFrom('platform.outbox').select(['type', 'data', 'correlation_id']).where('occurred_at', '>=', new Date(live.started_at)).execute()
    expect(events.map((e) => e.type)).toEqual(['import.run_completed'])
    expect(events[0]!.data).toMatchObject({ run_id: live.id, source: 'hubspot', result: 'completed', stop_reason: null, counts: { deals: { created: 2 } } })
    const audit = JSON.stringify(await t.db.selectFrom('platform.audit_events').selectAll().where('occurred_at', '>=', new Date(live.created_at)).execute())
    for (const p of PERSONAL) expect(audit).not.toContain(p)
    expect(audit).toContain('import.run_completed')
  })

  it('import nevyhodnocuje validační pravidla, uživatelský zápis je vyhodnotí (ADR-201)', async () => {
    const rules = (await req('GET', '/v1/settings/validation-rules', 'admin')).json().items as { active: boolean }[]
    expect(rules.filter((r) => r.active)).toHaveLength(4)
    const accounts = (await req('GET', '/v1/accounts?limit=200', 'admin')).json().items as { origin: unknown }[]
    expect(accounts.filter((a) => a.origin !== null).length).toBeGreaterThan(0)
    const manual = await req('POST', '/v1/accounts', 'sales', { name: 'Ruční', owner_id: SALES })
    expect(manual.statusCode).toBe(422)
    expect(manual.json().errors).toEqual([{ field: 'name', message: 'Zakládat ručně nejde' }])
  })

  it('opakovaný běh nic nezdvojí a vše započte jako existující', async () => {
    const before = await domainCounts()
    const { dry, live } = await dryThenLive()
    for (const r of [dry, live]) {
      expect(r.counts.accounts).toMatchObject({ created: 0, existing: 2 })
      expect(r.counts.contacts).toMatchObject({ created: 0, existing: 2 })
      expect(r.counts.deals).toMatchObject({ created: 0, existing: 2 })
      expect(r.counts.activities).toMatchObject({ created: 0, existing: 4 })
      expect(r.counts.leads).toMatchObject({ created: 0, existing: 1 })
      expect(r.counts.tasks).toMatchObject({ created: 0, existing: 1 })
    }
    expect(await domainCounts()).toEqual(before)
  })

  it('ze zkušebního běhu jen jeden ostrý běh: další 409, zkušební běh ukazuje live_run_id, zrušený před zahájením se nepočítá (ADR-160)', async () => {
    const dry = await runToEnd((await start({ mode: 'dry_run', scope: { objects: ['accounts'] } })).id)
    expect(dry.live_run_id).toBeNull()
    // Ostrý běh zrušený dřív, než ho pracovník převzal, nic nezapsal a nový ostrý běh nebrání.
    const queued = await start({ mode: 'live', dry_run_id: dry.id })
    const q = await getRun(queued.id)
    expect((await req('POST', `/v1/import/runs/${queued.id}/cancel`, 'admin', undefined, `"${q.version}"`)).statusCode).toBe(200)
    expect((await getRun(dry.id)).live_run_id).toBeNull()
    const live = await runToEnd((await start({ mode: 'live', dry_run_id: dry.id })).id)
    expect(live.status).toBe('completed')
    expect(live.live_run_id).toBeNull()
    const again = await req('POST', '/v1/import/runs', 'admin', { source: 'hubspot', mode: 'live', dry_run_id: dry.id })
    expect(again.statusCode).toBe(409)
    expect(again.json().detail).toBe('Z tohoto zkušebního běhu už ostrý běh vznikl, pro další ostrý běh spusťte nový zkušební běh')
    const shown = await getRun(dry.id)
    expect(shown.live_run_id).toBe(live.id)
    expect(contract.validateSchema('ImportRun', shown)).toEqual([])
    const listed = (await req('GET', '/v1/import/runs?limit=200', 'admin')).json().items as { id: string; live_run_id: string | null }[]
    expect(listed.find((r) => r.id === dry.id)!.live_run_id).toBe(live.id)
    expect(listed.find((r) => r.id === queued.id)!.live_run_id).toBeNull()
    // Souběh rozhodne databáze: druhý ostrý běh ze stejného zkušebního odmítne jedinečný index i bez kontroly v kódu.
    const err = await sql`INSERT INTO import.runs (id, source, mode, status, scope, mapping, mapping_version, dry_run_id, default_phone_prefix, counts, created_by)
      VALUES (${randomUUID()}, 'hubspot', 'live', 'failed', '{}', '{}', 1, ${dry.id}, '+420', '{}', ${ADMIN})`.execute(t.db).catch((e) => e)
    expect([err.code, err.constraint]).toEqual(['23505', 'runs_one_live_per_dry'])
  })

  it('výmaz převedeného kontaktu smaže jeho problémy, původ zůstane a další běh osobu znovu nezaloží', async () => {
    const contacts = (await req('GET', '/v1/contacts?limit=200', 'admin')).json().items as { id: string; origin: { id: string } | null }[]
    const petr = contacts.find((c) => c.origin?.id === 'k3')!
    expect((await t.db.selectFrom('import.run_issues').select('id').where('source_id', '=', 'k3').execute()).length).toBeGreaterThan(0)
    const r = (await req('POST', '/v1/privacy/erasure-requests', 'admin', { subject_type: 'contact', subject_id: petr.id, reason_code: 'subject_request' })).json()
    expect((await req('POST', `/v1/privacy/erasure-requests/${r.id}/decision`, 'approver', { decision: 'approve' }, `"${r.version}"`)).statusCode).toBe(200)
    await t.deliver()
    expect((await req('GET', `/v1/privacy/erasure-requests/${r.id}`, 'admin')).json().status).toBe('completed')
    expect(await t.db.selectFrom('import.run_issues').select('id').where('source_id', '=', 'k3').execute()).toEqual([])
    const erased = (await req('GET', `/v1/contacts/${petr.id}`, 'admin')).json()
    expect(erased.anonymized_at).not.toBeNull()
    expect(erased.origin).toEqual({ system: 'hubspot:4242', object: 'contacts', id: 'k3' })
    const before = await domainCounts()
    const { live } = await dryThenLive({ scope: { objects: ['accounts', 'contacts'] } })
    expect(live.counts.contacts).toMatchObject({ created: 0, existing: 2 })
    expect((await domainCounts()).contacts).toBe(before.contacts)
  })

  it('krátkodobý limit 429 se počká a běh pokračuje', async () => {
    hs.scripted.push({ pathIncludes: '/crm/objects/2026-09/companies', status: 429, body: { status: 'error', errorType: 'RATE_LIMIT', message: 'limit', policyName: 'TEN_SECONDLY_ROLLING' }, headers: { 'X-HubSpot-RateLimit-Interval-Milliseconds': '50' } })
    const run = await runToEnd((await start({ mode: 'dry_run', scope: { objects: ['accounts'] } })).id)
    expect(run.status).toBe('completed')
    expect(run.counts.accounts.read).toBe(3)
    expect(hs.scripted).toEqual([])
  })

  it('denní limit zdroje běh zastaví a odmítnutý token ho ukončí jako failed', async () => {
    hs.scripted.push({ pathIncludes: '/crm/objects/2026-09/companies', status: 429, body: { status: 'error', errorType: 'RATE_LIMIT', message: 'limit', policyName: 'DAILY' } })
    const stopped = await runToEnd((await start({ mode: 'dry_run', scope: { objects: ['accounts'] } })).id)
    expect(stopped).toMatchObject({ status: 'stopped', stop_reason: 'source_daily_limit' })
    hs.scripted.push({ pathIncludes: '/account-info/', status: 401, body: { status: 'error', message: 'x', correlationId: 'c', category: 'INVALID_AUTHENTICATION' } })
    const failed = await runToEnd((await start({ mode: 'dry_run', scope: { objects: ['accounts'] } })).id)
    expect(failed).toMatchObject({ status: 'failed', error_code: 'source_unauthorized' })
  })

  it('nemapovaný vlastník: zkušební běh hlásí problém, ostrý zastaví, s výchozím vlastníkem projde', async () => {
    hs.objects.companies!.push(obj('c9', { name: 'Delta', hubspot_owner_id: '777' }))
    const dry = await runToEnd((await start({ mode: 'dry_run', scope: { objects: ['accounts'] } })).id)
    expect(dry.status).toBe('completed')
    expect((await issues(dry.id)).filter((i) => i.source_id === 'c9').map((i) => i.code)).toEqual(['api.import.vlastnik_nemapovany'])
    const before = await domainCounts()
    const live = await runToEnd((await start({ mode: 'live', dry_run_id: dry.id })).id)
    expect(live).toMatchObject({ status: 'stopped', stop_reason: 'unmapped_owner' })
    expect((await issues(live.id)).filter((i) => i.object === 'owner').map((i) => `${i.object}:${i.source_id}:${i.code}`)).toEqual(['owner:777:api.import.vlastnik_nemapovany'])
    expect(await domainCounts()).toEqual(before)
    const event = await t.db.selectFrom('platform.outbox').select('data').where('type', '=', 'import.run_completed').where('aggregate_id', '=', live.id).executeTakeFirstOrThrow()
    expect(event.data).toMatchObject({ result: 'stopped', stop_reason: 'unmapped_owner' })
    const withDefault = await dryThenLive({ scope: { objects: ['accounts'] }, default_owner_id: SALES })
    expect(withDefault.live.counts.accounts).toMatchObject({ created: 1, existing: 2 })
  })

  it('nemapovaná fáze zastaví ostrý běh před prvním zápisem, fáze přidaná během běhu ho zastaví a zapsané stránky zůstanou', async () => {
    hs.dealPipelines[0]!.stages.push({ id: 'negotiation', label: 'Vyjednávání', metadata: { probability: '0.8', isClosed: 'false' } })
    hs.objects.companies!.push(obj('c10', { name: 'Epsilon', hubspot_owner_id: '501' }))
    const dry = await runToEnd((await start({ mode: 'dry_run' })).id)
    expect(dry.status).toBe('completed')
    expect((await issues(dry.id)).filter((i) => i.object === 'deal_stage').map((i) => `${i.field}/${i.source_id}:${i.code}`)).toEqual(['default/negotiation:api.import.faze_nemapovana'])
    const before = await domainCounts()
    const live = await runToEnd((await start({ mode: 'live', dry_run_id: dry.id })).id)
    expect(live).toMatchObject({ status: 'stopped', stop_reason: 'unmapped_stage', started_at: null })
    expect(await domainCounts()).toEqual(before)

    // Fáze, kterou katalog nezná, se objeví až u obchodu uprostřed běhu.
    hs.dealPipelines[0]!.stages.pop()
    hs.objects.deals!.push(obj('d9', { dealname: 'Neznámá fáze', amount: '1', deal_currency_code: null, closedate: null, pipeline: 'default', dealstage: 'ghost', hubspot_owner_id: '501' }, { companies: [{ id: 'c1' }] }))
    const dry2 = await runToEnd((await start({ mode: 'dry_run' })).id)
    expect((await issues(dry2.id)).filter((i) => i.source_id === 'd9').map((i) => i.code)).toEqual(['api.import.faze_nemapovana'])
    const live2 = await runToEnd((await start({ mode: 'live', dry_run_id: dry2.id })).id)
    expect(live2).toMatchObject({ status: 'stopped', stop_reason: 'unmapped_stage', current_object: 'deals' })
    expect(live2.counts.accounts.created).toBe(1)
    const after = await domainCounts()
    expect(after.accounts).toBe(before.accounts + 1)
    expect(after.deals).toBe(before.deals)
    hs.objects.deals!.pop()
  })

  it('pád podu uprostřed běhu: jiná instance převezme lease po vypršení a dokončí běh bez zdvojení', async () => {
    for (let i = 0; i < 5; i++) hs.objects.companies!.push(obj(`m${i}`, { name: `Hromadná ${i}`, hubspot_owner_id: '501' }))
    const dry = await runToEnd((await start({ mode: 'dry_run', scope: { objects: ['accounts'] } })).id)
    const live = await start({ mode: 'live', dry_run_id: dry.id })
    const podA = await t.instance()
    // Pod A zpracuje první stránku firem a „spadne“: další volání zdroje přeruší jeho průchod a lease zůstane viset.
    let pages = 0
    const controller = new AbortController()
    hs.onRequest = (path) => {
      if (path.endsWith('/companies') && ++pages === 2) controller.abort()
    }
    const job = importRunnerJob(importAdapters(config(), testGateway().gateway), config())
    const holder = randomUUID()
    await sql`INSERT INTO platform.job_leases (name, holder, lease_until) VALUES ('import.runner', ${holder}, now() + interval '1 hour')`.execute(t.db)
    await job
      .run({
        db: podA.db,
        policies: podA.policies,
        features: podA.features,
        correlationId: 'job:import.runner:pod-a',
        signal: controller.signal,
        transaction: (fn) => podA.db.transaction().execute((tx) => fn({ tx, policies: podA.policies, features: podA.features, correlationId: 'job:import.runner:pod-a', event: async () => {}, audit: async () => {} })),
      })
      .catch(() => 0)
    hs.onRequest = null
    const midway = await getRun(live.id)
    expect(midway.status).toBe('running')
    expect(midway.counts.accounts.read).toBe(2)
    // Lease spadlého podu brání převzetí, dokud nevyprší.
    expect(await t.scheduler.run('import.runner')).toBeNull()
    await sql`UPDATE platform.job_leases SET lease_until = now() - interval '1 second' WHERE name = 'import.runner'`.execute(t.db)
    const done = await runToEnd(live.id)
    expect(done.status).toBe('completed')
    expect(done.counts.accounts).toMatchObject({ created: 5, existing: hs.objects.companies!.length - 5 - 1, failed: 1 })
    const names = (await t.db.selectFrom('core.accounts').select('origin_id').where('origin_system', '=', 'hubspot:4242').execute()).map((r) => r.origin_id)
    expect(names.length).toBe(new Set(names).size)
  })
})
