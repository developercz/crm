import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { contract, createTestApp, DEFAULT_LEGAL_ENTITY, type TestApp } from './helpers.js'
import { deadlineAt, type CalendarSpec, type DeadlineCalendar } from '../src/platform/business-time.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const ADMIN = randomUUID()
const SALES = randomUUID()
const ENGINEER = randomUUID()
const CZ = 'c0000000-0000-4000-8000-000000000001'
const czk = (amount: string) => ({ amount, currency: 'CZK' })

// Pracovní kalendáře, pásmo uživatele a lhůty v pracovním čase (ADR-178).
describe.skipIf(!DATABASE_URL)('pracovní kalendáře a lhůty (ADR-178)', () => {
  let t: TestApp
  const auth: Record<string, string> = {}
  let pipeline: { id: string; stages: { id: string }[] }

  const req = (method: string, url: string, who: string, payload?: object, ifMatch?: string) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: auth[who]!, ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) },
      ...(payload ? { payload } : {}),
    })
  const expectSchema = (ref: string, body: unknown) => expect(contract.validateSchema(ref, body)).toEqual([])
  const writable = (c: Record<string, unknown>) => ({ name: c.name, name_translations: c.name_translations, country: c.country, region: c.region, extends_id: c.extends_id, weekdays: c.weekdays, work_start: c.work_start, work_end: c.work_end, holidays: c.holidays })

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    auth.admin = `Bearer ${await t.token(ADMIN, ['admin'])}`
    auth.sales = `Bearer ${await t.token(SALES, ['sales'])}`
    auth.engineer = `Bearer ${await t.token(ENGINEER, ['sales'])}`
    for (const who of ['admin', 'sales', 'engineer']) await req('GET', '/v1/users/me', who)
    pipeline = (
      await req('POST', '/v1/pipelines', 'admin', {
        name: 'Lhůty',
        stages: [
          { name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10 },
          { name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 20, is_won: true },
          { name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 30, is_lost: true },
        ],
      })
    ).json()
  })
  afterAll(async () => {
    await t?.close()
  })

  it('migrace založí kalendáře prvních zemí a výchozí subjekt má český kalendář', async () => {
    const res = await req('GET', '/v1/settings/calendars', 'sales')
    expect(res.statusCode).toBe(200)
    expectSchema('WorkCalendarList', res.json())
    expect(res.json().items.map((c: { code: string }) => c.code)).toEqual(['CZ', 'DE', 'ES', 'GB-ENG', 'GB-NIR', 'GB-SCT', 'IT', 'PL', 'US'])
    const entity = (await req('GET', `/v1/legal-entities/${DEFAULT_LEGAL_ENTITY}`, 'sales')).json()
    expect(entity.calendar_id).toBe(CZ)
    expectSchema('LegalEntity', entity)
  })

  it('svátky roku včetně Velikonoc, náhradních dnů a svátku od roku platnosti', async () => {
    const days = async (code: string, year: number) => {
      const cal = (await req('GET', '/v1/settings/calendars', 'sales')).json().items.find((c: { code: string }) => c.code === code)
      const res = await req('GET', `/v1/settings/calendars/${cal.id}/days?year=${year}`, 'sales')
      expect(res.statusCode).toBe(200)
      expectSchema('WorkCalendarDays', res.json())
      return res.json().items as { date: string; name: string; observed: boolean }[]
    }
    const cz = await days('CZ', 2026)
    expect(cz).toHaveLength(13)
    expect(cz.map((d) => d.date)).toEqual(expect.arrayContaining(['2026-04-03', '2026-04-06', '2026-12-24']))
    // Skotsko: 1. 1. 2028 sobota a 2. 1. neděle, náhradní dny pondělí 3. a úterý 4. ledna.
    expect((await days('GB-SCT', 2028)).filter((d) => d.observed).map((d) => d.date)).toEqual(expect.arrayContaining(['2028-01-03', '2028-01-04']))
    // USA: 4. 7. 2026 je sobota, federální náhradní den pátek 3. 7.
    expect((await days('US', 2026)).find((d) => d.date === '2026-07-03')).toMatchObject({ observed: true })
    // Itálie má 4. října svátek od roku 2026, Polsko Štědrý den od roku 2025.
    expect((await days('IT', 2025)).some((d) => d.date === '2025-10-04')).toBe(false)
    expect((await days('IT', 2027)).some((d) => d.date === '2027-10-04')).toBe(true)
    expect((await days('PL', 2024)).some((d) => d.date === '2024-12-24')).toBe(false)
    expect((await days('PL', 2025)).some((d) => d.date === '2025-12-24')).toBe(true)
  })

  it('regionální kalendář rozšiřuje celostátní a dědí jeho svátky jen o jednu úroveň', async () => {
    const de = (await req('GET', '/v1/settings/calendars', 'admin')).json().items.find((c: { code: string }) => c.code === 'DE')
    const body = {
      code: 'DE-BY',
      name: 'Německo, Bavorsko',
      country: 'DE',
      region: 'DE-BY',
      extends_id: de.id,
      weekdays: [1, 2, 3, 4, 5],
      work_start: '08:00',
      work_end: '17:00',
      holidays: [
        { name: 'Tři králové', kind: 'fixed', month: 1, day: 6 },
        { name: 'Boží tělo', kind: 'easter', offset: 60 },
      ],
    }
    expect((await req('POST', '/v1/settings/calendars', 'sales', body)).statusCode).toBe(403)
    const created = await req('POST', '/v1/settings/calendars', 'admin', body)
    expect(created.statusCode).toBe(201)
    expectSchema('WorkCalendar', created.json())
    const days = (await req('GET', `/v1/settings/calendars/${created.json().id}/days?year=2026`, 'sales')).json().items.map((d: { date: string }) => d.date)
    expect(days).toEqual(expect.arrayContaining(['2026-01-01', '2026-01-06', '2026-06-04', '2026-10-03']))
    expect((await req('POST', '/v1/settings/calendars', 'admin', body)).statusCode).toBe(409)
    // Rozšíření rozšíření ani rozšiřovaný kalendář jako rozšíření nejde.
    const nested = await req('POST', '/v1/settings/calendars', 'admin', { ...body, code: 'DE-BY-FIRMA', extends_id: created.json().id })
    expect(nested.statusCode).toBe(422)
    expect(nested.json().errors[0].field).toBe('extends_id')
    const deFull = (await req('GET', `/v1/settings/calendars/${de.id}`, 'admin')).json()
    expect((await req('PUT', `/v1/settings/calendars/${de.id}`, 'admin', { ...writable(deFull), extends_id: CZ }, String(deFull.version))).statusCode).toBe(422)
    // Rozšiřovaný kalendář ani kalendář subjektu nejde archivovat.
    expect((await req('PUT', `/v1/settings/calendars/${de.id}`, 'admin', { ...writable(deFull), status: 'archived' }, String(deFull.version))).statusCode).toBe(409)
    const cz = (await req('GET', `/v1/settings/calendars/${CZ}`, 'admin')).json()
    expect((await req('PUT', `/v1/settings/calendars/${CZ}`, 'admin', { ...writable(cz), status: 'archived' }, String(cz.version))).statusCode).toBe(409)
  })

  it('validace pravidel svátků vrací pole s chybou', async () => {
    const res = await req('POST', '/v1/settings/calendars', 'admin', {
      code: 'CHYBY',
      name: 'Chyby',
      weekdays: [1, 1, 2],
      work_start: '17:00',
      work_end: '08:00',
      holidays: [
        { name: 'Bez dne', kind: 'fixed', month: 2 },
        { name: 'Neexistuje', kind: 'fixed', month: 4, day: 31 },
        { name: 'Nultý', kind: 'nth_weekday', month: 5, weekday: 1, n: 0 },
        { name: 'Velikonoce s náhradou', kind: 'easter', offset: 1, observed: 'next_working_day' },
        { name: 'Roky', kind: 'fixed', month: 1, day: 1, from_year: 2030, to_year: 2020 },
      ],
    })
    expect(res.statusCode).toBe(422)
    expect(res.json().errors.map((e: { field: string }) => e.field)).toEqual(['weekdays', 'work_end', 'holidays[0].day', 'holidays[1].day', 'holidays[2].n', 'holidays[3].observed', 'holidays[4].to_year'])
  })

  it('úprava kalendáře s If-Match a auditem', async () => {
    const cal = (await req('GET', `/v1/settings/calendars/${CZ}`, 'admin')).json()
    const holidays = [...cal.holidays, { name: 'Firemní den', kind: 'date', date: '2026-12-31' }]
    expect((await req('PUT', `/v1/settings/calendars/${CZ}`, 'admin', { ...writable(cal), holidays }, String(cal.version + 1))).statusCode).toBe(412)
    const res = await req('PUT', `/v1/settings/calendars/${CZ}`, 'admin', { ...writable(cal), holidays }, String(cal.version))
    expect(res.statusCode).toBe(200)
    expect(res.json().version).toBe(cal.version + 1)
    const audit = await t.db.selectFrom('platform.audit_events').select(['action', 'changed_fields']).where('entity_id', '=', CZ).execute()
    expect(audit).toContainEqual({ action: 'settings.work_calendar_changed', changed_fields: ['holidays'] })
    // Vrácení do původního stavu pro další testy.
    expect((await req('PUT', `/v1/settings/calendars/${CZ}`, 'admin', writable(cal), String(cal.version + 1))).statusCode).toBe(200)
  })

  it('pásmo uživatele v nastavení, null je pásmo subjektu a neplatné pásmo 422', async () => {
    const prefs = (await req('GET', '/v1/users/me/preferences', 'engineer')).json()
    expect(prefs).toMatchObject({ locale: null, time_zone: null })
    expectSchema('UserPreferences', prefs)
    expect((await req('PUT', '/v1/users/me/preferences', 'engineer', { locale: null, time_zone: 'Mars/Olympus' }, String(prefs.version))).statusCode).toBe(422)
    const saved = await req('PUT', '/v1/users/me/preferences', 'engineer', { locale: null, time_zone: 'America/New_York' }, String(prefs.version))
    expect(saved.statusCode).toBe(200)
    expect(saved.json()).toMatchObject({ time_zone: 'America/New_York', version: prefs.version + 1 })
    // Volba jazyka bez pásma pásmo nemění.
    const again = await req('PUT', '/v1/users/me/preferences', 'engineer', { locale: null }, String(saved.json().version))
    expect(again.json()).toMatchObject({ time_zone: 'America/New_York', version: saved.json().version })
  })

  it('lhůta první reakce na lead podle politiky a kalendáře subjektu v pásmu vlastníka', async () => {
    const policies = (await req('GET', '/v1/settings/policies', 'admin')).json()
    expect(policies.values.lead_first_response_time_basis).toBe('elapsed')
    const before = Date.now()
    const elapsed = (await req('POST', '/v1/leads', 'sales', { last_name: 'Bez kalendáře', source: 'web', owner_id: SALES })).json().lead
    const after = Date.now()
    expect(new Date(elapsed.first_response_due_at).getTime()).toBeGreaterThanOrEqual(before + 24 * 3_600_000)
    expect(new Date(elapsed.first_response_due_at).getTime()).toBeLessThanOrEqual(after + 24 * 3_600_000)
    const set = await req('PATCH', '/v1/settings/policies', 'admin', { values: { lead_first_response_time_basis: 'working_hours' }, reason: 'pracovní doba' }, String(policies.version))
    expect(set.statusCode).toBe(200)
    const spec = (await t.db.selectFrom('core.work_calendars').selectAll().where('id', '=', CZ).executeTakeFirstOrThrow()) as unknown as CalendarSpec
    const calendar: DeadlineCalendar = { spec: { ...spec, holidays: spec.holidays }, time_zone: 'Europe/Prague' }
    const t0 = new Date()
    const lead = (await req('POST', '/v1/leads', 'sales', { last_name: 'S kalendářem', source: 'web', owner_id: ENGINEER })).json().lead
    const t1 = new Date()
    const due = new Date(lead.first_response_due_at).getTime()
    // Vlastník má pásmo New York, pracovní doba 8 až 17 se vyhodnotí tam.
    const low = deadlineAt(t0, 24, 'working_hours', calendar, 'America/New_York').getTime()
    const high = deadlineAt(t1, 24, 'working_hours', calendar, 'America/New_York').getTime()
    expect(due).toBeGreaterThanOrEqual(low)
    expect(due).toBeLessThanOrEqual(high)
    // 24 pracovních hodin po 9 hodinách denně jsou nejméně tři pracovní dny.
    expect(due - t0.getTime()).toBeGreaterThan(48 * 3_600_000)
    const p2 = (await req('GET', '/v1/settings/policies', 'admin')).json()
    await req('PATCH', '/v1/settings/policies', 'admin', { values: { lead_first_response_time_basis: 'elapsed' }, reason: 'zpět' }, String(p2.version))
  })

  it('podproces drží snapshot základu a kalendáře, pozdější změna kalendáře lhůty dalších fází nemění', async () => {
    const policies = (await req('GET', '/v1/settings/policies', 'admin')).json()
    await req('PATCH', '/v1/settings/policies', 'admin', { values: { process_sla_time_basis: 'working_days' }, reason: 'pracovní dny' }, String(policies.version))
    const defs = (await req('GET', '/v1/process-definitions', 'admin')).json().items
    const presales = defs.find((d: { type: string }) => d.type === 'presales')
    const stages = [
      { name: 'Posouzení', order: 10, sla_hours: 24 },
      { name: 'Návrh', order: 20, sla_hours: 48 },
      { name: 'Hotovo', order: 30, terminal_outcome: 'completed' },
    ]
    const updated = await req('PUT', `/v1/process-definitions/${presales.id}`, 'admin', { name: presales.name, attachable_to: presales.attachable_to, resolver_roles: [], stages }, String(presales.version))
    expect(updated.statusCode).toBe(200)
    const definition = updated.json()
    const account = (await req('POST', '/v1/accounts', 'sales', { name: 'Kalendářová', owner_id: SALES })).json()
    const openStage = pipeline.stages[0]!
    const deal = (await req('POST', '/v1/deals', 'sales', { name: 'Lhůty', account_id: account.id, pipeline_id: pipeline.id, stage_id: openStage.id, amount: czk('100.00'), owner_id: SALES })).json()
    const started = await req('POST', '/v1/processes', 'sales', { type: 'presales', parent_type: 'deal', parent_id: deal.id, assignee_id: ENGINEER })
    expect(started.statusCode).toBe(201)
    const inst = started.json()
    expect(inst.policy_snapshot.process_sla_time_basis).toBe('working_days')
    const row = await t.db.selectFrom('processes.instances').select(['deadline_calendar']).where('id', '=', inst.id).executeTakeFirstOrThrow()
    const snapshot = row.deadline_calendar as DeadlineCalendar
    expect(snapshot).toMatchObject({ time_zone: 'Europe/Prague', spec: { id: CZ, weekdays: [1, 2, 3, 4, 5] } })
    // Admin změní kalendář na víkendový provoz. Podproces počítá další fázi dál podle snapshotu.
    const cal = (await req('GET', `/v1/settings/calendars/${CZ}`, 'admin')).json()
    expect((await req('PUT', `/v1/settings/calendars/${CZ}`, 'admin', { ...writable(cal), weekdays: [6, 7] }, String(cal.version))).statusCode).toBe(200)
    const next = definition.stages[1]
    const t0 = new Date()
    const moved = await req('POST', `/v1/processes/${inst.id}/transition`, 'engineer', { stage_id: next.id }, String(inst.version))
    const t1 = new Date()
    expect(moved.statusCode).toBe(200)
    const due = new Date(moved.json().due_at).getTime()
    expect(due).toBeGreaterThanOrEqual(deadlineAt(t0, 48, 'working_days', snapshot, 'America/New_York').getTime())
    expect(due).toBeLessThanOrEqual(deadlineAt(t1, 48, 'working_days', snapshot, 'America/New_York').getTime())
    const changed: DeadlineCalendar = { ...snapshot, spec: { ...snapshot.spec, weekdays: [6, 7] } }
    expect(due).not.toBe(deadlineAt(t1, 48, 'working_days', changed, 'America/New_York').getTime())
    const restored = (await req('GET', `/v1/settings/calendars/${CZ}`, 'admin')).json()
    await req('PUT', `/v1/settings/calendars/${CZ}`, 'admin', { ...writable(restored), weekdays: [1, 2, 3, 4, 5] }, String(restored.version))
  })

  it('podproces spuštěný se základem elapsed kalendář neukládá a počítá skutečné hodiny', async () => {
    const policies = (await req('GET', '/v1/settings/policies', 'admin')).json()
    await req('PATCH', '/v1/settings/policies', 'admin', { values: { process_sla_time_basis: 'elapsed' }, reason: 'zpět' }, String(policies.version))
    const account = (await req('POST', '/v1/accounts', 'sales', { name: 'Skutečný čas', owner_id: SALES })).json()
    const openStage = pipeline.stages[0]!
    const deal = (await req('POST', '/v1/deals', 'sales', { name: 'Elapsed', account_id: account.id, pipeline_id: pipeline.id, stage_id: openStage.id, amount: czk('100.00'), owner_id: SALES })).json()
    const t0 = Date.now()
    const inst = (await req('POST', '/v1/processes', 'sales', { type: 'presales', parent_type: 'deal', parent_id: deal.id, assignee_id: ENGINEER })).json()
    const row = await t.db.selectFrom('processes.instances').select(['deadline_calendar']).where('id', '=', inst.id).executeTakeFirstOrThrow()
    expect(row.deadline_calendar).toBeNull()
    expect(new Date(inst.due_at).getTime() - t0).toBeGreaterThanOrEqual(24 * 3_600_000 - 1000)
    expect(new Date(inst.due_at).getTime() - t0).toBeLessThanOrEqual(24 * 3_600_000 + 5000)
  })
})
