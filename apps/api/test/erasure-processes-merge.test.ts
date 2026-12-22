import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestApp, modules, type TestApp } from './helpers.js'
import { recordSourceActivity } from '../src/modules/activities/index.js'
import type { ErasureScope } from '../src/platform/modules.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL
const S3 = !!process.env.TEST_S3_ENDPOINT
const SALES = randomUUID()
const REQUESTER = randomUUID()
const APPROVER = randomUUID()
const TEAM = randomUUID()
const SHA = 'b'.repeat(64)
const czk = (amount: string) => ({ amount, currency: 'CZK' })
const TYPE = (slug: string) => `https://crm.example.cz/problems/${slug}`

type Res = Awaited<ReturnType<TestApp['app']['inject']>>

// Navazuje na ADR-170. Výmaz ruší aktivní podprocesy leadu, akce podprocesu respektují zámek žádosti, zrušení vazby
// se zamčeným nebo anonymizovaným záznamem je bez volného textu, sloučení anonymizovaného záznamu vrací subject-anonymized
// (ADR-171) a zápis ke sloučenému záznamu vrací 409 conflict (ADR-172).
describe.skipIf(!DATABASE_URL)('výmaz, podprocesy, vazby a sloučené záznamy (ADR-171, ADR-172)', () => {
  let t: TestApp
  const auth: Record<string, string> = {}
  let pipeline: { id: string; stages: { id: string }[] }
  let accountId: string

  const req = (method: string, url: string, who: string, payload?: object, ifMatch?: string) =>
    t.app.inject({
      method: method as 'POST',
      url,
      headers: { authorization: auth[who]!, ...(method === 'POST' || method === 'PATCH' ? { 'idempotency-key': randomUUID() } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) },
      ...(payload ? { payload } : {}),
    }) as Promise<Res>
  const expectProblem = (res: Res, slug: string) => {
    expect(res.statusCode).toBe(409)
    expect(res.json().type).toBe(TYPE(slug))
    expect(res.json().detail).toBeTruthy()
  }
  const contact = async (last_name: string, extra: object = {}) => (await req('POST', '/v1/contacts', 'sales', { last_name, first_name: 'Jana', email: `${randomUUID()}@x.cz`, owner_id: SALES, ...extra })).json() as { id: string; version: number }
  const lead = async () => (await req('POST', '/v1/leads', 'sales', { first_name: 'Eva', last_name: 'Malá', email: `${randomUUID()}@gama.cz`, company_name: `Gama ${randomUUID()}`, source: 'web', owner_id: SALES })).json().lead as { id: string; version: number }
  const account = async (name: string) => (await req('POST', '/v1/accounts', 'sales', { name: `${name} ${randomUUID()}`, owner_id: SALES })).json() as { id: string }
  const requestErasure = async (subject_type: string, subject_id: string) => {
    const r = await req('POST', '/v1/privacy/erasure-requests', 'requester', { subject_type, subject_id, reason_code: 'subject_request' })
    expect(r.statusCode).toBe(201)
    return r.json() as { id: string; version: number }
  }
  const erase = async (subject_type: string, subject_id: string) => {
    const r = await requestErasure(subject_type, subject_id)
    expect((await req('POST', `/v1/privacy/erasure-requests/${r.id}/decision`, 'approver', { decision: 'approve' }, `"${r.version}"`)).statusCode).toBe(200)
    await t.deliver()
    expect((await req('GET', `/v1/privacy/erasure-requests/${r.id}`, 'approver')).json().status).toBe('completed')
  }
  const presales = async (leadId: string) => {
    const r = await req('POST', '/v1/processes', 'sales', { type: 'presales', parent_type: 'lead', parent_id: leadId })
    expect(r.statusCode).toBe(201)
    return r.json() as { id: string; version: number; status: string }
  }
  const getProcess = async (id: string) => (await req('GET', `/v1/processes/${id}`, 'approver')).json() as { id: string; version: number; status: string; due_at: string | null }
  const historyOf = (id: string) => t.db.selectFrom('processes.history').select(['change_type', 'actor_id', 'comment']).where('process_id', '=', id).orderBy('id').execute()
  const link = async (entity_type: string, a: string, b: string) => {
    const r = await req('POST', '/v1/record-links', 'approver', { entity_type, record_ids: [a, b] })
    expect(r.statusCode).toBe(201)
    return r.json() as { id: string; version: number }
  }
  const removeLink = (id: string, body: object) => req('POST', `/v1/record-links/${id}/remove`, 'approver', body, '"1"')
  const linkAuditReasons = async (id: string) => (await t.db.selectFrom('platform.audit_events').select('reason').where('entity_type', '=', 'record_link').where('entity_id', '=', id).where('action', '=', 'dedupe.link_removed').execute()).map((r) => r.reason)
  const candidate = async (entity_type: string, record_id: string, candidate_id: string) => {
    const row = await t.db.insertInto('dedupe.candidates').values({ entity_type, incoming: '{}', record_id, candidate_id, score: '0.95', status: 'open', resolution: null, decided_by: null, decided_at: null, version: 1 } as never).returning(['id', 'version']).executeTakeFirstOrThrow()
    return { id: Number(row.id), version: row.version }
  }
  // Přijetí shody sloučí record_id do candidate_id (výchozí politika merge, přežije kandidát).
  const merge = async (entity_type: string, survivor: string, merged: string) => req('POST', `/v1/dedupe/candidates/${(await candidate(entity_type, merged, survivor)).id}/decision`, 'approver', { decision: 'accept' }, '"1"')
  const attachmentRow = async (parentType: string, parentId: string, status: string) => {
    const id = randomUUID()
    await t.db
      .insertInto('attachments.attachments')
      .values({ id, document_id: randomUUID(), version: 1, parent_type: parentType, parent_id: parentId, filename: 'smlouva.pdf', mime: 'application/pdf', size_bytes: 3, sha256: SHA, status, source: 'upload', storage_key: `test/${id}`, upload_key: null, uploaded_by: SALES, upload_expires_at: new Date(Date.now() + 600_000), revision: 1, created_at: new Date() } as never)
      .execute()
    return id
  }
  const init = (parent_type: string, parent_id: string) => req('POST', '/v1/attachments', 'sales', { parent_type, parent_id, filename: 'nový.pdf', mime: 'application/pdf', size_bytes: 3, sha256: SHA })
  const activity = (links: object) => req('POST', '/v1/activities', 'sales', { kind: 'note', occurred_at: '2026-12-20T10:00:00Z', subject: 'Poznámka', ...links })
  const deal = (extra: object) => req('POST', '/v1/deals', 'sales', { name: 'Servis', account_id: accountId, pipeline_id: pipeline.id, stage_id: pipeline.stages[0]!.id, amount: czk('10.00'), owner_id: SALES, ...extra })

  // Souběh: zápis začne, když změna stavu záznamu (zámek výmazu, anonymizace, sloučení) ještě není potvrzená.
  // Se sdíleným zámkem řádku zápis počká na konec transakce změny a uvidí její výsledek.
  const race = async (change: (tx: TestApp['db']) => Promise<unknown>, write: () => Promise<Res>) => {
    let pending: Promise<Res> | null = null
    let settled = false
    await t.db.transaction().execute(async (tx) => {
      await change(tx as never)
      pending = write().then((r) => ((settled = true), r))
      await new Promise((r) => setTimeout(r, 400))
      expect(settled).toBe(false)
    })
    return pending!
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
        name: 'Výmaz a sloučení',
        team_id: TEAM,
        stages: [
          { name: 'Kvalifikace', probability: 0.1, forecast_category: 'pipeline', order: 10 },
          { name: 'Vyhráno', probability: 1, forecast_category: 'closed', order: 20, is_won: true },
          { name: 'Prohráno', probability: 0, forecast_category: 'closed', order: 30, is_lost: true },
        ],
      })
    ).json()
    accountId = (await account('Delta')).id
  })
  afterAll(async () => {
    await t?.close()
  })

  describe('bod 1: výmaz ruší aktivní podprocesy leadu s důvodem erased', () => {
    it('aktivní podproces se zruší bez lhůty, komentáře zmizí a kód erased zůstane', async () => {
      const l = await lead()
      const p = await presales(l.id)
      // Komentář s osobním údajem v historii a lhůta, která by po výmazu dál běžela.
      await req('POST', `/v1/processes/${p.id}/assignee`, 'approver', { assignee_id: APPROVER, reason: 'Paní Malá chce jiného technika' }, `"${p.version}"`)
      await t.db.updateTable('processes.instances').set({ due_at: new Date(Date.now() - 60_000) }).where('id', '=', p.id).execute()
      await erase('lead', l.id)
      const after = await getProcess(p.id)
      expect(after).toMatchObject({ status: 'cancelled', due_at: null })
      const history = await historyOf(p.id)
      expect(history.filter((h) => h.comment !== null)).toEqual([{ change_type: 'cancelled', actor_id: null, comment: 'erased' }])
      const audit = await t.db.selectFrom('platform.audit_events').select(['actor_type', 'reason']).where('entity_type', '=', 'process').where('entity_id', '=', p.id).where('action', '=', 'process.cancelled').execute()
      expect(audit).toEqual([{ actor_type: 'system', reason: null }])
      // Zrušený podproces už není ve frontě ani v hlídání lhůty.
      const queue = (await req('GET', '/v1/processes?queue=unassigned&limit=100', 'approver')).json() as { items: { id: string }[] }
      expect(queue.items.map((i) => i.id)).not.toContain(p.id)
      const breached = await t.db.selectFrom('processes.instances').select('sla_breached_at').where('id', '=', p.id).executeTakeFirstOrThrow()
      expect(breached.sla_breached_at).toBeNull()
    })

    it('opakování fáze i opětovné uplatnění po obnově ze zálohy je idempotentní', async () => {
      const l = await lead()
      const p = await presales(l.id)
      await erase('lead', l.id)
      const before = await historyOf(p.id)
      const erase3 = modules.find((m) => m.id === 'processes')!.erase!
      const scope: ErasureScope = { requestId: randomUUID(), subjectType: 'lead', subjectId: l.id, records: [{ record_type: 'lead', record_id: l.id }], contactIds: [], leadIds: [l.id], reapplied: true }
      const counts = await t.db.transaction().execute((tx) => erase3(tx, scope))
      expect(counts).toMatchObject({ processes_cancelled: 0, process_history: 0 })
      expect(await historyOf(p.id)).toEqual(before)
      expect((await getProcess(p.id)).status).toBe('cancelled')
    })

    it('podproces obchodu kontaktu z výmazu běží dál, obchod subjektem výmazu není', async () => {
      const c = await contact('Obchodní')
      const d = (await deal({ primary_contact_id: c.id })).json() as { id: string }
      const r = await req('POST', '/v1/processes', 'sales', { type: 'presales', parent_type: 'deal', parent_id: d.id })
      expect(r.statusCode).toBe(201)
      await erase('contact', c.id)
      expect((await getProcess(r.json().id as string)).status).toBe('active')
    })
  })

  describe('bod 2: posun, přeřazení a zrušení podprocesu během zámku žádosti', () => {
    it('vrací 409 conflict jako ostatní zápisy a historii nemění', async () => {
      const l = await lead()
      const p = await presales(l.id)
      await requestErasure('lead', l.id)
      expectProblem(await req('POST', `/v1/processes/${p.id}/transition`, 'sales', { stage_id: randomUUID() }, `"${p.version}"`), 'conflict')
      expectProblem(await req('POST', `/v1/processes/${p.id}/cancel`, 'sales', { reason: 'Paní Malá už nechce' }, `"${p.version}"`), 'conflict')
      expectProblem(await req('POST', `/v1/processes/${p.id}/assignee`, 'approver', { assignee_id: APPROVER, reason: 'Převzetí' }, `"${p.version}"`), 'conflict')
      // Ostatní zápisy během zámku vracejí stejný typ (ADR-83).
      expectProblem(await req('POST', '/v1/tasks', 'sales', { title: 'Úkol', due_at: '2027-01-10T09:00:00Z', related: { lead_id: l.id } }), 'conflict')
      expect((await historyOf(p.id)).map((h) => h.change_type)).toEqual(['started', 'assigned'])
      expect((await getProcess(p.id)).status).toBe('active')
    })

    it('souběh: zrušení počká na zamčení leadu a odmítne', async () => {
      const l = await lead()
      const p = await presales(l.id)
      const res = await race(
        (tx) => tx.updateTable('leads.leads').set({ erasure_pending: true }).where('id', '=', l.id).execute(),
        () => req('POST', `/v1/processes/${p.id}/cancel`, 'sales', { reason: 'Paní Malá už nechce' }, `"${p.version}"`),
      )
      expectProblem(res, 'conflict')
      expect((await historyOf(p.id)).filter((h) => h.comment !== null)).toEqual([])
    })
  })

  describe('bod 3: zrušení vazby se zamčeným nebo anonymizovaným záznamem bez volného textu', () => {
    it('běžná vazba vyžaduje kód nebo text, kód se uloží na vazbu a text do auditu', async () => {
      const a = await contact('Vazba A')
      const b = await contact('Vazba B')
      const l1 = await link('contact', a.id, b.id)
      const none = await removeLink(l1.id, {})
      expect(none.statusCode).toBe(422)
      expect(none.json().type).toBe(TYPE('validation'))
      expect((await removeLink(l1.id, { reason_code: 'nonsense' })).statusCode).toBe(422)
      const coded = await removeLink(l1.id, { reason_code: 'created_by_mistake' })
      expect(coded.statusCode).toBe(200)
      expect(coded.json()).toMatchObject({ status: 'removed', removal_cause: 'manual', removal_reason_code: 'created_by_mistake' })
      expect(await linkAuditReasons(l1.id)).toEqual([null])
      const l2 = await link('contact', a.id, b.id)
      const texted = await removeLink(l2.id, { reason: 'Pobočka zanikla', reason_code: 'relationship_ended' })
      expect(texted.json()).toMatchObject({ removal_reason_code: 'relationship_ended' })
      expect(await linkAuditReasons(l2.id)).toEqual(['Pobočka zanikla'])
    })

    it('s anonymizovaným záznamem: text vrací subject-anonymized, kód i zrušení bez důvodu projdou', async () => {
      const subject = await contact('Vymazaná')
      const other = await contact('Sestra')
      const other2 = await contact('Kolegyně')
      const l1 = await link('contact', subject.id, other.id)
      const l2 = await link('contact', subject.id, other2.id)
      await erase('contact', subject.id)
      expectProblem(await removeLink(l1.id, { reason: 'Paní Nováková je sestra', reason_code: 'not_related' }), 'subject-anonymized')
      const coded = await removeLink(l1.id, { reason_code: 'not_related' })
      expect(coded.statusCode).toBe(200)
      expect(coded.json()).toMatchObject({ removal_reason_code: 'not_related' })
      const bare = await removeLink(l2.id, {})
      expect(bare.statusCode).toBe(200)
      expect(bare.json()).toMatchObject({ status: 'removed', removal_reason_code: null })
      expect([...(await linkAuditReasons(l1.id)), ...(await linkAuditReasons(l2.id))]).toEqual([null, null])
    })

    it('se záznamem zamčeným žádostí: text vrací conflict, bez důvodu projde', async () => {
      const subject = await contact('Zamčená vazba')
      const other = await contact('Druhá vazba')
      const l1 = await link('contact', subject.id, other.id)
      await requestErasure('contact', subject.id)
      expectProblem(await removeLink(l1.id, { reason: 'Omyl' }), 'conflict')
      expect((await removeLink(l1.id, {})).statusCode).toBe(200)
    })

    it('výmaz smaže text důvodu dřív zrušené vazby se subjektem, kód zůstane', async () => {
      const subject = await contact('Dřívější vazba')
      const other = await contact('Bratr')
      const l1 = await link('contact', subject.id, other.id)
      expect((await removeLink(l1.id, { reason: 'Pan Novák je bratr paní Novákové', reason_code: 'not_related' })).statusCode).toBe(200)
      await erase('contact', subject.id)
      expect(await linkAuditReasons(l1.id)).toEqual([null])
      const row = await t.db.selectFrom('dedupe.record_links').select('removal_reason_code').where('id', '=', l1.id).executeTakeFirstOrThrow()
      expect(row.removal_reason_code).toBe('not_related')
    })

    it('souběh: text důvodu počká na anonymizaci a odmítne', async () => {
      const subject = await lead()
      const other = await lead()
      const l1 = await link('lead', subject.id, other.id)
      const res = await race(
        (tx) => tx.updateTable('leads.leads').set({ last_name: 'anonymized', email: null, anonymized_at: new Date(), erasure_pending: false }).where('id', '=', subject.id).execute(),
        () => removeLink(l1.id, { reason: 'Paní Malá je kolegyně' }),
      )
      expectProblem(res, 'subject-anonymized')
      expect(await linkAuditReasons(l1.id)).toEqual([])
    })
  })

  describe('bod 4: zápis ke sloučenému záznamu vrací 409 conflict, přílohy přejdou na přeživší', () => {
    it('kontakt: data před sloučením přejdou na přeživší, zápis ke sloučenému se odmítne', async () => {
      const survivor = await contact('Přeživší')
      const merged = await contact('Sloučený')
      const act = (await activity({ contact_id: merged.id })).json() as { id: string }
      const available = await attachmentRow('contact', merged.id, 'available')
      const pending = await attachmentRow('contact', merged.id, 'pending')
      const activityAttachment = await attachmentRow('activity', act.id, 'available')
      expect((await merge('contact', survivor.id, merged.id)).statusCode).toBe(200)
      const parents = await t.db.selectFrom('attachments.attachments').select(['id', 'parent_type', 'parent_id']).where('id', 'in', [available, pending, activityAttachment]).orderBy('id').execute()
      for (const p of parents) expect(p.parent_id).toBe(p.parent_type === 'activity' ? act.id : survivor.id)
      const moved = await t.db.selectFrom('activities.activities').select('contact_id').where('id', '=', act.id).executeTakeFirstOrThrow()
      expect(moved.contact_id).toBe(survivor.id)

      expectProblem(await activity({ contact_id: merged.id }), 'conflict')
      if (S3) expectProblem(await init('contact', merged.id), 'conflict')
      const other = await contact('Vazba ke sloučenému')
      expectProblem(await req('POST', '/v1/record-links', 'approver', { entity_type: 'contact', record_ids: [merged.id, other.id] }), 'conflict')
      expectProblem(await deal({ primary_contact_id: merged.id }), 'conflict')
      const fresh = await lead()
      await req('POST', `/v1/leads/${fresh.id}/status`, 'sales', { status: 'qualified' }, '"1"')
      expectProblem(await req('POST', `/v1/leads/${fresh.id}/convert`, 'sales', { contact_id: merged.id, deal_amount: czk('1000.00') }, '"2"'), 'conflict')
      // Na sloučeném záznamu nic nového nevzniklo.
      expect(await t.db.selectFrom('activities.activities').select('id').where('contact_id', '=', merged.id).execute()).toEqual([])
      expect(await t.db.selectFrom('attachments.attachments').select('id').where('parent_type', '=', 'contact').where('parent_id', '=', merged.id).execute()).toEqual([])
      // K přeživšímu zápis projde.
      expect((await activity({ contact_id: survivor.id })).statusCode).toBe(201)
    })

    it('lead: úkol, aktivita a podproces ke sloučenému leadu se odmítnou', async () => {
      const survivor = await lead()
      const merged = await lead()
      expect((await merge('lead', survivor.id, merged.id)).statusCode).toBe(200)
      expectProblem(await req('POST', '/v1/tasks', 'sales', { title: 'Úkol', due_at: '2027-01-10T09:00:00Z', related: { lead_id: merged.id } }), 'conflict')
      expectProblem(await activity({ lead_id: merged.id }), 'conflict')
      expectProblem(await req('POST', '/v1/processes', 'sales', { type: 'presales', parent_type: 'lead', parent_id: merged.id }), 'conflict')
    })

    it('firma: obchod, kontakt, úkol, aktivita, příloha a vazba ke sloučené firmě se odmítnou', async () => {
      const survivor = await account('Přeživší firma')
      const merged = await account('Sloučená firma')
      expect((await merge('account', survivor.id, merged.id)).statusCode).toBe(200)
      expectProblem(await deal({ account_id: merged.id }), 'conflict')
      expectProblem(await req('POST', '/v1/contacts', 'sales', { last_name: 'Nová', owner_id: SALES, account_id: merged.id }), 'conflict')
      expectProblem(await req('POST', '/v1/tasks', 'sales', { title: 'Úkol', due_at: '2027-01-10T09:00:00Z', related: { account_id: merged.id } }), 'conflict')
      expectProblem(await activity({ account_id: merged.id }), 'conflict')
      if (S3) expectProblem(await init('account', merged.id), 'conflict')
      const third = await account('Třetí firma')
      expectProblem(await req('POST', '/v1/record-links', 'approver', { entity_type: 'account', record_ids: [merged.id, third.id] }), 'conflict')
    })

    it('aktivita ze zdroje ke sloučenému kontaktu se zapíše k přeživšímu', async () => {
      const survivor = await contact('Zdroj přeživší')
      const merged = await contact('Zdroj sloučený')
      expect((await merge('contact', survivor.id, merged.id)).statusCode).toBe(200)
      const out = await t.db.transaction().execute((tx) =>
        recordSourceActivity(tx, { kind: 'email', occurredAt: new Date(), subject: 'Re: nabídka', actorId: SALES, sourceSystem: 'mail_m365', externalId: randomUUID(), contactId: merged.id }, { events: null, actor: { type: 'system', id: null }, correlationId: randomUUID() }),
      )
      expect(out.result).toBe('created')
      const row = await t.db.selectFrom('activities.activities').select('contact_id').where('id', '=', (out as { id: string }).id).executeTakeFirstOrThrow()
      expect(row.contact_id).toBe(survivor.id)
    })

    it('souběh: aktivita k firmě počká na sloučení firmy a odmítne', async () => {
      const survivor = await account('Souběh přeživší')
      const merged = await account('Souběh sloučená')
      const res = await race(
        (tx) => tx.updateTable('core.accounts').set({ status: 'archived', merged_into_id: survivor.id }).where('id', '=', merged.id).execute(),
        () => activity({ account_id: merged.id }),
      )
      expectProblem(res, 'conflict')
      expect(await t.db.selectFrom('activities.activities').select('id').where('account_id', '=', merged.id).execute()).toEqual([])
    })

    it.skipIf(!S3)('souběh: příloha ke kontaktu počká na sloučení kontaktu a odmítne', async () => {
      const survivor = await contact('Souběh příloha přeživší')
      const merged = await contact('Souběh příloha sloučená')
      const res = await race(
        (tx) => tx.updateTable('core.contacts').set({ status: 'archived', merged_into_id: survivor.id }).where('id', '=', merged.id).execute(),
        () => init('contact', merged.id),
      )
      expectProblem(res, 'conflict')
      expect(await t.db.selectFrom('attachments.attachments').select('id').where('parent_id', '=', merged.id).execute()).toEqual([])
    })
  })

  describe('bod 5: sloučení anonymizovaného záznamu vrací 409 subject-anonymized', () => {
    it('kontakt', async () => {
      const anonymized = await contact('Anonymní ke sloučení')
      const other = await contact('Živý kontakt')
      await erase('contact', anonymized.id)
      expectProblem(await merge('contact', other.id, anonymized.id), 'subject-anonymized')
      expectProblem(await merge('contact', anonymized.id, other.id), 'subject-anonymized')
      const row = await t.db.selectFrom('core.contacts').select(['merged_into_id', 'status']).where('id', '=', other.id).executeTakeFirstOrThrow()
      expect(row).toEqual({ merged_into_id: null, status: 'active' })
    })

    it('lead', async () => {
      const anonymized = await lead()
      const other = await lead()
      await erase('lead', anonymized.id)
      expectProblem(await merge('lead', other.id, anonymized.id), 'subject-anonymized')
    })

    it('sloučený, ale neanonymizovaný kontakt vrací dál obecný conflict', async () => {
      const a = await contact('Sloučení A')
      const b = await contact('Sloučení B')
      const c = await contact('Sloučení C')
      expect((await merge('contact', a.id, b.id)).statusCode).toBe(200)
      expectProblem(await merge('contact', c.id, b.id), 'conflict')
    })
  })
})
