import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp } from './helpers.js'
import { recordSourceActivity } from '../src/modules/activities/index.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const SALES = randomUUID()
const REQUESTER = randomUUID()
const APPROVER = randomUUID()
const TEAM = randomUUID()
const czk = (amount: string) => ({ amount, currency: 'CZK' })
const SHA = 'a'.repeat(64)
const ANONYMIZED_TYPE = 'https://crm.example.cz/problems/subject-anonymized'

// Po dokončené anonymizaci API odmítne s 409 subject-anonymized každý zápis, který by k anonymizovanému kontaktu
// nebo leadu připojil nové údaje. Čtení zůstává (ADR-170, upřesňuje ADR-59 a ADR-83).
describe.skipIf(!DATABASE_URL)('zápis k anonymizovanému kontaktu a leadu (ADR-170)', () => {
  let t: TestApp
  const auth: Record<string, string> = {}
  let pipeline: { id: string; stages: { id: string }[] }
  let accountId: string
  // Anonymizovaný kontakt s aktivitou, přílohou a obchodem, anonymizovaný lead s úkolem a předprodejem.
  const c = { id: '', activityId: '', documentId: '', dealId: '', taskId: '' }
  const l = { id: '', taskId: '', processId: '' }

  const req = (method: string, url: string, who: string, payload?: object, ifMatch?: string) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: auth[who]!, ...(method === 'POST' || method === 'PATCH' ? { 'idempotency-key': randomUUID() } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) },
      ...(payload ? { payload } : {}),
    })
  const expectAnonymized = (res: { statusCode: number; json(): { type: string; detail?: string } }) => {
    expect(res.statusCode).toBe(409)
    expect(res.json().type).toBe(ANONYMIZED_TYPE)
    expect(res.json().detail).toBeTruthy()
  }
  const contact = async (last_name: string) => (await req('POST', '/v1/contacts', 'sales', { last_name, first_name: 'Jana', email: `${randomUUID()}@x.cz`, owner_id: SALES })).json()
  const lead = async () => (await req('POST', '/v1/leads', 'sales', { first_name: 'Eva', last_name: 'Malá', email: `${randomUUID()}@gama.cz`, company_name: `Gama ${randomUUID()}`, source: 'web', owner_id: SALES })).json().lead
  const erase = async (subject_type: string, subject_id: string) => {
    const r = (await req('POST', '/v1/privacy/erasure-requests', 'requester', { subject_type, subject_id, reason_code: 'subject_request' })).json()
    expect((await req('POST', `/v1/privacy/erasure-requests/${r.id}/decision`, 'approver', { decision: 'approve' }, `"${r.version}"`)).statusCode).toBe(200)
    await t.deliver()
    expect((await req('GET', `/v1/privacy/erasure-requests/${r.id}`, 'approver')).json().status).toBe('completed')
  }
  const attachmentRow = (parentType: string, parentId: string, status: string, documentId = randomUUID()) => {
    const id = randomUUID()
    return t.db
      .insertInto('attachments.attachments')
      .values({ id, document_id: documentId, version: 1, parent_type: parentType, parent_id: parentId, filename: 'doklad.pdf', mime: 'application/pdf', size_bytes: 3, sha256: SHA, status, source: 'upload', storage_key: `test/${id}`, upload_key: null, uploaded_by: SALES, upload_expires_at: new Date(Date.now() + 600_000), revision: 1, created_at: new Date() } as never)
      .execute()
      .then(() => ({ id, documentId }))
  }
  const init = (parent_type: string, parent_id: string, extra: object = {}) => req('POST', '/v1/attachments', 'sales', { parent_type, parent_id, filename: 'nový.pdf', mime: 'application/pdf', size_bytes: 3, sha256: SHA, ...extra })
  const activity = (links: object) => req('POST', '/v1/activities', 'sales', { kind: 'note', occurred_at: '2026-12-20T10:00:00Z', subject: 'Nová poznámka', ...links })

  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
    auth.sales = `Bearer ${await t.token(SALES, ['sales'])}`
    auth.requester = `Bearer ${await t.token(REQUESTER, ['admin'])}`
    auth.approver = `Bearer ${await t.token(APPROVER, ['admin'])}`
    for (const who of ['sales', 'requester', 'approver']) await req('GET', '/v1/users/me', who)
    await t.db.insertInto('org.teams').values({ id: TEAM, name: 'Prodej', status: 'active', version: 1 } as never).execute()
    await req('POST', '/v1/org/assignments', 'approver', { user_id: SALES, team_id: TEAM, valid_from: '2020-01-01', reason: 'nástup' })
    pipeline = (
      await req('POST', '/v1/pipelines', 'approver', {
        name: 'Anonymizace',
        team_id: TEAM,
        stages: [
          { name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10 },
          { name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 20, is_won: true },
          { name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 30, is_lost: true },
        ],
      })
    ).json()
    accountId = (await req('POST', '/v1/accounts', 'sales', { name: `Delta ${randomUUID()}`, owner_id: SALES })).json().id

    c.id = (await contact('Anonymní')).id
    c.activityId = (await activity({ contact_id: c.id })).json().id
    c.documentId = (await attachmentRow('contact', c.id, 'available')).documentId
    c.dealId = (await req('POST', '/v1/deals', 'sales', { name: 'Servis', account_id: accountId, pipeline_id: pipeline.id, stage_id: pipeline.stages[0]!.id, amount: czk('10.00'), owner_id: SALES })).json().id
    c.taskId = (await req('POST', '/v1/tasks', 'sales', { title: 'Zavolat panu Novému', due_at: '2027-01-10T09:00:00Z', related: { contact_id: c.id } })).json().id
    await erase('contact', c.id)

    l.id = (await lead()).id
    l.taskId = (await req('POST', '/v1/tasks', 'sales', { title: 'Zavolat paní Malé', due_at: '2027-01-10T09:00:00Z', related: { lead_id: l.id } })).json().id
    const started = await req('POST', '/v1/processes', 'sales', { type: 'presales', parent_type: 'lead', parent_id: l.id })
    expect(started.statusCode).toBe(201)
    l.processId = started.json().id
    await erase('lead', l.id)
  })
  afterAll(async () => {
    await t?.close()
  })

  it('úprava a archivace samotného záznamu, změna stavu a konverze leadu', async () => {
    const ct = (await req('GET', `/v1/contacts/${c.id}`, 'sales')).json()
    expectAnonymized(await req('PATCH', `/v1/contacts/${c.id}`, 'sales', { first_name: 'Jana' }, `"${ct.version}"`))
    expectAnonymized(await req('POST', `/v1/contacts/${c.id}/archive`, 'sales', {}, `"${ct.version}"`))
    const ld = (await req('GET', `/v1/leads/${l.id}`, 'sales')).json()
    expectAnonymized(await req('PATCH', `/v1/leads/${l.id}`, 'sales', { first_name: 'Eva' }, `"${ld.version}"`))
    expectAnonymized(await req('POST', `/v1/leads/${l.id}/status`, 'sales', { status: 'contacted' }, `"${ld.version}"`))
  })

  it('aktivita s vazbou na kontakt nebo lead', async () => {
    expectAnonymized(await activity({ contact_id: c.id }))
    expectAnonymized(await activity({ lead_id: l.id }))
    // Aktivita jen k obchodu anonymizovaného kontaktu vzniká, obchod subjektem výmazu není.
    expect((await activity({ deal_id: c.dealId })).statusCode).toBe(201)
  })

  it.skipIf(!process.env.TEST_S3_ENDPOINT)('příloha kontaktu, leadu a aktivity subjektu, nová verze přílohy i dokončení nahrání', async () => {
    expectAnonymized(await init('contact', c.id))
    expectAnonymized(await init('lead', l.id))
    expectAnonymized(await init('activity', c.activityId))
    expectAnonymized(await init('contact', c.id, { document_id: c.documentId }))
    // Rozpracované nahrání, které by obešlo kontrolu při zahájení, nejde ani potvrdit.
    const pending = await attachmentRow('lead', l.id, 'pending')
    expectAnonymized(await req('POST', `/v1/attachments/${pending.id}/complete`, 'sales', {}, '"1"'))
    expect((await init('deal', c.dealId)).statusCode).toBe(201)
  })

  it('úkol ke kontaktu: výmaz kontaktu anonymizuje jeho úkoly a nový úkol k anonymizovanému kontaktu nevznikne (ADR-316)', async () => {
    expectAnonymized(await req('POST', '/v1/tasks', 'sales', { title: 'Nový úkol', due_at: '2027-01-10T09:00:00Z', related: { contact_id: c.id } }))
    const task = (await req('GET', `/v1/tasks/${c.taskId}`, 'sales')).json()
    expect(task).toMatchObject({ title: 'anonymized', related: { contact_id: c.id } })
    expect(task.anonymized_at).not.toBeNull()
  })

  it('úkol k leadu a změna názvu anonymizovaného úkolu, stav úkolu se změnit smí', async () => {
    expectAnonymized(await req('POST', '/v1/tasks', 'sales', { title: 'Nový úkol', due_at: '2027-01-10T09:00:00Z', related: { lead_id: l.id } }))
    const task = (await req('GET', `/v1/tasks/${l.taskId}`, 'sales')).json()
    expect(task.title).toBe('anonymized')
    expectAnonymized(await req('PATCH', `/v1/tasks/${l.taskId}`, 'sales', { title: 'Zavolat paní Malé znovu' }, `"${task.version}"`))
    const done = await req('PATCH', `/v1/tasks/${l.taskId}`, 'sales', { status: 'done' }, `"${task.version}"`)
    expect(done.statusCode).toBe(200)
    expect(done.json()).toMatchObject({ title: 'anonymized', status: 'done' })
  })

  it('vazba záznamů s anonymizovaným kontaktem nebo leadem', async () => {
    const other = await contact('Jiná')
    expectAnonymized(await req('POST', '/v1/record-links', 'approver', { entity_type: 'contact', record_ids: [other.id, c.id] }))
    const otherLead = await lead()
    expectAnonymized(await req('POST', '/v1/record-links', 'approver', { entity_type: 'lead', record_ids: [l.id, otherLead.id] }))
    expect((await t.db.selectFrom('dedupe.record_links').select('id').where('record_a', 'in', [c.id, l.id]).execute()).length + (await t.db.selectFrom('dedupe.record_links').select('id').where('record_b', 'in', [c.id, l.id]).execute()).length).toBe(0)
  })

  it('vazba k záznamu zamčenému žádostí o výmaz vrací 409 conflict (ADR-89)', async () => {
    const locked = await contact('Zamčená')
    const other = await contact('Volná')
    expect((await req('POST', '/v1/privacy/erasure-requests', 'requester', { subject_type: 'contact', subject_id: locked.id, reason_code: 'subject_request' })).statusCode).toBe(201)
    const res = await req('POST', '/v1/record-links', 'approver', { entity_type: 'contact', record_ids: [locked.id, other.id] })
    expect(res.statusCode).toBe(409)
    expect(res.json().type).toBe('https://crm.example.cz/problems/conflict')
  })

  it('hlavní kontakt obchodu a kontakt konverze', async () => {
    expectAnonymized(await req('POST', '/v1/deals', 'sales', { name: 'Nový', account_id: accountId, primary_contact_id: c.id, pipeline_id: pipeline.id, stage_id: pipeline.stages[0]!.id, amount: czk('10.00'), owner_id: SALES }))
    const deal = (await req('GET', `/v1/deals/${c.dealId}`, 'sales')).json()
    expectAnonymized(await req('PATCH', `/v1/deals/${c.dealId}`, 'sales', { primary_contact_id: c.id }, `"${deal.version}"`))
    const fresh = await lead()
    await req('POST', `/v1/leads/${fresh.id}/status`, 'sales', { status: 'qualified' }, '"1"')
    expectAnonymized(await req('POST', `/v1/leads/${fresh.id}/convert`, 'sales', { contact_id: c.id, deal_amount: czk('1000.00') }, '"2"'))
  })

  it('podproces leadu: výmaz ho zrušil, spuštění, posun, zrušení i přeřazení vrací subject-anonymized (ADR-171)', async () => {
    expectAnonymized(await req('POST', '/v1/processes', 'sales', { type: 'presales', parent_type: 'lead', parent_id: l.id }))
    expect((await req('GET', `/v1/processes/${l.processId}`, 'sales')).json().status).toBe('cancelled')
    // Podproces, který zůstal aktivní z doby před ADR-171, se posunout, zrušit ani přeřadit nedá.
    await t.db.updateTable('processes.instances').set({ status: 'active', finished_at: null }).where('id', '=', l.processId).execute()
    const p = (await req('GET', `/v1/processes/${l.processId}`, 'sales')).json()
    expectAnonymized(await req('POST', `/v1/processes/${l.processId}/transition`, 'sales', { stage_id: randomUUID() }, `"${p.version}"`))
    expectAnonymized(await req('POST', `/v1/processes/${l.processId}/cancel`, 'sales', { reason: 'Paní Malá už nemá zájem' }, `"${p.version}"`))
    expectAnonymized(await req('POST', `/v1/processes/${l.processId}/assignee`, 'approver', { assignee_id: SALES, reason: 'Převzetí' }, `"${p.version}"`))
    const history = await t.db.selectFrom('processes.history').select('comment').where('process_id', '=', l.processId).where('comment', 'is not', null).execute()
    expect(history).toEqual([{ comment: 'erased' }])
  })

  it('konektor a import: aktivita ze zdroje k anonymizovanému subjektu nevznikne', async () => {
    const write = (input: { contactId?: string; leadId?: string }) =>
      t.db.transaction().execute((tx) =>
        recordSourceActivity(tx, { kind: 'email', occurredAt: new Date(), subject: 'Re: nabídka', actorId: SALES, sourceSystem: 'mail_m365', externalId: randomUUID(), ...input }, { events: null, actor: { type: 'system', id: null }, correlationId: randomUUID() }),
      )
    expect(await write({ contactId: c.id })).toEqual({ result: 'locked' })
    expect(await write({ leadId: l.id })).toEqual({ result: 'locked' })
  })

  it('čtení zůstává: detail, časová osa, přílohy, úkol a podproces', async () => {
    expect((await req('GET', `/v1/contacts/${c.id}`, 'sales')).json()).toMatchObject({ last_name: 'anonymized' })
    expect((await req('GET', `/v1/leads/${l.id}`, 'sales')).json()).toMatchObject({ last_name: 'anonymized' })
    const timeline = await req('GET', `/v1/activities?contact_id=${c.id}`, 'sales')
    expect(timeline.statusCode).toBe(200)
    expect(timeline.json().items.map((a: { id: string }) => a.id)).toEqual([c.activityId])
    expect((await req('GET', `/v1/attachments?parent_type=contact&parent_id=${c.id}&include_archived=true`, 'sales')).statusCode).toBe(200)
    expect((await req('GET', `/v1/processes/${l.processId}/history`, 'sales')).statusCode).toBe(200)
  })

  it('sloučený kontakt se anonymizuje s přeživším a zápis k němu vrací také 409 (ADR-83)', async () => {
    const survivor = await contact('Přeživší')
    const merged = await contact('Sloučená')
    await t.db.updateTable('core.contacts').set({ merged_into_id: survivor.id }).where('id', '=', merged.id).execute()
    await erase('contact', merged.id)
    expectAnonymized(await activity({ contact_id: merged.id }))
    expectAnonymized(await activity({ contact_id: survivor.id }))
  })

  // Souběh: zápis začne, když anonymizace kontaktu ještě není potvrzená. Bez sdíleného zámku řádku by zápis četl
  // poslední potvrzený stav (bez zámku i anonymizace) a prošel. Se zámkem počká na konec transakce anonymizace a odmítne.
  describe('souběh s dokončením anonymizace', () => {
    const race = async (subject: { table: 'core.contacts' | 'leads.leads'; id: string }, write: () => Promise<{ statusCode: number; json(): { type: string } }>) => {
      let pending: Promise<{ statusCode: number; json(): { type: string } }> | null = null
      let settled = false
      await t.db.transaction().execute(async (tx) => {
        // Stejný konečný stav jako obsluha výmazu vlastníka a uvolnění zámku v jedné transakci.
        await tx.updateTable(subject.table).set({ last_name: 'anonymized', email: null, anonymized_at: new Date(), erasure_pending: false }).where('id', '=', subject.id).execute()
        pending = write().then((r) => ((settled = true), r))
        await new Promise((r) => setTimeout(r, 400))
        // Zápis čeká na sdílený zámek řádku, dokud anonymizace neskončí.
        expect(settled).toBe(false)
      })
      return pending!
    }

    it('aktivita ke kontaktu', async () => {
      const subject = await contact('Souběžná')
      expectAnonymized(await race({ table: 'core.contacts', id: subject.id }, () => activity({ contact_id: subject.id })))
      expect(await t.db.selectFrom('activities.activities').select('id').where('contact_id', '=', subject.id).execute()).toEqual([])
    })

    it.skipIf(!process.env.TEST_S3_ENDPOINT)('příloha k aktivitě kontaktu', async () => {
      const subject = await contact('Souběžná příloha')
      const act = (await activity({ contact_id: subject.id })).json()
      expectAnonymized(await race({ table: 'core.contacts', id: subject.id }, () => init('activity', act.id)))
      expect(await t.db.selectFrom('attachments.attachments').select('id').where('parent_id', '=', act.id).execute()).toEqual([])
    })

    it('úkol k leadu', async () => {
      const subject = await lead()
      expectAnonymized(await race({ table: 'leads.leads', id: subject.id }, () => req('POST', '/v1/tasks', 'sales', { title: 'Souběh', due_at: '2027-01-10T09:00:00Z', related: { lead_id: subject.id } })))
    })

    it('vazba záznamů', async () => {
      const subject = await contact('Souběžná vazba')
      const other = await contact('Druhá')
      expectAnonymized(await race({ table: 'core.contacts', id: subject.id }, () => req('POST', '/v1/record-links', 'approver', { entity_type: 'contact', record_ids: [subject.id, other.id] })))
    })
  })
})
