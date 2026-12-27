import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import { contract, createTestApp, type TestApp } from './helpers.js'
import type { ImportConfig } from '../src/platform/config.js'
import { startFakeSalesforce, type FakeRow, type FakeSalesforce } from './fake-salesforce.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const ADMIN = randomUUID()
const APPROVER = randomUUID()
const SALES = randomUUID()
const RECENT = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10)
const OLD = new Date(Date.now() - 900 * 86_400_000).toISOString().slice(0, 10)
const U1 = '005000000000001AAA'
const A1 = '001000000000001AAA'
const A2 = '001000000000002AAA'
const C1 = '003000000000001AAA'
const C2 = '003000000000002AAA'
const L1 = '00Q000000000001AAA'
const L2 = '00Q000000000002AAA'
const O1 = '006000000000001AAA'

// Osobní údaje testovacích dat, které se nesmí objevit v auditu, problémech ani událostech (ADR-143).
const PERSONAL = ['Eva', 'Malá', 'eva@example.cz', 'Leadová', 'jana.lead@example.cz', 'Převedený']

const task = (id: string, extra: FakeRow): FakeRow => ({
  Id: id,
  Subject: 'Úkol',
  Description: null,
  ActivityDate: RECENT,
  CreatedDate: `${RECENT}T08:00:00.000+0000`,
  TaskSubtype: 'Task',
  CallDurationInSeconds: null,
  WhoId: null,
  WhatId: null,
  AccountId: null,
  OwnerId: U1,
  IsDeleted: false,
  IsClosed: true,
  IsRecurrence: false,
  ...extra,
})

function sourceData(): Record<string, FakeRow[]> {
  return {
    Account: [
      { Id: A1, Name: 'Alfa SF', OwnerId: U1, ICO__c: '12345678' },
      { Id: A2, Name: 'Beta SF', OwnerId: U1, ICO__c: null },
    ],
    Contact: [
      { Id: C1, FirstName: 'Eva', LastName: 'Malá', Email: 'Eva@Example.cz', Phone: '777 123 456', MobilePhone: null, AccountId: A1, OwnerId: U1 },
      { Id: C2, FirstName: 'Petr', LastName: 'Převedený', Email: null, Phone: null, MobilePhone: null, AccountId: A2, OwnerId: U1 },
    ],
    Lead: [
      { Id: L1, FirstName: 'Jana', LastName: 'Leadová', Company: 'Gama', Email: 'jana.lead@example.cz', Phone: null, MobilePhone: null, Status: 'Open - Not Contacted', OwnerId: U1, IsConverted: false, ConvertedContactId: null, ConvertedAccountId: null, ConvertedOpportunityId: null },
      { Id: L2, FirstName: 'Petr', LastName: 'Převedený', Company: 'Beta SF', Email: null, Phone: null, MobilePhone: null, Status: 'Closed - Converted', OwnerId: U1, IsConverted: true, ConvertedContactId: C2, ConvertedAccountId: A2, ConvertedOpportunityId: O1 },
    ],
    Opportunity: [
      { Id: O1, Name: 'Dodávka SF', Amount: '1500.555', CloseDate: '2027-03-31', StageName: 'Prospecting', IsClosed: false, IsWon: false, AccountId: A1, OwnerId: U1 },
      { Id: '006000000000002AAA', Name: 'Vyhraný', Amount: '10', CloseDate: '2026-01-31', StageName: 'Closed Won', IsClosed: true, IsWon: true, AccountId: A1, OwnerId: U1 },
    ],
    Task: [
      // Hovor s převedeným leadem se naváže na převedený kontakt, jeho firmu a obchod (ADR-143).
      task('00T000000000001AAA', { Subject: 'Hovor s Petrem', TaskSubtype: 'Call', CallDurationInSeconds: 60, WhoId: L2 }),
      // Polymorfní vazby: WhoId na lead, WhatId na obchod.
      task('00T000000000002AAA', { Subject: 'Nabídka', TaskSubtype: 'Email', WhoId: L1, WhatId: O1, AccountId: A1 }),
      task('00T000000000003AAA', { Subject: 'Starý', ActivityDate: OLD }),
      task('00T000000000004AAA', { Subject: 'Zavolat zpět', IsClosed: false, ActivityDate: '2027-01-15', WhatId: O1, AccountId: A1 }),
    ],
    Event: [
      { Id: '00U000000000001AAA', Subject: 'Schůzka', Description: 'Agenda', StartDateTime: `${RECENT}T09:00:00.000+0000`, EndDateTime: `${RECENT}T10:00:00.000+0000`, DurationInMinutes: 60, ActivityDate: RECENT, WhoId: C1, WhatId: A1, AccountId: A1, OwnerId: U1, IsDeleted: false, IsChild: false, IsRecurrence: false },
    ],
  }
}

describe.skipIf(!DATABASE_URL)('běh importu ze Salesforce (ADR-143, C7)', () => {
  let t: TestApp
  let sf: FakeSalesforce
  const auth: Record<string, string> = {}
  let pipeline: { id: string; stages: { id: string; name: string }[] }
  const stage = (name: string) => pipeline.stages.find((s) => s.name === name)!.id
  const config = (): ImportConfig => ({
    enabled: ['salesforce'],
    sources: { salesforce: { loginUrl: sf.url, audience: 'https://login.salesforce.com', apiVersion: '68.0', clientId: sf.clientId, username: sf.username, privateKey: sf.privateKey } },
    timeBudgetSeconds: 30,
    requestTimeoutMs: 2000,
  })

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
    const res = await req('POST', '/v1/import/runs', 'admin', { source: 'salesforce', ...payload })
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
    return { accounts: await n('core.accounts'), contacts: await n('core.contacts'), leads: await n('leads.leads'), deals: await n('deals.deals'), activities: await n('activities.activities'), tasks: await n('tasks.tasks') }
  }

  beforeAll(async () => {
    sf = await startFakeSalesforce({
      stages: [
        { ApiName: 'Prospecting', MasterLabel: 'Prospecting', IsActive: true, IsClosed: false, IsWon: false, DefaultProbability: 10 },
        { ApiName: 'Negotiation', MasterLabel: 'Negotiation', IsActive: true, IsClosed: false, IsWon: false, DefaultProbability: 70 },
        { ApiName: 'Closed Won', MasterLabel: 'Closed Won', IsActive: true, IsClosed: true, IsWon: true, DefaultProbability: 100 },
      ],
      leadStatuses: [
        { ApiName: 'Open - Not Contacted', MasterLabel: 'Open - Not Contacted', IsConverted: false },
        { ApiName: 'Closed - Converted', MasterLabel: 'Closed - Converted', IsConverted: true },
      ],
      users: [{ Id: U1, Name: 'Jana Nová', Email: 'jana@example.cz', IsActive: true }],
      objects: sourceData(),
      describe: {
        Account: ['Id', 'Name', 'OwnerId', 'ICO__c'],
        Contact: ['Id', 'FirstName', 'LastName', 'Email', 'Phone', 'MobilePhone', 'AccountId', 'OwnerId'],
        Opportunity: ['Id', 'Name', 'Amount', 'CloseDate', 'StageName', 'IsClosed', 'IsWon', 'AccountId', 'OwnerId'],
        Lead: ['Id', 'FirstName', 'LastName', 'Company', 'Email', 'Phone', 'MobilePhone', 'Status', 'OwnerId', 'IsConverted', 'ConvertedContactId', 'ConvertedAccountId', 'ConvertedOpportunityId'],
      },
      pageSize: 2,
    })
    t = await createTestApp(DATABASE_URL!, { importConfig: config() })
    auth.admin = await t.signIn(ADMIN, ['admin'])
    auth.approver = await t.signIn(APPROVER, ['admin'])
    auth.sales = await t.signIn(SALES, ['sales'])
    pipeline = (
      await req('POST', '/v1/pipelines', 'admin', {
        name: 'Import SF',
        stages: [
          { name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10 },
          { name: 'Vyjednávání', probability: 0.7, forecast_category: 'commit', order: 20 },
          { name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 40, is_won: true },
          { name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 50, is_lost: true },
        ],
      })
    ).json()
    const mapping = await req('PUT', '/v1/import/sources/salesforce/mapping', 'admin', {
      deal_stages: [
        { source_pipeline_id: 'Opportunity', source_stage_id: 'Prospecting', stage_id: stage('Kvalifikace') },
        { source_pipeline_id: 'Opportunity', source_stage_id: 'Negotiation', stage_id: stage('Vyjednávání') },
      ],
      lead_stages: [{ source_pipeline_id: 'Lead', source_stage_id: 'Open - Not Contacted', status: 'new' }],
      owners: [{ source_owner_id: U1, user_id: SALES }],
      ico_property: 'ICO__c',
    })
    expect(mapping.statusCode, mapping.body).toBe(200)
  })
  afterAll(async () => {
    await t?.close()
    await sf?.close()
  })

  it('zdroj je zapnutý, katalog nese fáze s výhrou a rezerva limitu API platí jen pro salesforce', async () => {
    const sources = (await req('GET', '/v1/import/sources', 'admin')).json().items
    expect(sources).toContainEqual({ source: 'salesforce', enabled: true, configured: true, mapping_version: 1 })
    const catalog = await req('GET', '/v1/import/sources/salesforce/catalog', 'admin')
    expect(catalog.statusCode).toBe(200)
    expect(contract.validateSchema('ImportSourceCatalog', catalog.json())).toEqual([])
    // Vlastnosti objektů pro mapování vlastních polí z describe (ADR-204).
    expect(catalog.json().properties.accounts.map((p: { name: string }) => p.name)).toContain('ICO__c')
    expect(catalog.json().deal_pipelines[0].stages[2]).toEqual({ id: 'Closed Won', label: 'Closed Won', archived: false, closed: true, won: true, probability: 1 })
    expect(JSON.stringify(catalog.json())).not.toContain(sf.accessToken)
    const wrong = await req('POST', '/v1/import/runs', 'admin', { source: 'salesforce', mode: 'dry_run', scope: { min_remaining_api_requests: -1 } })
    expect(wrong.statusCode).toBe(422)
  })

  it('zkušební běh nezmění data, převedený lead jen odkáže a aktivity se navážou přes odkaz', async () => {
    const before = await domainCounts()
    const run = await runToEnd((await start({ mode: 'dry_run' })).id)
    expect(contract.validateSchema('ImportRun', run)).toEqual([])
    expect(run).toMatchObject({ status: 'completed', source_account_id: sf.orgId, scope: { min_remaining_api_requests: 5000 } })
    expect(await domainCounts()).toEqual(before)
    expect(run.counts.accounts).toMatchObject({ read: 2, created: 2 })
    expect(run.counts.contacts).toMatchObject({ read: 2, created: 2 })
    expect(run.counts.leads).toMatchObject({ read: 2, created: 1, out_of_scope: 1 })
    expect(run.counts.deals).toMatchObject({ read: 1, created: 1 })
    expect(run.counts.activities).toMatchObject({ read: 3, created: 3 })
    expect(run.counts.tasks).toMatchObject({ read: 1, created: 1 })
    expect(await issues(run.id)).toEqual([])
    // Odkaz převedeného leadu zapíše i zkušební běh, je to zrcadlo zdroje bez hodnot polí.
    expect(await t.db.selectFrom('import.lead_conversions').select(['system', 'lead_id', 'contact_id', 'account_id', 'deal_id']).execute()).toEqual([
      { system: `salesforce:${sf.orgId}`, lead_id: L2, contact_id: C2, account_id: A2, deal_id: O1 },
    ])
  })

  it('ostrý běh založí záznamy s původem Salesforce, lead s osobou a aktivity s polymorfními vazbami', async () => {
    const before = await domainCounts()
    const { live } = await dryThenLive()
    expect(live.status).toBe('completed')
    expect(await domainCounts()).toEqual({ accounts: before.accounts + 2, contacts: before.contacts + 2, leads: before.leads + 1, deals: before.deals + 1, activities: before.activities + 3, tasks: before.tasks + 1 })
    const system = `salesforce:${sf.orgId}`
    const accounts = (await req('GET', '/v1/accounts?limit=200', 'admin')).json().items as { id: string; name: string; ico: string | null; origin: { id: string } | null }[]
    expect(accounts.find((a) => a.origin?.id === A1)).toMatchObject({ name: 'Alfa SF', ico: '12345678', origin: { system, object: 'Account', id: A1 } })
    const contacts = (await req('GET', '/v1/contacts?limit=200', 'admin')).json().items as { id: string; email: string | null; phone: string | null; account_name: string | null; origin: { id: string } | null }[]
    const eva = contacts.find((c) => c.origin?.id === C1)!
    expect(eva).toMatchObject({ email: 'eva@example.cz', phone: '+420777123456', account_name: 'Alfa SF' })
    const petr = contacts.find((c) => c.origin?.id === C2)!
    const leads = (await req('GET', '/v1/leads?limit=200', 'admin')).json().items as { id: string; origin: { id: string } | null }[]
    expect(leads.find((l) => l.origin?.id === L2)).toBeUndefined()
    const jana = leads.find((l) => l.origin?.id === L1)!
    expect(jana).toMatchObject({ first_name: 'Jana', last_name: 'Leadová', company_name: 'Gama', email: 'jana.lead@example.cz', source: 'import', status: 'new', owner_id: SALES, origin: { system, object: 'Lead', id: L1 } })
    const deal = (await req('GET', '/v1/deals?limit=200', 'admin')).json().items.find((d: { origin: { id: string } | null }) => d.origin?.id === O1)
    expect(deal).toMatchObject({ name: 'Dodávka SF', amount: { amount: '1500.56', currency: 'CZK' }, stage_id: stage('Kvalifikace'), expected_close_date: '2027-03-31', origin: { system, object: 'Opportunity', id: O1 } })

    // Hovor s převedeným leadem je u převedeného kontaktu, e-mail u leadu a obchodu, schůzka u kontaktu a firmy.
    const petrActs = (await req('GET', `/v1/activities?contact_id=${petr.id}`, 'admin')).json().items as { kind: string; origin: { object: string; id: string } | null; duration_seconds: number | null }[]
    expect(petrActs).toMatchObject([{ kind: 'call', duration_seconds: 60, origin: { system, object: 'Task', id: '00T000000000001AAA' } }])
    const dealActs = (await req('GET', `/v1/activities?deal_id=${deal.id}`, 'admin')).json().items as { origin: { id: string } }[]
    expect(dealActs.map((a) => a.origin.id).sort()).toEqual(['00T000000000001AAA', '00T000000000002AAA'])
    const leadActs = (await req('GET', `/v1/activities?lead_id=${jana.id}`, 'admin')).json().items as { kind: string; origin: { id: string } }[]
    expect(leadActs).toMatchObject([{ kind: 'email', origin: { id: '00T000000000002AAA' } }])
    const evaActs = (await req('GET', `/v1/activities?contact_id=${eva.id}`, 'admin')).json().items as { kind: string; duration_seconds: number | null }[]
    expect(evaActs).toMatchObject([{ kind: 'meeting', duration_seconds: 3600 }])
    const tasks = (await req('GET', `/v1/tasks?deal_id=${deal.id}`, 'admin')).json().items
    expect(tasks).toMatchObject([{ title: 'Zavolat zpět', due_at: '2027-01-15T00:00:00.000Z', assignee_id: SALES, origin: { object: 'Task', id: '00T000000000004AAA' } }])

    const events = await t.db.selectFrom('platform.outbox').select(['type', 'data']).where('occurred_at', '>=', new Date(live.started_at)).execute()
    expect(events.map((e) => e.type)).toEqual(['import.run_completed'])
    expect(events[0]!.data).toMatchObject({ source: 'salesforce', result: 'completed' })
    const audit = JSON.stringify(await t.db.selectFrom('platform.audit_events').selectAll().where('occurred_at', '>=', new Date(live.created_at)).execute())
    for (const p of PERSONAL) expect(audit).not.toContain(p)
  })

  it('rezerva limitu API běh zastaví, další běh pokračuje bez zdvojení', async () => {
    sf.objects.Account!.push({ Id: '001000000000009AAA', Name: 'Delta SF', OwnerId: U1, ICO__c: null })
    sf.limits.remaining = 4000
    const stopped = await runToEnd((await start({ mode: 'dry_run', scope: { objects: ['accounts'] } })).id)
    expect(stopped).toMatchObject({ status: 'stopped', stop_reason: 'source_api_reserve' })
    sf.limits.remaining = 90000
    const before = await domainCounts()
    const { live } = await dryThenLive({ scope: { min_remaining_api_requests: 1000 } })
    expect(live.scope.min_remaining_api_requests).toBe(1000)
    expect(live.counts.accounts).toMatchObject({ created: 1, existing: 2 })
    expect(live.counts.activities).toMatchObject({ created: 0, existing: 3 })
    expect(live.counts.leads).toMatchObject({ created: 0, existing: 1, out_of_scope: 1 })
    expect(await domainCounts()).toEqual({ ...before, accounts: before.accounts + 1 })
  })

  it('otevřený obchod ve fázi, kterou katalog uvádí jako uzavřenou, zastaví ostrý běh', async () => {
    sf.objects.Opportunity!.push({ Id: '006000000000009AAA', Name: 'Nesoulad', Amount: '5', CloseDate: null, StageName: 'Negotiation', IsClosed: false, IsWon: false, AccountId: A1, OwnerId: U1 })
    sf.stages[1]!.IsClosed = true
    sf.stages[1]!.IsWon = true
    const dry = await runToEnd((await start({ mode: 'dry_run', scope: { objects: ['deals'] } })).id)
    expect(dry.status).toBe('completed')
    expect((await issues(dry.id)).map((i) => `${i.object}:${i.source_id}:${i.code}`)).toEqual(['deals:006000000000009AAA:api.import.faze_nesouhlasi'])
    const before = await domainCounts()
    const live = await runToEnd((await start({ mode: 'live', dry_run_id: dry.id })).id)
    expect(live).toMatchObject({ status: 'stopped', stop_reason: 'stage_inconsistent' })
    expect((await issues(live.id)).map((i) => `${i.object}:${i.field}/${i.source_id}:${i.code}`)).toEqual(['deal_stage:Opportunity/Negotiation:api.import.faze_nesouhlasi'])
    expect(await domainCounts()).toEqual(before)
    sf.stages[1]!.IsClosed = false
    sf.stages[1]!.IsWon = false
    sf.objects.Opportunity!.pop()
  })

  it('selhaná úloha Bulk API běh ukončí jako failed s kódem', async () => {
    sf.nextJobStates = ['Failed']
    const failed = await runToEnd((await start({ mode: 'dry_run', scope: { objects: ['accounts'] } })).id)
    expect(failed).toMatchObject({ status: 'failed', error_code: 'source_job_failed' })
  })

  it('výmaz převedeného kontaktu smaže odkaz převedeného leadu, další běh aktivitu na vymazanou osobu nepřevede', async () => {
    const petr = ((await req('GET', '/v1/contacts?limit=200', 'admin')).json().items as { id: string; origin: { id: string } | null }[]).find((c) => c.origin?.id === C2)!
    const r = (await req('POST', '/v1/privacy/erasure-requests', 'admin', { subject_type: 'contact', subject_id: petr.id, reason_code: 'subject_request' })).json()
    expect((await req('POST', `/v1/privacy/erasure-requests/${r.id}/decision`, 'approver', { decision: 'approve' }, `"${r.version}"`)).statusCode).toBe(200)
    await t.deliver()
    expect((await req('GET', `/v1/privacy/erasure-requests/${r.id}`, 'admin')).json().status).toBe('completed')
    expect(await t.db.selectFrom('import.lead_conversions').selectAll().execute()).toEqual([])
    // Nová aktivita s vazbou na převedený lead: odkaz se z dalšího běhu obnoví a vede na anonymizovaný kontakt.
    sf.objects.Task!.push(task('00T000000000009AAA', { Subject: 'Nový hovor', TaskSubtype: 'Call', WhoId: L2 }))
    const before = await domainCounts()
    const { live } = await dryThenLive({ scope: { objects: ['leads', 'activities'] } })
    expect(live.counts.activities).toMatchObject({ locked: 1 })
    expect((await domainCounts()).activities).toBe(before.activities)
  })
})
