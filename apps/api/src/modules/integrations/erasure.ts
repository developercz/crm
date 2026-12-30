import { sql, type Selectable } from 'kysely'
import type { Gauge, ReplaySpec, RequestContext } from '../../platform/modules.js'
import type { Database, Db, Tx } from '../../platform/db.js'
import type { Handler } from '../../platform/events.js'
import type { Job } from '../../platform/scheduler.js'
import { cursorTime, decodeCursor, encodeCursor, timeText } from '../../platform/http.js'
import { msg, ProblemError, problems } from '../../platform/problem.js'
import { writeAudit } from '../../platform/audit.js'
import type { ErasureParticipants, ErasureParticipantView, ErasureWaiverReason } from '../privacy/ports.js'
import { lockClientShared, waiverExclusions, type WaiverExclusion } from './suspensions.js'

// Externí účastníci výmazu (ADR-232, ADR-233). Modul integrations zachytí při zámku žádosti klienty s příznakem
// erasure_participant a oprávněním crm:privacy:participate, vede oznámení výmazu jen s id zahrnutých záznamů a potvrzení
// výmazu účastníkem. Žádosti modulu soukromí nečte, stav přebírá z událostí výmazu. Odběratel běží i u vypnutého modulu,
// protože výmaz se musí propsat vždy (ADR-83).

export const PARTICIPATE = 'crm:privacy:participate'

type NoticeRow = Selectable<Database['integrations.erasure_notices']>
type ConfirmationRow = Selectable<Database['integrations.erasure_confirmations']>
type ErasureRecordRef = { record_type: 'contact' | 'lead'; record_id: string }

const iso = (d: unknown) => (d ? new Date(d as string).toISOString() : null)
const records = (r: NoticeRow) => (r.records as ErasureRecordRef[]).map(({ record_type, record_id }) => ({ record_type, record_id }))

// Prominuté čekající potvrzení má navenek stav waived, v databázi zůstává due s údaji o prominutí (ADR-250).
const confirmationStatus = (c: Pick<ConfirmationRow, 'status' | 'waived_at'>) => (c.status === 'due' && c.waived_at ? 'waived' : c.status)

function toNotice(n: NoticeRow, c: ConfirmationRow) {
  return {
    id: n.request_id,
    status: n.status,
    release_cause: n.release_cause,
    records: records(n),
    locked_at: iso(n.locked_at)!,
    released_at: iso(n.released_at),
    completed_at: iso(n.completed_at),
    confirmation: { status: confirmationStatus(c), due_at: iso(c.due_at), confirmed_at: iso(c.confirmed_at), counts: (c.counts ?? {}) as unknown as Record<string, number> },
    updated_at: iso(c.updated_at)!,
  }
}

// Odběratel událostí výmazu. Zámek založí oznámení a účast všech klientů, kteří jsou v tu chvíli účastníky výmazu,
// i pozastavených, protože i ti musí svou kopii vymazat. Uvolnění zámku podle příčiny dokončí oznámení (completed,
// potvrzení začne čekat s lhůtou z politiky) nebo ho uvolní (rejected, withdrawn, potvrzení není potřeba). Uvolnění nese
// zahrnuté záznamy, takže oznámení vznikne i u žádosti podané před nasazením, jen bez účastníků.
export const erasureNoticeHandler: Handler = {
  name: 'integrations.erasure_notices',
  types: ['privacy.erasure_lock_acquired', 'privacy.erasure_lock_released'],
  always: true,
  async handle(event, { db, policies }) {
    const d = event.data as { erasure_request_id: string; records: ErasureRecordRef[]; cause?: 'completed' | 'rejected' | 'withdrawn' }
    const at = new Date(event.occurred_at)
    await db.transaction().execute(async (tx) => {
      if (event.type === 'privacy.erasure_lock_acquired') {
        const inserted = await tx
          .insertInto('integrations.erasure_notices')
          .values({ request_id: d.erasure_request_id, status: 'locked', release_cause: null, records: JSON.stringify(d.records), locked_at: at, released_at: null, completed_at: null })
          .onConflict((oc) => oc.column('request_id').doNothing())
          .returning('request_id')
          .executeTakeFirst()
        if (!inserted) return
        await sql`
          INSERT INTO integrations.erasure_confirmations (request_id, client_id, status, updated_at)
          SELECT ${d.erasure_request_id}::uuid, c.id, 'pending', now()
          FROM integrations.clients c
          WHERE c.erasure_participant AND ${PARTICIPATE} = ANY (c.permissions)
          ON CONFLICT DO NOTHING`.execute(tx)
        return
      }
      const existing = await tx.selectFrom('integrations.erasure_notices').selectAll().where('request_id', '=', d.erasure_request_id).forUpdate().executeTakeFirst()
      if (existing && existing.status !== 'locked') return
      const completed = d.cause === 'completed'
      const set = completed
        ? { status: 'completed', release_cause: null, released_at: at, completed_at: at }
        : { status: 'released', release_cause: d.cause ?? 'withdrawn', released_at: at, completed_at: null }
      if (existing) await tx.updateTable('integrations.erasure_notices').set(set).where('request_id', '=', d.erasure_request_id).execute()
      else await tx.insertInto('integrations.erasure_notices').values({ request_id: d.erasure_request_id, records: JSON.stringify(d.records), locked_at: at, ...set }).execute()
      if (completed) {
        const hours = await policies.get<number>('erasure_participant_due_hours')
        await tx
          .updateTable('integrations.erasure_confirmations')
          .set({ status: 'due', due_at: new Date(at.getTime() + hours * 3_600_000), updated_at: new Date() })
          .where('request_id', '=', d.erasure_request_id)
          .where('status', '=', 'pending')
          .execute()
      } else {
        await tx
          .updateTable('integrations.erasure_confirmations')
          .set({ status: 'not_required', updated_at: new Date() })
          .where('request_id', '=', d.erasure_request_id)
          .where('status', '=', 'pending')
          .execute()
      }
    })
  },
}

// Stav oznámení pro doručení webhooku (ADR-232). waiting znamená, že odběratel událost ještě nezpracoval: oznámení chybí,
// nebo u uvolnění a dokončení ještě nemá nový stav. Doručení pak počká, aby si klient po doručení nedočetl starší stav.
export async function erasureNoticeDelivery(db: Db | Tx, requestId: string, clientId: string, eventType: string): Promise<'deliver' | 'waiting' | 'not_participant'> {
  const n = await db.selectFrom('integrations.erasure_notices').select('status').where('request_id', '=', requestId).executeTakeFirst()
  if (!n || (eventType !== 'privacy.erasure_lock_acquired' && n.status === 'locked')) return 'waiting'
  const c = await db.selectFrom('integrations.erasure_confirmations').select('client_id').where('request_id', '=', requestId).where('client_id', '=', clientId).executeTakeFirst()
  return c ? 'deliver' : 'not_participant'
}

// Operace oznámení jsou jen pro integrační klienty s oprávněním crm:privacy:participate. Uživatel žádosti vidí
// v /v1/privacy, oznámení jsou pohled účastníka, proto ho dostane 403 s auditem (ADR-149).
function participant(ctx: RequestContext): string {
  if (ctx.principal.kind !== 'client') throw problems.notAllowed(msg('api.integrations.oznameni_jen_pro_klienta'))
  return ctx.principal.id
}

async function loadNotice(db: Db | Tx, requestId: string, clientId: string, forUpdate = false) {
  let q = db
    .selectFrom('integrations.erasure_confirmations as c')
    .innerJoin('integrations.erasure_notices as n', 'n.request_id', 'c.request_id')
    .selectAll('n')
    .select(['c.client_id', 'c.status as c_status', 'c.due_at', 'c.confirmed_at', 'c.counts', 'c.updated_at', 'c.waived_at', 'c.waived_by', 'c.waiver_reason', 'c.overdue_notified_at'])
    .where('c.request_id', '=', requestId)
    .where('c.client_id', '=', clientId)
  if (forUpdate) q = q.forUpdate()
  const r = await q.executeTakeFirst()
  if (!r) throw problems.notFound()
  return split(r)
}

function split(r: any): { n: NoticeRow; c: ConfirmationRow } {
  return {
    n: { request_id: r.request_id, status: r.status, release_cause: r.release_cause, records: r.records, locked_at: r.locked_at, released_at: r.released_at, completed_at: r.completed_at },
    c: { request_id: r.request_id, client_id: r.client_id, status: r.c_status, due_at: r.due_at, confirmed_at: r.confirmed_at, counts: r.counts, updated_at: r.updated_at, waived_at: r.waived_at, waived_by: r.waived_by, waiver_reason: r.waiver_reason, overdue_notified_at: r.overdue_notified_at },
  }
}

export const erasureNoticeOperations = {
  async listErasureNotices(ctx: RequestContext) {
    const clientId = participant(ctx)
    const limit: number = ctx.query.limit
    const cursor = decodeCursor(ctx.query.cursor)
    let q = ctx.db
      .selectFrom('integrations.erasure_confirmations as c')
      .innerJoin('integrations.erasure_notices as n', 'n.request_id', 'c.request_id')
      .selectAll('n')
      .select(['c.client_id', 'c.status as c_status', 'c.due_at', 'c.confirmed_at', 'c.counts', 'c.updated_at', 'c.waived_at', 'c.waived_by', 'c.waiver_reason', 'c.overdue_notified_at'])
      .select(timeText('c.updated_at'))
      .where('c.client_id', '=', clientId)
    if (ctx.query.updated_since) q = q.where('c.updated_at', '>=', new Date(ctx.query.updated_since))
    if (ctx.query.status) q = q.where('n.status', '=', ctx.query.status)
    if (ctx.query.confirmation_status === 'waived') q = q.where('c.status', '=', 'due').where('c.waived_at', 'is not', null)
    else if (ctx.query.confirmation_status === 'due') q = q.where('c.status', '=', 'due').where('c.waived_at', 'is', null)
    else if (ctx.query.confirmation_status) q = q.where('c.status', '=', ctx.query.confirmation_status)
    if (cursor) {
      const t = cursorTime(cursor.t)
      q = q.where((eb) => eb.or([eb('c.updated_at', '>', t), eb.and([eb('c.updated_at', '=', t), eb('c.request_id', '>', cursor.id)])]))
    }
    const rows = await q.orderBy('c.updated_at').orderBy('c.request_id').limit(limit + 1).execute()
    const page = rows.slice(0, limit)
    const last = page.at(-1)
    return {
      status: 200,
      body: {
        items: page.map((r) => {
          const { n, c } = split(r)
          return toNotice(n, c)
        }),
        next_cursor: rows.length > limit && last ? encodeCursor({ t: last.cursor_t, id: last.request_id }) : null,
      },
    }
  },

  async getErasureNotice(ctx: RequestContext) {
    const { n, c } = await loadNotice(ctx.db, ctx.params.id, participant(ctx))
    return { status: 200, body: toNotice(n, c) }
  },

  // Potvrzení jen po dokončení výmazu v CRM a jen jednou. Počty nesou jen druhy a čísla, schéma kontraktu je ověří.
  async confirmErasureNotice(ctx: RequestContext) {
    const tx = ctx.db as Tx
    const clientId = participant(ctx)
    const { n, c } = await loadNotice(tx, ctx.params.id, clientId, true)
    if (n.status !== 'completed') throw new ProblemError(409, 'conflict', msg('api.integrations.vymaz_neni_dokonceny'))
    if (c.status === 'confirmed') throw new ProblemError(409, 'conflict', msg('api.integrations.vymaz_uz_potvrzen'))
    const updated = await tx
      .updateTable('integrations.erasure_confirmations')
      .set({ status: 'confirmed', confirmed_at: new Date(), counts: JSON.stringify(ctx.body.counts), updated_at: new Date() })
      .where('request_id', '=', n.request_id)
      .where('client_id', '=', clientId)
      .returningAll()
      .executeTakeFirstOrThrow()
    // Aktér je klient, platforma ho u požadavku klienta zapíše jako client (ADR-214). Počty v auditu nejsou.
    await writeAudit(tx, { actorType: 'user', actorId: clientId, action: 'integration.erasure_confirmed', entityType: 'erasure_request', entityId: n.request_id, changedFields: ['confirmation'], correlationId: ctx.correlationId })
    return { status: 200, body: toNotice(n, updated) }
  },
}

const participantRows = (db: Db | Tx) =>
  db
    .selectFrom('integrations.erasure_confirmations as c')
    .innerJoin('integrations.clients as k', 'k.id', 'c.client_id')
    .select(['c.request_id', 'c.client_id', 'k.name', 'k.status as client_status', 'c.status', 'c.due_at', 'c.confirmed_at', 'c.counts', 'c.waived_at', 'c.waived_by', 'c.waiver_reason'])

type ParticipantRow = Awaited<ReturnType<ReturnType<typeof participantRows>['executeTakeFirstOrThrow']>>

function participantView(r: ParticipantRow, now: number, exclusion: WaiverExclusion | undefined): ErasureParticipantView {
  return {
    client_id: r.client_id,
    client_name: r.name,
    client_status: r.client_status as ErasureParticipantView['client_status'],
    status: confirmationStatus(r) as ErasureParticipantView['status'],
    due_at: iso(r.due_at),
    overdue: r.status === 'due' && !r.waived_at && !!r.due_at && new Date(r.due_at).getTime() < now,
    confirmed_at: iso(r.confirmed_at),
    counts: (r.counts ?? {}) as unknown as Record<string, number>,
    suspended_by: exclusion?.suspendedBy ?? [],
    suspended_by_unknown: exclusion?.unknown ?? false,
    waiver: r.waived_at ? { reason_code: r.waiver_reason as ErasureWaiverReason, waived_by: r.waived_by!, waived_at: iso(r.waived_at)! } : null,
  }
}

async function loadParticipant(db: Db | Tx, requestId: string, clientId: string, forUpdate = false) {
  let q = participantRows(db).where('c.request_id', '=', requestId).where('c.client_id', '=', clientId)
  if (forUpdate) q = q.forUpdate('c')
  const r = await q.executeTakeFirst()
  if (!r) throw problems.notFound()
  return r
}

async function participantBody(db: Db | Tx, requestId: string, clientId: string) {
  const exclusions = await waiverExclusions(db, [requestId])
  return participantView(await loadParticipant(db, requestId, clientId), Date.now(), exclusions.get(`${requestId}:${clientId}`))
}

// Prominutí chybějícího potvrzení výmazu pozastaveného integračního klienta (ADR-250). Operace patří modulu integrations,
// který účast vlastní, takže vypnutý modul vrací 503 a modul soukromí se nemění. Oprávnění crm:privacy:approve, protože
// jde o rozhodnutí o evidenci výmazu, ne o správu klienta: kdo klienta pozastaví (crm:integrations:manage), nemá sám
// zavřít mezeru v evidenci výmazu. Prominout jde jen čekající potvrzení pozastaveného klienta, aktivní klient potvrdí sám.
// Důvod je jen kód. Změna posune updated_at, aby ji klient po znovuaktivaci našel přes updated_since.
export const erasureWaiverOperations = {
  async waiveErasureConfirmation(ctx: RequestContext) {
    const tx = ctx.db as Tx
    const requestId: string = ctx.params.id
    const clientId: string = ctx.params.client_id
    const reason = (ctx.body as { reason_code: ErasureWaiverReason }).reason_code
    // Klient se sdíleným zámkem, aby se mezi kontrolou a zápisem nezměnil stav ani období pozastavení (ADR-257).
    await lockClientShared(tx, clientId)
    const row = await loadParticipant(tx, requestId, clientId, true)
    if (row.status !== 'due' || row.waived_at) throw problems.invalidTransition(msg('api.privacy.prominout_jen_cekajici_potvrzeni'))
    if (row.client_status !== 'suspended') throw problems.invalidTransition(msg('api.privacy.prominout_jen_pozastaveneho_klienta'))
    // Oddělení povinností (ADR-257): kdo klienta v rozhodném okně pozastavil, neprominí. Pozastavení bez záznamu, kdo ho
    // provedl, nedovolí prominout nikomu. Odmítnutí 403 zapíše platforma do auditu s kódem důvodu (x-audit-denied, ADR-149).
    const exclusion = (await waiverExclusions(tx, [requestId])).get(`${requestId}:${clientId}`)
    if (exclusion?.unknown) throw problems.separationOfDuties(msg('api.privacy.prominout_nelze_nezname_pozastaveni'), 'suspender_unknown')
    if (exclusion?.suspendedBy.includes(ctx.principal.id)) throw problems.separationOfDuties(msg('api.privacy.prominout_nesmi_kdo_pozastavil'), 'separation_of_duties')
    await tx
      .updateTable('integrations.erasure_confirmations')
      .set({ waived_at: new Date(), waived_by: ctx.principal.id, waiver_reason: reason, updated_at: new Date() })
      .where('request_id', '=', requestId)
      .where('client_id', '=', clientId)
      .execute()
    // Audit nese kód důvodu a id klienta, žádný volný text (ADR-171).
    await writeAudit(tx, { actorType: 'user', actorId: ctx.principal.id, action: 'privacy.erasure_confirmation_waived', entityType: 'erasure_request', entityId: requestId, changedFields: [`participants.${clientId}`], reason, correlationId: ctx.correlationId })
    return { status: 200, body: await participantBody(tx, requestId, clientId) }
  },
}

// Opakování prominutí s klíčem idempotence vrátí aktuální stav účasti (ADR-142).
// Žádost je v cestě opakovaného požadavku, klient v odkazu.
export const waiverReplay: ReplaySpec = {
  ref: (body: { client_id: string }) => ({ resourceId: body.client_id, resultIds: null }),
  read: async (ctx, ref) => ({ status: 200, body: await participantBody(ctx.db, ctx.params.id, ref.resourceId!) }),
}

// Účastníci žádostí pro detail žádosti o výmaz v modulu soukromí (port privacy.erasure_participants).
export const erasureParticipants: ErasureParticipants = {
  async forRequests(db, requestIds) {
    const out = new Map<string, ErasureParticipantView[]>(requestIds.map((id) => [id, []]))
    if (!requestIds.length) return out
    const rows = await participantRows(db)
      .where('c.request_id', 'in', requestIds)
      .orderBy('k.name')
      .orderBy('c.client_id')
      .execute()
    const exclusions = await waiverExclusions(db, requestIds)
    const now = Date.now()
    for (const r of rows) {
      out.get(r.request_id)!.push(participantView(r, now, exclusions.get(`${r.request_id}:${r.client_id}`)))
    }
    return out
  },

}

// Chybějící potvrzení po lhůtě pro alert CrmErasureParticipantOverdue (ADR-233). Bez štítků, id klienta by zvýšilo kardinalitu.
export const overdueConfirmationsGauge: Gauge = {
  name: 'crm_erasure_participant_confirmations_overdue',
  help: 'Potvrzení výmazu externími účastníky, která chybí po lhůtě erasure_participant_due_hours (ADR-233)',
  async read(db) {
    const r = await db
      .selectFrom('integrations.erasure_confirmations')
      .select(sql<string>`count(*)`.as('n'))
      .where('status', '=', 'due')
      .where('waived_at', 'is', null)
      .where('due_at', '<', new Date())
      .executeTakeFirstOrThrow()
    return Number(r.n)
  },
}

// Upozornění adminů v aplikaci na chybějící potvrzení po lhůtě (ADR-251), stejným mechanismem jako citlivá oprávnění
// (ADR-165): úloha publikuje jednou za účast událost erasure_notice.confirmation_overdue a modul upozornění ji doručí
// aktivním držitelům crm:settings:admin. Prominuté a potvrzené účasti se neupozorňují.
export const overdueConfirmationsJob: Job = {
  name: 'integrations.erasure_confirmation_overdue',
  intervalSeconds: 300,
  async run(job) {
    const due = await job.tx
      .updateTable('integrations.erasure_confirmations')
      .set({ overdue_notified_at: new Date() })
      .where('status', '=', 'due')
      .where('waived_at', 'is', null)
      .where('due_at', '<', new Date())
      .where('overdue_notified_at', 'is', null)
      .returning(['request_id', 'client_id', 'due_at'])
      .execute()
    // Verze agregátu oznámení je pořadí upozornění na téže žádosti, aby příjemce podle aggregate_version nezahodil upozornění
    // na dalšího klienta stejné žádosti (katalog událostí, pravidlo pořadí).
    const sorted = [...due].sort((a, b) => a.request_id.localeCompare(b.request_id) || a.client_id.localeCompare(b.client_id))
    const notified = new Map<string, number>()
    for (const id of new Set(sorted.map((r) => r.request_id))) {
      const c = await job.tx.selectFrom('integrations.erasure_confirmations').select(sql<string>`count(*)`.as('n')).where('request_id', '=', id).where('overdue_notified_at', 'is not', null).executeTakeFirstOrThrow()
      notified.set(id, Number(c.n) - sorted.filter((r) => r.request_id === id).length)
    }
    for (const r of sorted) {
      const version = notified.get(r.request_id)! + 1
      notified.set(r.request_id, version)
      await job.event({
        type: 'erasure_notice.confirmation_overdue',
        aggregateType: 'erasure_notice',
        aggregateId: r.request_id,
        aggregateVersion: version,
        data: { erasure_request_id: r.request_id, client_id: r.client_id, due_at: iso(r.due_at) },
      })
    }
    return due.length
  },
}
