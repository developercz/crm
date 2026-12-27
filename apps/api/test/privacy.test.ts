import { createHash, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { contract, createTestApp, modules, testErasureJournal, testJournalReader, testStorage, type TestApp } from './helpers.js'
import { journalKey, reapplyErasures } from '../src/platform/erasure.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const SALES = randomUUID()
const REQUESTER = randomUUID()
const APPROVER = randomUUID()
const TEAM = randomUUID()
const czk = (amount: string) => ({ amount, currency: 'CZK' })

describe.skipIf(!DATABASE_URL)('výmaz osobních údajů ve fázích (ADR-59, ADR-67, ADR-83, ADR-89, ADR-98, ADR-107)', () => {
  let t: TestApp
  const auth: Record<string, string> = {}
  let pipeline: { id: string; stages: { id: string; name: string }[] }

  const req = (method: string, url: string, who: string, payload?: object, ifMatch?: string) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: auth[who]!, ...(method === 'POST' || method === 'PATCH' ? { 'idempotency-key': randomUUID() } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) },
      ...(payload ? { payload } : {}),
    })
  const request = (payload: object) => req('POST', '/v1/privacy/erasure-requests', 'requester', payload)
  const decide = (r: { id: string; version: number }, payload: object, who = 'approver') => req('POST', `/v1/privacy/erasure-requests/${r.id}/decision`, who, payload, `"${r.version}"`)
  const get = async (id: string) => (await req('GET', `/v1/privacy/erasure-requests/${id}`, 'approver')).json()
  const eventsOf = async (id: string) => (await t.db.selectFrom('platform.outbox').select(['type', 'data']).where('aggregate_id', '=', id).orderBy('occurred_at').execute()).map((e) => ({ type: e.type, data: e.data as Record<string, unknown> }))

  const contact = async (payload: object = {}) => (await req('POST', '/v1/contacts', 'sales', { last_name: 'Nováková', first_name: 'Jana', email: `${randomUUID()}@x.cz`, owner_id: SALES, ...payload })).json()
  const convertedLead = async () => {
    const lead = (await req('POST', '/v1/leads', 'sales', { first_name: 'Eva', last_name: 'Malá', email: `${randomUUID()}@gama.cz`, company_name: `Gama ${randomUUID()}`, source: 'web', owner_id: SALES })).json().lead
    await req('POST', `/v1/leads/${lead.id}/status`, 'sales', { status: 'qualified' }, '"1"')
    const res = await req('POST', `/v1/leads/${lead.id}/convert`, 'sales', { deal_amount: czk('1000.00') }, '"2"')
    expect(res.statusCode).toBe(200)
    return { leadId: lead.id as string, ...(res.json() as { contact_id: string; deal_id: string; account_id: string }) }
  }

  // Dostupná příloha se souborem v úložišti, aby test ověřil i smazání souboru (ADR-59, ADR-107).
  const attachment = async (id: string, parentType: string, parentId: string, filename: string) => {
    const body = Buffer.from(`obsah ${filename}`)
    const sha256 = createHash('sha256').update(body).digest('hex')
    const upload = await testStorage.presignPut(`test/${id}`, { sha256Hex: sha256, size: body.length, contentType: 'application/octet-stream', expiresSeconds: 60 })
    expect((await fetch(upload.url, { method: 'PUT', headers: upload.headers, body: new Uint8Array(body) })).ok).toBe(true)
    await t.db
      .insertInto('attachments.attachments')
      .values({ id, document_id: randomUUID(), version: 1, parent_type: parentType, parent_id: parentId, filename, mime: 'application/octet-stream', size_bytes: body.length, sha256, status: 'available', source: 'upload', storage_key: `test/${id}`, uploaded_by: SALES, upload_expires_at: null, revision: 1, created_at: new Date() } as never)
      .execute()
  }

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
        name: 'Výmaz',
        team_id: TEAM,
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

  it('registr: každý modul s osobními údaji má obsluhu výmazu a jádro i leady jsou v poslední fázi', () => {
    const withData = modules.filter((m) => m.personalData)
    expect(withData.every((m) => typeof m.erase === 'function' && m.erasurePhase !== null)).toBe(true)
    const last = Math.max(...withData.map((m) => m.erasurePhase!))
    expect(modules.find((m) => m.id === 'core')!.erasurePhase).toBe(last)
    expect(modules.find((m) => m.id === 'leads')!.erasurePhase).toBe(last)
  })

  it('registr: audit má obsluhu výmazu ve fázi po obchodech a podprocesech a před vlastníky subjektu (ADR-89)', () => {
    const phase = (id: string) => modules.find((m) => m.id === id)!.erasurePhase!
    const audit = modules.find((m) => m.id === 'audit')!
    expect(audit.personalData).toBe(true)
    expect(typeof audit.erase).toBe('function')
    expect(phase('audit')).toBeGreaterThanOrEqual(Math.max(phase('deals'), phase('processes'), phase('tasks')))
    expect(phase('audit')).toBeLessThan(Math.min(phase('core'), phase('leads')))
  })

  it('podání: sloučený záznam se přesměruje, rozsah zahrne sloučené a konverzi, záznamy se zamknou', async () => {
    const conv = await convertedLead()
    const merged = await contact()
    // Kontakt z konverze je přeživší, druhý kontakt je do něj sloučený.
    await t.db.updateTable('core.contacts').set({ status: 'archived', merged_into_id: conv.contact_id }).where('id', '=', merged.id).execute()

    expect((await request({ subject_type: 'contact', subject_id: merged.id, reason_code: 'other' })).statusCode).toBe(422)
    expect((await request({ subject_type: 'contact', subject_id: randomUUID(), reason_code: 'subject_request' })).statusCode).toBe(404)
    expect((await request({ subject_type: 'contact', subject_id: merged.id, reason_code: 'subject_request', include_linked_ids: [randomUUID()] })).statusCode).toBe(422)

    const res = await request({ subject_type: 'contact', subject_id: merged.id, reason_code: 'subject_request', ticket_ref: 'GDPR-1' })
    expect(res.statusCode).toBe(201)
    const r = res.json()
    expect(contract.validateSchema('ErasureRequest', r)).toEqual([])
    expect(r).toMatchObject({ status: 'requested', subject_type: 'contact', subject_id: conv.contact_id, requested_subject_id: merged.id, requested_by: REQUESTER, modules: [] })
    expect(r.included_records).toEqual(
      expect.arrayContaining([
        { record_type: 'contact', record_id: conv.contact_id, inclusion: 'subject' },
        { record_type: 'contact', record_id: merged.id, inclusion: 'merged' },
        { record_type: 'lead', record_id: conv.leadId, inclusion: 'converted_from' },
      ]),
    )
    expect(r.included_records).toHaveLength(3)
    expect(new Date(r.due_at).getTime()).toBeGreaterThan(Date.now() + 6 * 86_400_000)

    const c = (await req('GET', `/v1/contacts/${conv.contact_id}`, 'sales')).json()
    expect(c.erasure_pending).toBe(true)
    expect((await req('PATCH', `/v1/contacts/${conv.contact_id}`, 'sales', { phone: '+420601000000' }, `"${c.version}"`)).statusCode).toBe(409)
    expect((await req('GET', `/v1/leads/${conv.leadId}`, 'sales')).json().erasure_pending).toBe(true)
    expect((await req('POST', '/v1/activities', 'sales', { kind: 'note', occurred_at: '2026-12-01T10:00:00Z', contact_id: conv.contact_id })).statusCode).toBe(409)

    const events = await eventsOf(r.id)
    expect(events.map((e) => e.type)).toEqual(['privacy.erasure_lock_acquired'])
    expect(events[0]!.data.records).toHaveLength(3)

    // Záznam smí být jen v jedné neukončené žádosti (ADR-98), i když žádost míří na jiný záznam z rozsahu.
    expect((await request({ subject_type: 'lead', subject_id: conv.leadId, reason_code: 'subject_request' })).statusCode).toBe(409)

    // Stažení jen žadatelem, s kódem důvodu. Uvolní zámek.
    expect((await req('POST', `/v1/privacy/erasure-requests/${r.id}/withdraw`, 'approver', { reason_code: 'wrong_subject' }, '"1"')).statusCode).toBe(403)
    expect((await req('POST', `/v1/privacy/erasure-requests/${r.id}/withdraw`, 'requester', { reason_code: 'other' }, '"1"')).statusCode).toBe(422)
    const w = await req('POST', `/v1/privacy/erasure-requests/${r.id}/withdraw`, 'requester', { reason_code: 'wrong_subject' }, '"1"')
    expect(w.statusCode).toBe(200)
    expect(w.json()).toMatchObject({ status: 'withdrawn', withdrawn_by: REQUESTER, withdrawal: { reason_code: 'wrong_subject' } })
    expect((await req('GET', `/v1/contacts/${conv.contact_id}`, 'sales')).json().erasure_pending).toBe(false)
    const released = (await eventsOf(r.id)).find((e) => e.type === 'privacy.erasure_lock_released')!
    expect(released.data.cause).toBe('withdrawn')
    expect((await decide(w.json(), { decision: 'approve' })).statusCode).toBe(409)

    // Po stažení lze podat novou žádost na stejné záznamy.
    expect((await request({ subject_type: 'lead', subject_id: conv.leadId, reason_code: 'subject_request' })).statusCode).toBe(201)
  })

  it('rozhodnutí: druhá osoba, zamítnutí s komentářem uvolní zámek', async () => {
    const c = await contact()
    const r = (await request({ subject_type: 'contact', subject_id: c.id, reason_code: 'objection' })).json()
    expect((await decide(r, { decision: 'approve' }, 'requester')).statusCode).toBe(403)
    expect((await decide(r, { decision: 'reject' })).statusCode).toBe(422)
    expect((await decide({ ...r, version: 9 }, { decision: 'reject', comment: 'x' })).statusCode).toBe(412)
    const res = await decide(r, { decision: 'reject', comment: 'Subjekt není v CRM' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ status: 'rejected', decided_by: APPROVER, decision_comment: 'Subjekt není v CRM' })
    expect((await req('GET', `/v1/contacts/${c.id}`, 'sales')).json().erasure_pending).toBe(false)
  })

  it('schválení: fáze proběhnou v pořadí a anonymizují data všech modulů', async () => {
    const conv = await convertedLead()
    const subject = conv.contact_id
    // Data s osobními údaji v modulech.
    const activity = (await req('POST', '/v1/activities', 'sales', { kind: 'call', occurred_at: '2026-12-01T10:00:00Z', subject: 'Hovor s Janou', body_snippet: 'tel. 601', contact_id: subject })).json()
    await t.db.updateTable('deals.deals').set({ hold_reason: 'čeká na paní Malou' }).where('id', '=', conv.deal_id).execute()
    const other = await contact({ email: 'duplicita@x.cz' })
    await t.db.insertInto('dedupe.candidates').values({ entity_type: 'contact', incoming: JSON.stringify({ email: 'jana@x.cz' }), record_id: subject, candidate_id: other.id, score: 1, status: 'open', resolution: null, decided_by: null, decided_at: null, version: 1 }).execute()
    const attachmentId = randomUUID()
    // Příloha poznámky ke kontaktu nese osobní údaje stejně jako příloha kontaktu (ADR-59).
    const activityAttachmentId = randomUUID()
    if (process.env.TEST_S3_ENDPOINT) {
      await attachment(attachmentId, 'contact', subject, 'Jana-OP.pdf')
      await attachment(activityAttachmentId, 'activity', activity.id, 'Hlasová poznámka Jana.webm')
    }

    const r = (await request({ subject_type: 'contact', subject_id: subject, reason_code: 'subject_request' })).json()
    const approved = await decide(r, { decision: 'approve' })
    expect(approved.statusCode).toBe(200)
    const body = approved.json()
    expect(contract.validateSchema('ErasureRequest', body)).toEqual([])
    expect(body.status).toBe('processing')
    const phases = [...new Set(modules.filter((m) => m.erase).map((m) => m.erasurePhase!))].sort()
    expect(body.modules.filter((m: { status: string }) => m.status === 'processing').map((m: { phase: number }) => m.phase)).toEqual(expect.arrayContaining([phases[0]]))

    await t.deliver()
    const done = await get(r.id)
    expect(done.status).toBe('completed')
    expect(done.completed_at).not.toBeNull()
    expect(done.modules.every((m: { status: string }) => m.status === 'completed')).toBe(true)
    const counts = Object.fromEntries(done.modules.map((m: { module_id: string; counts: object }) => [m.module_id, m.counts]))
    expect(counts.core).toEqual({ contacts: 1, contact_custom_history: 0 })
    expect(counts.leads).toEqual({ leads: 1, lead_custom_history: 0 })
    expect(counts.activities).toEqual({ activities: 1 })
    expect(counts.dedupe).toEqual({ candidates: 1, link_reasons: 0 })
    expect(counts.deals).toMatchObject({ deals: 1 })

    // Pořadí fází podle registru a výsledky modulů.
    const events = await eventsOf(r.id)
    const types = events.map((e) => e.type)
    expect(types[0]).toBe('privacy.erasure_lock_acquired')
    expect(types).toEqual(expect.arrayContaining(['privacy.erasure_approved', 'privacy.erasure_completed', 'privacy.erasure_lock_released']))
    expect(events.filter((e) => e.type === 'privacy.erasure_phase_started').map((e) => e.data.phase)).toEqual(phases)
    expect(events.find((e) => e.type === 'privacy.erasure_lock_released')!.data.cause).toBe('completed')

    const c = (await req('GET', `/v1/contacts/${subject}`, 'sales')).json()
    expect(c).toMatchObject({ last_name: 'anonymized', email: null, phone: null, erasure_pending: false })
    expect(c.first_name ?? null).toBeNull()
    expect(c.anonymized_at).not.toBeNull()
    const lead = (await req('GET', `/v1/leads/${conv.leadId}`, 'sales')).json()
    expect(lead).toMatchObject({ last_name: 'anonymized', email: null, erasure_pending: false })
    expect(lead.company_name).toBeUndefined()
    const act = (await req('GET', `/v1/activities?contact_id=${subject}`, 'sales')).json().items.find((a: { id: string }) => a.id === activity.id)
    expect(act.subject).toBeUndefined()
    expect(act.body_snippet).toBeUndefined()
    expect((await t.db.selectFrom('deals.deals').select('hold_reason').where('id', '=', conv.deal_id).executeTakeFirstOrThrow()).hold_reason).toBeNull()
    const cand = await t.db.selectFrom('dedupe.candidates').select(['incoming', 'status']).where('record_id', '=', subject).executeTakeFirstOrThrow()
    expect(cand).toEqual({ incoming: {}, status: 'rejected' })
    if (process.env.TEST_S3_ENDPOINT) {
      expect(counts.attachments).toEqual({ attachments: 2 })
      for (const id of [attachmentId, activityAttachmentId]) {
        const a = await t.db.selectFrom('attachments.attachments').selectAll().where('id', '=', id).executeTakeFirstOrThrow()
        expect(a).toMatchObject({ filename: 'anonymized', status: 'archived' })
        expect(a.anonymized_at).not.toBeNull()
        expect(await testStorage.head(a.storage_key)).toBeNull()
        expect((await req('POST', `/v1/attachments/${id}/download`, 'sales')).statusCode).toBe(409)
      }
    }
    const audit = await t.db.selectFrom('platform.audit_events').select('action').where('entity_id', 'in', [subject, conv.leadId, r.id]).execute()
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(['contact.anonymized', 'lead.anonymized', 'privacy.erasure_requested', 'privacy.erasure_approved', 'privacy.erasure_completed']))

    // Anonymizovaný záznam nelze znovu zahrnout do žádosti.
    expect((await request({ subject_type: 'contact', subject_id: subject, reason_code: 'subject_request' })).statusCode).toBe(409)
  })

  it.skipIf(!process.env.TEST_S3_ENDPOINT)('výmaz leadu smaže soubory příloh leadu i příloh jeho aktivit, cizí aktivita zůstane (ADR-59, ADR-107)', async () => {
    const lead = (await req('POST', '/v1/leads', 'sales', { first_name: 'Petr', last_name: 'Hlasový', email: `${randomUUID()}@hlas.cz`, source: 'web', owner_id: SALES })).json().lead
    const note = (await req('POST', '/v1/activities', 'sales', { kind: 'note', occurred_at: '2026-12-03T10:00:00Z', subject: 'Diktát po schůzce', lead_id: lead.id })).json()
    const foreign = await contact()
    const kept = (await req('POST', '/v1/activities', 'sales', { kind: 'note', occurred_at: '2026-12-03T11:00:00Z', subject: 'Jiná osoba', contact_id: foreign.id })).json()
    const [leadFile, noteFile, keptFile] = [randomUUID(), randomUUID(), randomUUID()]
    await attachment(leadFile, 'lead', lead.id, 'Petr-vizitka.jpg')
    await attachment(noteFile, 'activity', note.id, 'Hlasová poznámka Petr.webm')
    await attachment(keptFile, 'activity', kept.id, 'Zápis jiné osoby.txt')

    const r = (await request({ subject_type: 'lead', subject_id: lead.id, reason_code: 'subject_request' })).json()
    expect((await decide(r, { decision: 'approve' })).statusCode).toBe(200)
    await t.deliver()
    const done = await get(r.id)
    expect(done.status).toBe('completed')
    expect(done.modules.find((m: { module_id: string }) => m.module_id === 'attachments').counts).toEqual({ attachments: 2 })
    const rows = await t.db.selectFrom('attachments.attachments').selectAll().where('id', 'in', [leadFile, noteFile, keptFile]).execute()
    for (const a of rows) {
      if (a.id === keptFile) {
        expect(a).toMatchObject({ filename: 'Zápis jiné osoby.txt', status: 'available', anonymized_at: null })
        expect(await testStorage.head(a.storage_key)).not.toBeNull()
      } else {
        expect(a).toMatchObject({ filename: 'anonymized', status: 'archived' })
        expect(await testStorage.head(a.storage_key)).toBeNull()
      }
    }
    // Anonymizovaná příloha se v počtu příloh poznámky neobjeví.
    const items = (await req('GET', `/v1/activities?lead_id=${lead.id}`, 'sales')).json().items
    expect(items.find((a: { id: string }) => a.id === note.id).attachment_count).toBe(0)
  })

  it('po výmazu opakování založení vrátí anonymizovaný stav a technická úložiště nenesou údaje subjektu (ADR-142)', async () => {
    const key = randomUUID()
    const email = `${randomUUID()}@soukromi.cz`
    const payload = { first_name: 'Květoslava', last_name: 'Technická', email, phone: '+420777123456', owner_id: SALES }
    const send = () => t.app.inject({ method: 'POST', url: '/v1/contacts', headers: { authorization: auth.sales!, 'idempotency-key': key }, payload })
    const created = await send()
    expect(created.statusCode).toBe(201)

    const r = (await request({ subject_type: 'contact', subject_id: created.json().id, reason_code: 'subject_request' })).json()
    expect((await decide(r, { decision: 'approve' })).statusCode).toBe(200)
    await t.deliver()
    expect((await get(r.id)).status).toBe('completed')

    const again = await send()
    expect(again.statusCode).toBe(201)
    expect(again.headers['idempotent-replayed']).toBe('true')
    expect(again.json()).toMatchObject({ id: created.json().id, last_name: 'anonymized', email: null, phone: null })
    const stores = JSON.stringify([
      await t.db.selectFrom('platform.idempotency_keys').selectAll().execute(),
      await t.db.selectFrom('platform.inbox').selectAll().execute(),
    ])
    expect(stores).not.toMatch(/Květoslava|Technická|soukromi\.cz|777123456/)
  })

  it('výmaz kontaktu anonymizuje úkoly a komentáře podprocesů jeho obchodů i komentář rozhodnutí (ADR-128)', async () => {
    // Kontakt bez leadu je hlavním kontaktem obchodu, obchod má úkol a podproces založený přímo na obchodě.
    const subject = await contact({ last_name: 'Dvořáková' })
    const accountId = (await req('POST', '/v1/accounts', 'sales', { name: `Delta ${randomUUID()}`, owner_id: SALES })).json().id
    const deal = (
      await req('POST', '/v1/deals', 'sales', { name: 'Servis', account_id: accountId, primary_contact_id: subject.id, pipeline_id: pipeline.id, stage_id: pipeline.stages[0]!.id, amount: czk('10.00'), owner_id: SALES })
    ).json()
    const task = (await req('POST', '/v1/tasks', 'sales', { title: 'Zavolat paní Dvořákové na 601 123 456', due_at: '2027-01-10T09:00:00Z', related: { deal_id: deal.id } })).json()
    const other = (await req('POST', '/v1/tasks', 'sales', { title: 'Jiný úkol', due_at: '2027-01-10T09:00:00Z', related: { account_id: accountId } })).json()
    const started = await req('POST', '/v1/processes', 'sales', { type: 'presales', parent_type: 'deal', parent_id: deal.id })
    expect(started.statusCode).toBe(201)
    await t.db.insertInto('processes.history').values({ process_id: started.json().id, change_type: 'commented', comment: 'Paní Dvořáková chce demo' } as never).execute()

    const r = (await request({ subject_type: 'contact', subject_id: subject.id, reason_code: 'subject_request' })).json()
    expect((await decide(r, { decision: 'approve', comment: 'Žádost paní Dvořákové ověřena' })).statusCode).toBe(200)
    await t.deliver()
    const done = await get(r.id)
    expect(done.status).toBe('completed')
    expect(done.decision_comment ?? null).toBeNull()

    const anonymized = (await req('GET', `/v1/tasks/${task.id}`, 'sales')).json()
    expect(contract.validateSchema('Task', anonymized)).toEqual([])
    expect(anonymized).toMatchObject({ title: 'anonymized', status: 'open' })
    expect(anonymized.anonymized_at).not.toBeNull()
    expect((await req('GET', `/v1/tasks/${other.id}`, 'sales')).json()).toMatchObject({ title: 'Jiný úkol', anonymized_at: null })
    const comments = await t.db.selectFrom('processes.history').select('comment').where('process_id', '=', started.json().id).where('comment', 'is not', null).execute()
    expect(comments).toEqual([])
    const counts = Object.fromEntries(done.modules.map((m: { module_id: string; counts: object }) => [m.module_id, m.counts]))
    expect(counts.tasks).toEqual({ tasks: 1 })
  })

  it('výmaz projde všemi fázemi i s vypnutými moduly úkolů, aktivit a příloh (ADR-83, ADR-137, ADR-155)', async () => {
    const subject = await contact({ last_name: 'Vypnutá' })
    const accountId = (await req('POST', '/v1/accounts', 'sales', { name: `Zeta ${randomUUID()}`, owner_id: SALES })).json().id
    const deal = (
      await req('POST', '/v1/deals', 'sales', { name: 'Údržba', account_id: accountId, primary_contact_id: subject.id, pipeline_id: pipeline.id, stage_id: pipeline.stages[0]!.id, amount: czk('10.00'), owner_id: SALES })
    ).json()
    const task = (await req('POST', '/v1/tasks', 'sales', { title: 'Zavolat paní Vypnuté', due_at: '2027-01-10T09:00:00Z', related: { deal_id: deal.id } })).json()
    await req('POST', '/v1/activities', 'sales', { kind: 'call', occurred_at: '2026-12-01T10:00:00Z', subject: 'Hovor s paní Vypnutou', contact_id: subject.id })
    const flag = (key: string, enabled: boolean, ifMatch?: string) =>
      t.app.inject({ method: 'PUT', url: `/v1/settings/features/${key}`, headers: { authorization: auth.approver!, ...(ifMatch ? { 'if-match': ifMatch } : {}) }, payload: { enabled, reason: 'test výmazu' } })
    // Vypíná se od závislých modulů: přílohy závisí na aktivitách, import na aktivitách a úkolech (ADR-155).
    for (const m of ['attachments', 'import', 'activities', 'tasks']) expect((await flag(`module.${m}`, false)).statusCode).toBe(200)
    try {
      const r = (await request({ subject_type: 'contact', subject_id: subject.id, reason_code: 'subject_request' })).json()
      expect((await decide(r, { decision: 'approve' })).statusCode).toBe(200)
      await t.deliver()
      const done = await get(r.id)
      expect(done.status).toBe('completed')
      const counts = Object.fromEntries(done.modules.map((m: { module_id: string; counts: object }) => [m.module_id, m.counts]))
      expect(counts.tasks).toEqual({ tasks: 1 })
      expect(counts.activities).toEqual({ activities: 1 })
      // Moduly příloh a importu se fáze účastnily, i když jsou vypnuté.
      expect(done.modules.find((m: { module_id: string }) => m.module_id === 'attachments').status).toBe('completed')
      expect(counts.import).toEqual({ import_issues: 0 })
      expect((await t.db.selectFrom('tasks.tasks').select('title').where('id', '=', task.id).executeTakeFirstOrThrow()).title).toBe('anonymized')
    } finally {
      for (const m of ['tasks', 'activities', 'import', 'attachments']) expect((await flag(`module.${m}`, true, '"1"')).statusCode).toBe(200)
    }
  })

  it('konverze bez názvu obchodu a firmy leadu pojmenuje obchod podle firmy, ne podle osoby (ADR-128)', async () => {
    const accountId = (await req('POST', '/v1/accounts', 'sales', { name: 'Epsilon a.s.', owner_id: SALES })).json().id
    const lead = (await req('POST', '/v1/leads', 'sales', { last_name: 'Procházková', source: 'web', owner_id: SALES })).json().lead
    await req('POST', `/v1/leads/${lead.id}/status`, 'sales', { status: 'qualified' }, '"1"')
    const res = await req('POST', `/v1/leads/${lead.id}/convert`, 'sales', { account_id: accountId, deal_amount: czk('1.00') }, '"2"')
    expect(res.statusCode).toBe(200)
    expect((await req('GET', `/v1/deals/${res.json().deal_id}`, 'sales')).json().name).toBe('Epsilon a.s.')
  })

  it('telefon a jméno leadu mají stejná pravidla jako kontakt, takže konverze nespadne (ADR-128)', async () => {
    const bad = await req('POST', '/v1/leads', 'sales', { last_name: 'Malý', phone: '601 123 456', source: 'web', owner_id: SALES })
    expect(bad.statusCode).toBe(422)
    expect(bad.json().errors[0].field).toContain('phone')
    expect((await req('POST', '/v1/leads', 'sales', { last_name: 'x'.repeat(101), source: 'web', owner_id: SALES })).statusCode).toBe(422)
    expect((await req('POST', '/v1/leads', 'sales', { last_name: 'Malý', phone: '+420601123456', source: 'web', owner_id: SALES })).statusCode).toBe(201)
  })

  it.skipIf(!process.env.TEST_S3_ENDPOINT)('dokončený výmaz jde do samostatného bucketu deníku a po obnově ze zálohy se uplatní znovu (ADR-133, ADR-148)', async () => {
    const lead = (await req('POST', '/v1/leads', 'sales', { last_name: 'Obnovená', source: 'web', owner_id: SALES })).json().lead
    const task = (await req('POST', '/v1/tasks', 'sales', { title: 'Zavolat paní Obnovené', due_at: '2027-01-10T09:00:00Z', related: { lead_id: lead.id } })).json()
    const r = (await request({ subject_type: 'lead', subject_id: lead.id, reason_code: 'subject_request' })).json()
    expect((await decide(r, { decision: 'approve' })).statusCode).toBe(200)
    await t.deliver()
    expect((await get(r.id)).status).toBe('completed')
    const reader = testJournalReader()
    const text = await reader.get(journalKey(r.id))
    const entry = JSON.parse(text!)
    // Do bucketu příloh se deník už nezapisuje.
    expect(await testStorage.getText(journalKey(r.id))).toBeNull()
    expect(entry).toMatchObject({ request_id: r.id, subject_type: 'lead', subject_id: lead.id })
    expect(text).not.toMatch(/Obnoven/)

    // Obnova k času před výmazem vrátí osobní údaje i bez záznamu o žádosti.
    await t.db.updateTable('leads.leads').set({ last_name: 'Obnovená', anonymized_at: null }).where('id', '=', lead.id).execute()
    await t.db.updateTable('tasks.tasks').set({ title: 'Zavolat paní Obnovené', anonymized_at: null }).where('id', '=', task.id).execute()
    const sources = { journal: reader, legacy: testErasureJournal.legacy, validate: testErasureJournal.validate }
    const result = await reapplyErasures(t.db, modules, sources)
    expect(result).toMatchObject({ applied: true, invalid: [] })
    expect(result.requests).toBeGreaterThanOrEqual(1)
    expect((await req('GET', `/v1/leads/${lead.id}`, 'sales')).json().last_name).toBe('anonymized')
    expect((await req('GET', `/v1/tasks/${task.id}`, 'sales')).json().title).toBe('anonymized')
    // Opakované uplatnění nic nezmění.
    const again = await reapplyErasures(t.db, modules, sources)
    expect(Object.entries(again.counts).filter(([k, n]) => k.startsWith('leads.') && n > 0)).toEqual([])
    const audit = await t.db.selectFrom('platform.audit_events').select('action').where('entity_id', '=', r.id).execute()
    expect(audit.map((a) => a.action)).toContain('privacy.erasure_reapplied')
  })

  it('fáze po lhůtě selže s timeout a opakování pokračuje od nedokončené fáze', async () => {
    const c = await contact()
    const r = (await request({ subject_type: 'contact', subject_id: c.id, reason_code: 'retention_expired' })).json()
    const approved = (await decide(r, { decision: 'approve' })).json()
    await t.db.updateTable('privacy.module_runs').set({ deadline_at: new Date(Date.now() - 1000) }).where('request_id', '=', r.id).where('status', '=', 'processing').execute()
    expect(await t.scheduler.run('privacy.phase_timeout')).toBe(1)
    const failed = await get(r.id)
    expect(failed.status).toBe('failed')
    const failedRuns = failed.modules.filter((m: { status: string }) => m.status === 'failed')
    expect(failedRuns.every((m: { error_code: string }) => m.error_code === 'timeout')).toBe(true)
    const failure = (await eventsOf(r.id)).find((e) => e.type === 'privacy.erasure_failed')!
    expect(failure.data).toMatchObject({ phase: failedRuns[0].phase, error_code: 'timeout' })
    expect((await req('GET', `/v1/contacts/${c.id}`, 'sales')).json().erasure_pending).toBe(true)

    // Pozdní výsledek z původní fáze se po lhůtě ignoruje, takže doručení nic nezmění.
    await t.deliver()
    expect((await get(r.id)).status).toBe('failed')

    expect((await req('POST', `/v1/privacy/erasure-requests/${r.id}/retry`, 'approver', undefined, `"${approved.version}"`)).statusCode).toBe(412)
    const retry = await req('POST', `/v1/privacy/erasure-requests/${r.id}/retry`, 'approver', undefined, `"${failed.version}"`)
    expect(retry.statusCode).toBe(202)
    expect(retry.json().status).toBe('processing')
    await t.deliver()
    expect((await get(r.id)).status).toBe('completed')
    expect((await req('GET', `/v1/contacts/${c.id}`, 'sales')).json()).toMatchObject({ last_name: 'anonymized', erasure_pending: false })
    expect((await req('POST', `/v1/privacy/erasure-requests/${r.id}/retry`, 'approver', undefined, `"${(await get(r.id)).version}"`)).statusCode).toBe(409)
  })

  it('nerozhodnutá žádost po lhůtě publikuje událost jednou a zůstává requested', async () => {
    const c = await contact()
    const r = (await request({ subject_type: 'contact', subject_id: c.id, reason_code: 'consent_withdrawn' })).json()
    await t.db.updateTable('privacy.erasure_requests').set({ due_at: new Date(Date.now() - 1000) }).where('id', '=', r.id).execute()
    expect(await t.scheduler.run('privacy.decision_overdue')).toBeGreaterThanOrEqual(1)
    expect(await t.scheduler.run('privacy.decision_overdue')).toBe(0)
    expect((await eventsOf(r.id)).filter((e) => e.type === 'privacy.erasure_decision_overdue')).toHaveLength(1)
    expect((await get(r.id)).status).toBe('requested')
    const gauge = modules.find((m) => m.id === 'privacy')!.gauges!.find((g) => g.name === 'crm_erasure_requests_overdue')!
    expect(await gauge.read(t.db)).toBeGreaterThanOrEqual(1)
  })

  it('seznam vidí držitel crm:privacy:approve, obchodník ne', async () => {
    const list = await req('GET', '/v1/privacy/erasure-requests?limit=50&status=requested', 'approver')
    expect(list.statusCode).toBe(200)
    expect(list.json().items.every((i: { status: string }) => i.status === 'requested')).toBe(true)
    expect((await req('GET', '/v1/privacy/erasure-requests?limit=50', 'sales')).statusCode).toBe(403)
  })
})
