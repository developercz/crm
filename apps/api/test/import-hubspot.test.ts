import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { hubspotAdapter, hubspotTime } from '../src/modules/import/adapters/hubspot.js'
import { SourceError, type SourceActivity, type SourceContact } from '../src/modules/import/adapters/types.js'
import { startFakeHubSpot, type FakeHubSpot } from './fake-hubspot.js'

// Adaptér HubSpot proti falešnému serveru podle ověřené dokumentace (ADR-143). Bez databáze a bez skutečného API.
describe('adaptér HubSpot (ADR-143)', () => {
  let hs: FakeHubSpot
  const slept: number[] = []
  const sleep = async (ms: number) => {
    slept.push(ms)
  }
  const adapter = (reserve = 0) => hubspotAdapter({ token: hs.token, baseUrl: hs.url, rateReserve: reserve, requestTimeoutMs: 2000, sleep })
  const signal = () => new AbortController().signal
  const read = (a: ReturnType<typeof adapter>, object: Parameters<ReturnType<typeof adapter>['readPage']>[0], cursor: string | null = null, icoProperty: string | null = null) =>
    a.readPage(object, cursor, { signal: signal(), icoProperty, activitiesSince: '2000-01-01', minRemainingApiRequests: null })

  beforeEach(async () => {
    slept.length = 0
    hs = await startFakeHubSpot({
      dealPipelines: [
        {
          id: 'default',
          label: 'Prodej',
          stages: [
            { id: 'appointmentscheduled', label: 'Schůzka', metadata: { probability: '0.2', isClosed: 'false' } },
            { id: 'closedwon', label: 'Vyhráno', metadata: { probability: '1.0', isClosed: 'true' } },
            { id: 'legacy', label: 'Stará', archived: true, metadata: {} },
          ],
        },
      ],
      leadPipelines: [{ id: 'lead-pipeline-id', label: 'Leady', stages: [{ id: 'new-stage-id', label: 'Nový' }] }],
      owners: [{ id: '501', firstName: 'Jana', lastName: 'Nová', email: 'jana@example.cz' }, { id: '502', firstName: 'Petr', email: 'petr@example.cz', archived: true }],
      pageSize: 2,
    })
  })
  afterEach(async () => {
    await hs.close()
  })

  it('katalog: portál, měna, pipeline s příznakem uzavření a pravděpodobností, vlastníci včetně archivovaných', async () => {
    const c = await adapter().catalog(signal())
    expect(c.accountId).toBe('4242')
    expect(c.currency).toBe('CZK')
    expect(c.dealPipelines[0]!.stages).toEqual([
      { id: 'appointmentscheduled', label: 'Schůzka', archived: false, closed: false, won: null, probability: 0.2 },
      { id: 'closedwon', label: 'Vyhráno', archived: false, closed: true, won: null, probability: 1 },
      { id: 'legacy', label: 'Stará', archived: true, closed: null, won: null, probability: null },
    ])
    expect(c.leadPipelines.map((p) => p.id)).toEqual(['lead-pipeline-id'])
    expect(c.owners).toEqual([
      { id: '501', name: 'Jana Nová', email: 'jana@example.cz', archived: false },
      { id: '502', name: 'Petr', email: 'petr@example.cz', archived: true },
    ])
    expect(hs.requests.every((r) => r.authorization === `Bearer ${hs.token}`)).toBe(true)
    expect(hs.requests.map((r) => r.path)).toEqual(['/account-info/2026-09/details', '/crm/pipelines/2026-09/deals', '/crm/pipelines/2026-09/leads', '/crm/owners/2026-09', '/crm/owners/2026-09'])
  })

  it('firmy po stránkách s kurzorem, jen nearchivované, s vlastností IČO z mapování', async () => {
    hs.objects.companies = [1, 2, 3].map((i) => ({ id: String(i), properties: { name: ` Firma ${i} `, hubspot_owner_id: '501', ico_cz: i === 1 ? '12345678' : null } }))
    const a = adapter()
    const first = await read(a, 'accounts', null, 'ico_cz')
    expect(first.records).toEqual([
      { kind: 'accounts', object: 'companies', id: '1', ownerId: '501', name: 'Firma 1', ico: '12345678' },
      { kind: 'accounts', object: 'companies', id: '2', ownerId: '501', name: 'Firma 2', ico: null },
    ])
    expect(first.next).toBe('2')
    const second = await read(a, 'accounts', first.next, 'ico_cz')
    expect(second.records.map((r) => r.id)).toEqual(['3'])
    expect(second.next).toBeNull()
    const q = hs.requests.at(-1)!.query
    expect(q).toMatchObject({ archived: 'false', after: '2', limit: '100' })
    expect(q.properties!.split(',')).toEqual(['name', 'hubspot_owner_id', 'ico_cz'])
  })

  it('kontakt: primární vazba na firmu první, mobil místo chybějícího telefonu', async () => {
    hs.objects.contacts = [
      { id: '11', properties: { firstname: 'Eva', lastname: 'Malá', email: 'eva@example.cz', phone: null, mobilephone: '777 123 456', hubspot_owner_id: null }, associations: { companies: [{ id: '9', type: 'contact_to_company_unlabeled' }, { id: '3', type: 'contact_to_company' }] } },
    ]
    const c = (await read(adapter(), 'contacts')).records[0] as SourceContact
    expect(c).toMatchObject({ firstName: 'Eva', lastName: 'Malá', phone: '777 123 456', ownerId: null })
    expect(c.links.accounts).toEqual(['3', '9'])
    expect(hs.requests.at(-1)!.query.associations).toBe('companies')
  })

  it('aktivity: hovory, e-maily, schůzky a poznámky za sebou s kurzorem, délky v sekundách a časy v ms i ISO', async () => {
    hs.objects.calls = [{ id: 'c1', properties: { hs_timestamp: '1767225600000', hs_call_title: 'Hovor', hs_call_body: 'Tělo', hs_call_duration: '61500', hubspot_owner_id: '501' }, associations: { deals: [{ id: 'd1' }] } }]
    hs.objects.emails = []
    hs.objects.meetings = [{ id: 'm1', properties: { hs_timestamp: '2026-01-05T09:00:00.000Z', hs_meeting_title: 'Schůzka', hs_meeting_start_time: '2026-01-05T09:00:00.000Z', hs_meeting_end_time: '2026-01-05T10:30:00.000Z' } }]
    hs.objects.notes = [{ id: 'n1', properties: { hs_timestamp: '2026-02-01T08:00:00Z', hs_note_body: 'Poznámka' } }]
    const a = adapter()
    const seen: SourceActivity[] = []
    let cursor: string | null = null
    const cursors: (string | null)[] = []
    do {
      const p = await read(a, 'activities', cursor)
      seen.push(...(p.records as SourceActivity[]))
      cursor = p.next
      cursors.push(cursor)
    } while (cursor)
    expect(cursors).toEqual(['emails|', 'meetings|', 'notes|', null])
    expect(seen.map((s) => [s.object, s.id, s.activityKind, s.durationSeconds])).toEqual([
      ['calls', 'c1', 'call', 62],
      ['meetings', 'm1', 'meeting', 5400],
      ['notes', 'n1', 'note', null],
    ])
    expect(seen[0]!.occurredAt!.toISOString()).toBe('2026-01-01T00:00:00.000Z')
    expect(seen[0]!.links.deals).toEqual(['d1'])
    expect(hubspotTime('nesmysl')).toBeNull()
  })

  it('úkoly: otevřený je každý mimo COMPLETED, termín z hs_timestamp', async () => {
    hs.objects.tasks = [
      { id: 't1', properties: { hs_task_subject: 'Zavolat', hs_task_status: 'NOT_STARTED', hs_timestamp: '2027-01-10T09:00:00Z' } },
      { id: 't2', properties: { hs_task_subject: 'Hotovo', hs_task_status: 'COMPLETED', hs_timestamp: '2026-01-10T09:00:00Z' } },
    ]
    const p = await read(adapter(), 'tasks')
    expect(p.records.map((r) => (r.kind === 'tasks' ? [r.id, r.open, r.dueAt?.toISOString()] : null))).toEqual([
      ['t1', true, '2027-01-10T09:00:00.000Z'],
      ['t2', false, '2026-01-10T09:00:00.000Z'],
    ])
  })

  it('krátkodobý limit 429 počká interval a zopakuje, denní limit zastaví běh bez opakování', async () => {
    hs.objects.companies = [{ id: '1', properties: { name: 'A' } }]
    hs.scripted.push({ pathIncludes: '/companies', status: 429, body: { status: 'error', errorType: 'RATE_LIMIT', message: 'limit', policyName: 'TEN_SECONDLY_ROLLING' }, headers: { 'X-HubSpot-RateLimit-Interval-Milliseconds': '10000' } })
    const page = await read(adapter(), 'accounts')
    expect(page.records.map((r) => r.id)).toEqual(['1'])
    expect(slept.length).toBe(1)
    expect(slept[0]).toBeGreaterThan(9000)
    hs.scripted.push({ pathIncludes: '/companies', status: 429, body: { status: 'error', errorType: 'RATE_LIMIT', message: 'limit', policyName: 'DAILY' } })
    const err = await read(adapter(), 'accounts').catch((e) => e)
    expect(err).toBeInstanceOf(SourceError)
    expect([err.code, err.transient]).toEqual(['source_daily_limit', false])
  })

  it('rezerva limitu: při nízkém zbytku počká na další okno, aby zbyla volání jiným integracím', async () => {
    hs.objects.companies = [1, 2, 3].map((i) => ({ id: String(i), properties: { name: `F${i}` } }))
    hs.rateHeaders['X-HubSpot-RateLimit-Remaining'] = '5'
    const a = adapter(10)
    const first = await read(a, 'accounts')
    expect(slept).toEqual([])
    await read(a, 'accounts', first.next)
    expect(slept.length).toBe(1)
    expect(slept[0]).toBeGreaterThan(9000)
  })

  it('chyby: 401 a 403 bez opakování, 5xx po opakováních jako přechodná chyba, text odpovědi ani token v chybě nejsou', async () => {
    const bad = hubspotAdapter({ token: 'spatny-token', baseUrl: hs.url, rateReserve: 0, requestTimeoutMs: 2000, sleep })
    const unauthorized = await read(bad, 'accounts').catch((e) => e)
    expect([unauthorized.code, unauthorized.transient]).toEqual(['source_unauthorized', false])
    expect(String(unauthorized.message)).not.toContain('spatny-token')
    hs.scripted.push({ pathIncludes: '/companies', status: 403, body: { status: 'error', message: 'This app hasn\'t been granted all required scopes', category: 'MISSING_SCOPES' } })
    expect((await read(adapter(), 'accounts').catch((e) => e)).code).toBe('source_forbidden')
    for (let i = 0; i < 4; i++) hs.scripted.push({ pathIncludes: '/companies', status: 502, body: {} })
    const unavailable = await read(adapter(), 'accounts').catch((e) => e)
    expect([unavailable.code, unavailable.transient]).toEqual(['source_unavailable', true])
    expect(slept).toEqual([1000, 2000, 4000])
  })

  it('přerušený signál ukončí čtení bez chyby zdroje', async () => {
    const ctrl = new AbortController()
    ctrl.abort()
    const err = await adapter().readPage('accounts', null, { signal: ctrl.signal, icoProperty: null, activitiesSince: '2000-01-01', minRemainingApiRequests: null }).catch((e) => e)
    expect(err).not.toBeInstanceOf(SourceError)
    expect(ctrl.signal.aborted).toBe(true)
  })
})
