import { randomUUID } from 'node:crypto'
import { sql, type Selectable } from 'kysely'
import { replayById, type Gauge, type ModuleDefinition, type PortResolver, type RequestContext } from '../../platform/modules.js'
import type { Database, Db, Tx } from '../../platform/db.js'
import type { Actor, EventInput, Handler } from '../../platform/events.js'
import type { Job, OwnTransactionJob } from '../../platform/scheduler.js'
import type { PolicyReader } from '../../platform/policies.js'
import { msg, problems } from '../../platform/problem.js'
import { cursorTime, decodeCursor, encodeCursor, etag, requireVersion, timeText } from '../../platform/http.js'
import { writeAudit } from '../../platform/audit.js'
import { checkCompleted, journalKey, type CompletedCheck, migrateLegacyJournal, writeJournalEntry, type ErasureJournalDeps, type ErasureJournalEntry } from '../../platform/erasure.js'
import { contactNode, contactsMergedInto, setContactsErasurePending } from '../core/index.js'
import { leadNode, leadsConvertedTo, leadsMergedInto, setLeadsErasurePending } from '../leads/index.js'
import { activeLinkedIds } from '../dedupe/index.js'
import { erasureParticipantsPort, type ErasureParticipantView } from './ports.js'

type Row = Selectable<Database['privacy.erasure_requests']>
type Run = Selectable<Database['privacy.module_runs']>
type RecordType = 'contact' | 'lead'
type Inclusion = 'subject' | 'merged' | 'converted_from' | 'converted_to' | 'linked'
type Included = { record_type: RecordType; record_id: string; inclusion: Inclusion }
export type ErasurePlan = { phase: number; modules: string[] }[]

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null)

function toRequest(r: Row, runs: Run[], participants: ErasureParticipantView[] | null) {
  return {
    id: r.id,
    subject_type: r.subject_type,
    subject_id: r.subject_id,
    requested_subject_id: r.requested_subject_id,
    status: r.status,
    included_records: r.included_records as Included[],
    due_at: iso(r.due_at),
    reason_code: r.reason_code,
    ticket_ref: r.ticket_ref,
    requested_by: r.requested_by,
    requested_at: iso(r.requested_at),
    decided_by: r.decided_by,
    decided_at: iso(r.decided_at),
    decision_comment: r.decision_comment,
    completed_at: iso(r.completed_at),
    withdrawn_by: r.withdrawn_by,
    withdrawn_at: iso(r.withdrawn_at),
    withdrawal: r.withdrawal ?? null,
    modules: runs
      .sort((a, b) => a.phase - b.phase || a.module_id.localeCompare(b.module_id))
      .map((m) => ({ module_id: m.module_id, phase: m.phase, status: m.status, counts: m.counts, error_code: m.error_code, deadline_at: iso(m.deadline_at), finished_at: iso(m.finished_at) })),
    participants,
    version: r.version,
  }
}

async function runsOf(db: Db | Tx, ids: string[]): Promise<Map<string, Run[]>> {
  const out = new Map<string, Run[]>(ids.map((id) => [id, []]))
  if (!ids.length) return out
  for (const r of await db.selectFrom('privacy.module_runs').selectAll().where('request_id', 'in', ids).execute()) out.get(r.request_id)!.push(r)
  return out
}

// Externí účastníci výmazu z volitelného portu modulu integrations (ADR-233). Vypnutý modul integrations výmaz neblokuje,
// žádost pak účastníky neukáže (null).
type ParticipantsOf = (ctx: RequestContext, ids: string[]) => Promise<Map<string, ErasureParticipantView[]> | null>
const participantsOf = (ports: PortResolver): ParticipantsOf => async (ctx, ids) => {
  if (!(await ctx.features.moduleEnabled(ports.implementer(erasureParticipantsPort)))) return null
  return ports.get(erasureParticipantsPort).forRequests(ctx.db, ids)
}

async function respond(ctx: RequestContext, participants: ParticipantsOf, r: Row, status = 200) {
  const runs = (await runsOf(ctx.db, [r.id])).get(r.id)!
  const p = await participants(ctx, [r.id])
  return { status, body: toRequest(r, runs, p ? (p.get(r.id) ?? []) : null), headers: { ETag: etag(r.version) } }
}

async function load(db: Db | Tx, id: string, forUpdate: boolean): Promise<Row> {
  let q = db.selectFrom('privacy.erasure_requests').selectAll().where('id', '=', id)
  if (forUpdate) q = q.forUpdate()
  const r = await q.executeTakeFirst()
  if (!r) throw problems.notFound()
  return r
}

const records = (r: Row) => (r.included_records as Included[]).map(({ record_type, record_id }) => ({ record_type, record_id }))

// ---------- rozsah výmazu (ADR-83, ADR-89, ADR-98) ----------

type Node = { type: RecordType; id: string; mergedIntoId: string | null; anonymized: boolean }

async function node(db: Db | Tx, type: RecordType, id: string): Promise<Node | null> {
  if (type === 'contact') {
    const c = await contactNode(db, id)
    return c && { type, id, mergedIntoId: c.mergedIntoId, anonymized: c.anonymized }
  }
  const l = await leadNode(db, id)
  return l && { type, id, mergedIntoId: l.mergedIntoId, anonymized: l.anonymized }
}

// Subjektem je vždy přeživší záznam (ADR-83).
async function survivor(db: Db | Tx, n: Node): Promise<Node> {
  const seen = new Set<string>()
  let current = n
  while (current.mergedIntoId && !seen.has(current.id)) {
    seen.add(current.id)
    const next = await node(db, current.type, current.mergedIntoId)
    if (!next) break
    current = next
  }
  return current
}

// Uzávěr přes sloučení a konverze, dokud nepřibývá záznam. Vazby RecordLink se nepočítají, jen výslovně vybrané záznamy.
async function closure(db: Db | Tx, seeds: Included[]): Promise<Included[]> {
  const found = new Map<string, Included>()
  const queue: Included[] = []
  const add = (record_type: RecordType, record_id: string, inclusion: Inclusion) => {
    const key = `${record_type}:${record_id}`
    if (found.has(key)) return
    const item = { record_type, record_id, inclusion }
    found.set(key, item)
    queue.push(item)
  }
  for (const s of seeds) add(s.record_type, s.record_id, s.inclusion)
  while (queue.length) {
    const r = queue.shift()!
    if (r.record_type === 'contact') {
      const c = await contactNode(db, r.record_id)
      if (c?.mergedIntoId) add('contact', c.mergedIntoId, 'merged')
      for (const id of await contactsMergedInto(db, r.record_id)) add('contact', id, 'merged')
      for (const id of await leadsConvertedTo(db, r.record_id)) add('lead', id, 'converted_from')
    } else {
      const l = await leadNode(db, r.record_id)
      if (l?.mergedIntoId) add('lead', l.mergedIntoId, 'merged')
      if (l?.convertedContactId) add('contact', l.convertedContactId, 'converted_to')
      for (const id of await leadsMergedInto(db, r.record_id)) add('lead', id, 'merged')
    }
  }
  return [...found.values()]
}

// ---------- zámek a průběh ----------

// Kdo změnu dělá a jak zapíše událost: uživatel v požadavku, odběratel události nebo úloha plánovače.
type Tools = { actor: Actor; correlationId: string; write(tx: Tx, input: Omit<EventInput, 'actor' | 'correlationId'>): Promise<unknown> }

async function emit(tx: Tx, t: Tools, r: Row, type: string, data: Record<string, unknown>) {
  await t.write(tx, { type, aggregateType: 'erasure_request', aggregateId: r.id, aggregateVersion: r.version, data: { erasure_request_id: r.id, ...data } })
}

async function setPending(tx: Tx, rs: { record_type: RecordType; record_id: string }[], pending: boolean) {
  await setContactsErasurePending(tx, rs.filter((r) => r.record_type === 'contact').map((r) => r.record_id), pending)
  await setLeadsErasurePending(tx, rs.filter((r) => r.record_type === 'lead').map((r) => r.record_id), pending)
}

async function releaseLock(tx: Tx, t: Tools, r: Row, cause: 'completed' | 'rejected' | 'withdrawn') {
  await tx.deleteFrom('privacy.locked_records').where('request_id', '=', r.id).execute()
  await setPending(tx, records(r), false)
  await emit(tx, t, r, 'privacy.erasure_lock_released', { records: records(r), cause })
}

async function update(tx: Tx, r: Row, set: Partial<Row>): Promise<Row> {
  return tx
    .updateTable('privacy.erasure_requests')
    .set({ ...set, version: r.version + 1 } as never)
    .where('id', '=', r.id)
    .returningAll()
    .executeTakeFirstOrThrow()
}

// Začátek fáze. Lhůta fáze se čte při jejím začátku (ADR-83). Bez další fáze je výmaz dokončený.
async function startPhase(tx: Tx, t: Tools, policies: PolicyReader, r: Row, phase: number | null): Promise<Row> {
  if (phase === null) {
    // Komentář rozhodnutí je volný text a může nést jméno subjektu, dokončená žádost ho nedrží (ADR-83, ADR-128).
    const done = await update(tx, r, { status: 'completed', completed_at: new Date(), current_phase: null, decision_comment: null })
    await emit(tx, t, done, 'privacy.erasure_completed', { subject_type: done.subject_type, subject_id: done.subject_id })
    await releaseLock(tx, t, done, 'completed')
    await writeAudit(tx, { actorType: t.actor.type, actorId: t.actor.id, action: 'privacy.erasure_completed', entityType: 'erasure_request', entityId: r.id, changedFields: ['status'], correlationId: t.correlationId })
    return done
  }
  const hours = await policies.get<number>('erasure_phase_timeout_hours')
  await tx
    .updateTable('privacy.module_runs')
    .set({ status: 'processing', error_code: null, finished_at: null, deadline_at: sql<Date>`now() + make_interval(hours => ${hours})` as never })
    .where('request_id', '=', r.id)
    .where('phase', '=', phase)
    .where('status', '!=', 'completed')
    .execute()
  const next = await update(tx, r, { status: 'processing', current_phase: phase })
  await emit(tx, t, next, 'privacy.erasure_phase_started', { subject_type: next.subject_type, subject_id: next.subject_id, records: records(next), phase })
  return next
}

// Nejnižší fáze s nedokončeným modulem, null pokud jsou hotové všechny.
async function nextPhase(tx: Tx, requestId: string): Promise<number | null> {
  const r = await tx.selectFrom('privacy.module_runs').select((eb) => eb.fn.min<number>('phase').as('phase')).where('request_id', '=', requestId).where('status', '!=', 'completed').executeTakeFirst()
  return r?.phase ?? null
}

// Srovnání uloženého plánu žádosti s aktuálním registrem modulů (ADR-67, ADR-107). Plán se zachytí při schválení,
// takže nasazení, které změní fázi modulu nebo přidá účastníka výmazu, by jinak žádost zaseklo: účastník reaguje jen
// na svou aktuální fázi a nový modul by se výmazu neúčastnil. Dokončené běhy se nemění ani neopakují. Nedokončený běh
// modulu dostane fázi podle registru a běžící se vrátí do čekání, protože jeho účastník na starou fázi nezareaguje.
// Modul z registru bez běhu se doplní jako čekající. Běh modulu, který v registru už není, zůstane, jak je.
// Změna se zapíše do auditu se seznamem dotčených modulů. Vrací true, když se plán změnil.
async function syncPlan(tx: Tx, t: Tools, r: Row, plan: ErasurePlan): Promise<boolean> {
  const phaseOf = new Map(plan.flatMap((p) => p.modules.map((m) => [m, p.phase] as const)))
  const runs = await tx.selectFrom('privacy.module_runs').selectAll().where('request_id', '=', r.id).execute()
  const changed: string[] = []
  for (const run of runs) {
    const phase = phaseOf.get(run.module_id)
    if (phase === undefined || run.status === 'completed' || run.phase === phase) continue
    await tx
      .updateTable('privacy.module_runs')
      .set({ phase, ...(run.status === 'processing' ? { status: 'waiting', deadline_at: null } : {}) })
      .where('request_id', '=', r.id)
      .where('module_id', '=', run.module_id)
      .execute()
    changed.push(run.module_id)
  }
  const known = new Set(runs.map((m) => m.module_id))
  const missing = [...phaseOf].filter(([m]) => !known.has(m))
  if (missing.length) {
    await tx
      .insertInto('privacy.module_runs')
      .values(missing.map(([m, phase]) => ({ request_id: r.id, module_id: m, phase, status: 'waiting', counts: '{}' })))
      .execute()
    changed.push(...missing.map(([m]) => m))
  }
  if (!changed.length) return false
  await writeAudit(tx, { actorType: t.actor.type, actorId: t.actor.id, action: 'privacy.erasure_plan_synced', entityType: 'erasure_request', entityId: r.id, changedFields: changed.sort(), correlationId: t.correlationId })
  return true
}

// Pokračování žádosti od nejnižší fáze s nedokončeným modulem podle plánu srovnaného s registrem.
async function startNext(tx: Tx, t: Tools, policies: PolicyReader, r: Row, plan: ErasurePlan): Promise<Row> {
  await syncPlan(tx, t, r, plan)
  return startPhase(tx, t, policies, r, await nextPhase(tx, r.id))
}

// Vyhodnocení fáze po výsledku modulu nebo po lhůtě. Fáze končí, až žádný modul neběží.
// Selhání přepne žádost do failed, jinak začne další fáze (ADR-67, ADR-83).
async function advance(tx: Tx, t: Tools, policies: PolicyReader, r: Row, plan: ErasurePlan) {
  if (r.status !== 'processing' || r.current_phase === null) return
  const runs = await tx.selectFrom('privacy.module_runs').selectAll().where('request_id', '=', r.id).where('phase', '=', r.current_phase).execute()
  if (runs.some((m) => m.status === 'processing' || m.status === 'waiting')) return
  const failed = runs.filter((m) => m.status === 'failed')
  if (failed.length) {
    const next = await update(tx, r, { status: 'failed' })
    const code = failed.every((m) => m.error_code === 'timeout') ? 'timeout' : (failed.find((m) => m.error_code !== 'timeout')?.error_code ?? 'module_error')
    await emit(tx, t, next, 'privacy.erasure_failed', { phase: r.current_phase, failed_modules: failed.map((m) => m.module_id).sort(), error_code: code })
    await writeAudit(tx, { actorType: t.actor.type, actorId: t.actor.id, action: 'privacy.erasure_failed', outcome: 'failed', entityType: 'erasure_request', entityId: r.id, changedFields: ['status'], correlationId: t.correlationId })
    return
  }
  await startNext(tx, t, policies, r, plan)
}

// ---------- odběr výsledků modulů ----------

const moduleFinished = (plan: ErasurePlan): Handler => ({
  name: 'privacy.module_finished',
  types: ['privacy.erasure_module_finished'],
  async handle(event, { db, events, policies }) {
    const d = event.data as { run_id: string; erasure_request_id: string; module_id: string; phase: number; outcome: 'completed' | 'failed'; error_code: string | null; counts?: Record<string, number> }
    await db.transaction().execute(async (tx) => {
      const r = await tx.selectFrom('privacy.erasure_requests').selectAll().where('id', '=', d.erasure_request_id).forUpdate().executeTakeFirst()
      if (!r || r.status !== 'processing' || r.current_phase !== d.phase) return
      // Výsledek se zapíše jen běžícímu modulu. Pozdní výsledek po lhůtě nebo opakované doručení se ignoruje.
      const updated = await tx
        .updateTable('privacy.module_runs')
        .set({ status: d.outcome, error_code: d.error_code, counts: JSON.stringify(d.counts ?? {}), finished_at: new Date(), run_id: d.run_id })
        .where('request_id', '=', r.id)
        .where('module_id', '=', d.module_id)
        .where('phase', '=', d.phase)
        .where('status', '=', 'processing')
        .executeTakeFirst()
      if (!Number(updated.numUpdatedRows)) return
      const actor: Actor = { type: 'system', id: null }
      const tools: Tools = { actor, correlationId: event.correlation_id, write: (t, i) => events.write(t, { ...i, actor, correlationId: event.correlation_id, causationId: event.event_id }) }
      await advance(tx, tools, policies, r, plan)
    })
  },
})

// ---------- úlohy a metriky ----------

// Fáze, která nedoběhne do lhůty, přepne nedokončené moduly do failed s kódem timeout (ADR-83).
const phaseTimeoutJob = (plan: ErasurePlan): Job => ({
  name: 'privacy.phase_timeout',
  intervalSeconds: 60,
  async run(job) {
    const late = await job.tx
      .updateTable('privacy.module_runs')
      .set({ status: 'failed', error_code: 'timeout', finished_at: new Date() })
      .where('status', '=', 'processing')
      .where('deadline_at', '<', new Date())
      .returning('request_id')
      .execute()
    const ids = [...new Set(late.map((l) => l.request_id))]
    for (const id of ids) {
      const r = await load(job.tx, id, true)
      await advance(job.tx, jobTools(job), job.policies, r, plan)
    }
    return ids.length
  },
})

// Srovnání rozpracovaných žádostí s registrem po nasazení (viz syncPlan). Když se změnila fáze, ve které žádost je,
// nebo do ní přibyl čekající modul, fáze začne znovu a privacy.erasure_phase_started se publikuje znovu. Moduly, které
// ve fázi už běží, mohou obsluhu spustit podruhé, obsluhy jsou idempotentní a druhý výsledek se ignoruje.
// Žádost ve stavu failed se jen srovná, pokračuje opakováním přes /retry.
const planSyncJob = (plan: ErasurePlan): Job => ({
  name: 'privacy.plan_sync',
  intervalSeconds: 60,
  async run(job) {
    const open = await job.tx.selectFrom('privacy.erasure_requests').selectAll().where('status', 'in', ['approved', 'processing', 'failed']).forUpdate().execute()
    let synced = 0
    for (const r of open) {
      const t = jobTools(job)
      if (!(await syncPlan(job.tx, t, r, plan))) continue
      synced++
      if (r.status === 'failed') continue
      const phase = await nextPhase(job.tx, r.id)
      const waiting = phase !== null && (await job.tx.selectFrom('privacy.module_runs').select('module_id').where('request_id', '=', r.id).where('phase', '=', phase).where('status', '=', 'waiting').executeTakeFirst())
      if (r.status === 'approved' || phase !== r.current_phase || waiting) await startPhase(job.tx, t, job.policies, r, phase)
    }
    return synced
  },
})

function jobTools(job: { correlationId: string; event: (i: Omit<EventInput, 'actor' | 'correlationId'>) => Promise<void> }): Tools {
  return { actor: { type: 'system', id: null }, correlationId: job.correlationId, write: (_t, i) => job.event(i) }
}

// Nerozhodnutá žádost po lhůtě publikuje událost jednou, žádost zůstává (ADR-95).
// Upozornění držitelů crm:privacy:approve doručí odběratel události, alert stojí na metrice.
const decisionOverdueJob: Job = {
  name: 'privacy.decision_overdue',
  intervalSeconds: 300,
  async run(job) {
    const due = await job.tx
      .updateTable('privacy.erasure_requests')
      .set({ overdue_notified_at: new Date() })
      .where('status', '=', 'requested')
      .where('due_at', '<', new Date())
      .where('overdue_notified_at', 'is', null)
      .returningAll()
      .execute()
    for (const r of due) {
      await job.event({ type: 'privacy.erasure_decision_overdue', aggregateType: 'erasure_request', aggregateId: r.id, aggregateVersion: r.version, data: { erasure_request_id: r.id, due_at: iso(r.due_at) } })
    }
    return due.length
  },
}

const overdueGauge: Gauge = {
  name: 'crm_erasure_requests_overdue',
  help: 'Počet žádostí o výmaz ve stavu requested po lhůtě rozhodnutí (ADR-95)',
  async read(db) {
    const r = await db.selectFrom('privacy.erasure_requests').select((eb) => eb.fn.countAll<string>().as('n')).where('status', '=', 'requested').where('due_at', '<', new Date()).executeTakeFirst()
    return Number(r?.n ?? 0)
  },
}

// Převod starého deníku z bucketu příloh do samostatného bucketu (ADR-148). Běží po startu každé repliky a pak každou hodinu,
// takže zachytí i položky, které během rolling deploy ještě zapsaly pody staré verze. Prázdný starý prefix stojí jeden výpis.
// Neplatnou položku nebo rozpor nechá na místě a skončí chybou s klíči bez obsahu, reapply-erasures je nahlásí také.
const journalMigrateJob = (journal: ErasureJournalDeps): OwnTransactionJob => ({
  name: 'privacy.erasure_journal_migrate',
  intervalSeconds: 3600,
  transactions: 'own',
  leaseSeconds: 900,
  async run() {
    const r = await migrateLegacyJournal(journal.legacy, journal.writer, journal.validate)
    if (r.problems.length) {
      const list = r.problems.map((p) => `${p.key} (${p.reason})`).join(', ')
      throw new Error(`Převod deníku výmazů nechal ve starém prefixu ${r.problems.length} položek k posouzení: ${list}`)
    }
    return r.migrated
  },
})

// Položka deníku, kterou dokončená žádost má mít. Stejný tvar zapisuje odběratel i ověřuje kontrola deníku.
const journalEntryOf = (r: Row): ErasureJournalEntry => ({ request_id: r.id, subject_type: r.subject_type as 'contact' | 'lead', subject_id: r.subject_id, records: records(r), completed_at: iso(r.completed_at)! })

// Očekávané položky deníku všech dokončených žádostí pro kontrolu deníku (ADR-148, ADR-159). completedBefore vynechá
// žádosti dokončené později, které odběratel privacy.erasure_journal ještě nemusel zapsat.
export async function completedJournalEntries(db: Db | Tx, completedBefore?: Date): Promise<ErasureJournalEntry[]> {
  let q = db.selectFrom('privacy.erasure_requests').selectAll().where('status', '=', 'completed')
  if (completedBefore) q = q.where('completed_at', '<', completedBefore)
  return (await q.orderBy('completed_at').orderBy('id').execute()).map(journalEntryOf)
}

// Denní kontrola deníku výmazů (ADR-159). Úloha běží v API pod klíčem zapisovače, který umí jen HeadObject a PutObject,
// proto ověřuje každou dokončenou žádost přes HeadObject podle očekávaného klíče a SHA-256 kanonického zápisu (checkCompleted).
// Úplný výpis bucketu deníku se starým prefixem zůstává nástroji erasure-journal verify pod klíčem čtenáře.
// Běží každou hodinu, ale kontrolu provede jen tehdy, když poslední úspěšná je starší než 23 hodin. Selhání se tak opakuje
// do hodiny a více podů ji neprovádí víckrát za den. Výsledek přepíše řádek privacy.journal_checks, metriky ho čtou ze všech podů.
const JOURNAL_CHECK = 'erasure_journal'
const CHECK_EVERY_MS = 23 * 3600_000
const CHECK_GRACE_MS = 15 * 60_000
const journalCheckJob = (journal: ErasureJournalDeps): OwnTransactionJob => ({
  name: 'privacy.erasure_journal_check',
  intervalSeconds: 3600,
  transactions: 'own',
  leaseSeconds: 1800,
  async run({ db, transaction }) {
    const last = await db.selectFrom('privacy.journal_checks').select('checked_at').where('check_name', '=', JOURNAL_CHECK).executeTakeFirst()
    if (last && Date.now() - new Date(last.checked_at).getTime() < CHECK_EVERY_MS) return 0
    const startedAt = new Date()
    const expected = await completedJournalEntries(db, journalCheckCutoff(startedAt))
    const r = await checkCompleted(expected, (key) => journal.writer.head(key), journal.legacy, journal.validate)
    // Rozpor je platná položka starého prefixu s jiným obsahem, než vyplývá z žádosti. Ostatní problémy jsou neplatné položky,
    // včetně objektu v bucketu deníku s jiným SHA-256.
    await transaction(({ tx }) => recordJournalCheck(tx, r, startedAt))
    return r.completed
  },
})

// Uloží výsledek kontroly deníku do privacy.journal_checks, odkud ho čtou metriky (ADR-159). Volá ho denní úloha
// i nástroj erasure-journal verify, takže úplná kontrola po nápravě alert zhasne hned.
export async function recordJournalCheck(db: Db | Tx, r: CompletedCheck, checkedAt: Date): Promise<void> {
  // Rozpor je platná položka starého prefixu s jiným obsahem, než vyplývá z žádosti. Ostatní problémy jsou neplatné položky,
  // včetně objektu v bucketu deníku s jiným SHA-256.
  const conflict = r.problems.filter((p) => p.source === 'legacy' && p.reason === 'mismatch').length
  const row = {
    check_name: JOURNAL_CHECK,
    checked_at: checkedAt,
    completed: r.completed,
    missing: r.missing.length,
    legacy_only: r.legacy_only.length,
    invalid: r.problems.length - conflict,
    conflict,
    problems: JSON.stringify([...r.missing.map((id) => ({ source: 'journal', key: journalKey(id), reason: 'missing' })), ...r.problems]),
  }
  await db.insertInto('privacy.journal_checks').values(row).onConflict((oc) => oc.column('check_name').doUpdateSet(row)).execute()
}

// Žádost dokončená v posledních 15 minutách se nekontroluje, odběratel privacy.erasure_journal ji ještě nemusel zapsat.
export const journalCheckCutoff = (now: Date) => new Date(now.getTime() - CHECK_GRACE_MS)

const journalCheckValue = (column: 'missing' | 'legacy_only' | 'invalid' | 'conflict', help: string): Gauge => ({
  name: `crm_erasure_journal_${column}`,
  help,
  async read(db) {
    const r = await db.selectFrom('privacy.journal_checks').select(column).where('check_name', '=', JOURNAL_CHECK).executeTakeFirst()
    return r ? Number(r[column]) : 0
  },
})

// Metriky poslední kontroly deníku na portu 9000 (ADR-159). Bez kontroly je čas 0, takže alert na stáří kontroly se spustí.
const journalCheckGauges: Gauge[] = [
  journalCheckValue('missing', 'Dokončené žádosti o výmaz bez položky v deníku výmazů při poslední kontrole (ADR-159)'),
  journalCheckValue('invalid', 'Položky deníku výmazů dokončených žádostí s jiným SHA-256, než vyplývá z žádosti, nebo neplatné ve starém prefixu, při poslední kontrole (ADR-159)'),
  journalCheckValue('conflict', 'Platné položky starého prefixu deníku výmazů s jiným obsahem, než vyplývá z dokončené žádosti, při poslední kontrole (ADR-148)'),
  journalCheckValue('legacy_only', 'Dokončené žádosti s položkou jen ve starém prefixu v bucketu příloh při poslední kontrole (ADR-148)'),
  {
    name: 'crm_erasure_journal_last_check_timestamp_seconds',
    help: 'Čas poslední úspěšné kontroly deníku výmazů v sekundách od epochy, 0 bez kontroly (ADR-159)',
    async read(db) {
      const r = await db.selectFrom('privacy.journal_checks').select('checked_at').where('check_name', '=', JOURNAL_CHECK).executeTakeFirst()
      return r ? Math.floor(new Date(r.checked_at).getTime() / 1000) : 0
    },
  },
]

// ---------- operace ----------

const userTools = (ctx: RequestContext): Tools => {
  const actor: Actor = { type: 'user', id: ctx.principal.id }
  return { actor, correlationId: ctx.correlationId, write: (tx, i) => ctx.events.write(tx, { ...i, actor, correlationId: ctx.correlationId }) }
}

async function audit(ctx: RequestContext, action: string, id: string, changedFields: string[]) {
  await writeAudit(ctx.db, { actorType: 'user', actorId: ctx.principal.id, action, entityType: 'erasure_request', entityId: id, changedFields, correlationId: ctx.correlationId })
}

const ticketRequired = (field: string) => problems.validation([{ field, message: msg('api.privacy.duvod_other_vyzaduje_ticket') }])

// Modul soukromí (ADR-59, ADR-67). Plán fází se bere z registru modulů a zachytí se při schválení.
export function createPrivacyModule(plan: ErasurePlan, journal: ErasureJournalDeps, ports: PortResolver): ModuleDefinition {
  const firstPhase = plan[0]?.phase ?? null
  const participants = participantsOf(ports)

  // Dokončený výmaz se zapíše do samostatného bucketu deníku, aby ho šlo po obnově ze zálohy uplatnit znovu (ADR-59, ADR-133, ADR-148).
  // Zápis je idempotentní: stejná položka pod klíčem se nechá, jiný obsah skončí chybou a po vyčerpání pokusů v dead letter.
  const journalHandler: Handler = {
    name: 'privacy.erasure_journal',
    types: ['privacy.erasure_completed'],
    async handle(event, { db }) {
      const r = await db.selectFrom('privacy.erasure_requests').selectAll().where('id', '=', event.aggregate_id).executeTakeFirst()
      if (!r || r.status !== 'completed') return
      await writeJournalEntry(journal.writer, journalEntryOf(r))
    },
  }

  return {
    id: 'privacy',
    category: 'domain',
    dependsOn: ['platform', 'core', 'leads', 'dedupe'],
    migrations: 'privacy',
    ports: [erasureParticipantsPort],
    // Žádosti nesou jen identifikátory a kódy, osobní údaje nedrží (ADR-59).
    personalData: false,
    erasurePhase: null,
    // Klasifikace sloupců pro anonymizaci kopie databáze v sandboxu (ADR-213).
    anonymization: {
      personal: {
        'privacy.erasure_requests.decision_comment': 'text',
        'privacy.erasure_requests.ticket_ref': 'opaque',
        'privacy.erasure_requests.withdrawal': 'json_strings',
      },
      safe: [
        'privacy.erasure_requests.included_records',
        'privacy.erasure_requests.reason_code',
        'privacy.erasure_requests.status',
        'privacy.erasure_requests.subject_type',
        'privacy.journal_checks.check_name',
        'privacy.journal_checks.problems',
        'privacy.locked_records.record_type',
        'privacy.module_runs.counts',
        'privacy.module_runs.error_code',
        'privacy.module_runs.module_id',
        'privacy.module_runs.status',
      ],
    },
    eventHandlers: [moduleFinished(plan), journalHandler],
    jobs: [phaseTimeoutJob(plan), decisionOverdueJob, planSyncJob(plan), journalMigrateJob(journal), journalCheckJob(journal)],
    gauges: [overdueGauge, ...journalCheckGauges],
    // Opakování podle klíče idempotence čte aktuální stav záznamu (ADR-142).
    replays: {
      createErasureRequest: replayById('getErasureRequest'),
      decideErasureRequest: replayById('getErasureRequest'),
      withdrawErasureRequest: replayById('getErasureRequest'),
      retryErasureRequest: replayById('getErasureRequest'),
    },
    operations: {
      async listErasureRequests(ctx) {
        const limit: number = ctx.query.limit
        const cursor = decodeCursor(ctx.query.cursor)
        let q = ctx.db.selectFrom('privacy.erasure_requests').selectAll().select(timeText('requested_at'))
        if (ctx.query.status) q = q.where('status', '=', ctx.query.status)
        if (cursor) {
          const t = cursorTime(cursor.t)
          q = q.where((eb) => eb.or([eb('requested_at', '<', t), eb.and([eb('requested_at', '=', t), eb('id', '<', cursor.id)])]))
        }
        const rows = await q.orderBy('requested_at', 'desc').orderBy('id', 'desc').limit(limit + 1).execute()
        const page = rows.slice(0, limit)
        const runs = await runsOf(ctx.db, page.map((r) => r.id))
        const parts = await participants(ctx, page.map((r) => r.id))
        const last = page.at(-1)
        return {
          status: 200,
          body: {
            items: page.map((r) => toRequest(r, runs.get(r.id)!, parts ? (parts.get(r.id) ?? []) : null)),
            next_cursor: rows.length > limit && last ? encodeCursor({ t: last.cursor_t, id: last.id }) : null,
          },
        }
      },

      async getErasureRequest(ctx) {
        return respond(ctx, participants, await load(ctx.db, ctx.params.id, false))
      },

      async createErasureRequest(ctx) {
        const tx = ctx.db as Tx
        const b = ctx.body as { subject_type: RecordType; subject_id: string; reason_code: string; ticket_ref?: string; include_linked_ids?: string[] }
        if (b.reason_code === 'other' && !b.ticket_ref) throw ticketRequired('ticket_ref')
        const requested = await node(tx, b.subject_type, b.subject_id)
        if (!requested) throw problems.notFound()
        const subject = await survivor(tx, requested)
        if (subject.anonymized) throw problems.conflict(msg('api.privacy.zaznam_je_uz_anonymizovany'))
        const linked = b.include_linked_ids ?? []
        if (linked.length) {
          const allowed = new Set(await activeLinkedIds(tx, subject.type, subject.id))
          const wrong = linked.filter((id) => !allowed.has(id))
          if (wrong.length) throw problems.validation(wrong.map(() => ({ field: 'include_linked_ids', message: msg('api.privacy.zaznam_neni_se_subjektem') })))
        }
        const included = await closure(tx, [{ record_type: subject.type, record_id: subject.id, inclusion: 'subject' }, ...linked.map((id) => ({ record_type: subject.type, record_id: id, inclusion: 'linked' as const }))])
        const id = randomUUID()
        const days = await ctx.policies.get<number>('erasure_decision_due_days')
        const row = await tx
          .insertInto('privacy.erasure_requests')
          .values({
            id,
            subject_type: subject.type,
            subject_id: subject.id,
            requested_subject_id: requested.id,
            status: 'requested',
            included_records: JSON.stringify(included),
            reason_code: b.reason_code,
            ticket_ref: b.ticket_ref ?? null,
            due_at: new Date(Date.now() + days * 86_400_000),
            requested_by: ctx.principal.id,
            version: 1,
          })
          .returningAll()
          .executeTakeFirstOrThrow()
        // Záznam smí být jen v jedné neukončené žádosti (ADR-98). Primární klíč zámku to zajistí i při souběhu.
        const locked = await tx
          .insertInto('privacy.locked_records')
          .values(included.map((r) => ({ record_type: r.record_type, record_id: r.record_id, request_id: id })))
          .onConflict((oc) => oc.columns(['record_type', 'record_id']).doNothing())
          .returning('record_id')
          .execute()
        if (locked.length !== included.length) throw problems.conflict(msg('api.privacy.zaznam_z_rozsahu_vymazu'))
        await setPending(tx, included, true)
        await emit(tx, userTools(ctx), row, 'privacy.erasure_lock_acquired', { records: records(row) })
        await audit(ctx, 'privacy.erasure_requested', id, Object.keys(b))
        return respond(ctx, participants, row, 201)
      },

      async decideErasureRequest(ctx) {
        const tx = ctx.db as Tx
        const r = await load(tx, ctx.params.id, true)
        requireVersion(ctx.ifMatch, r.version)
        if (r.status !== 'requested') throw problems.invalidTransition(msg('api.privacy.o_zadosti_uz_bylo'))
        // Schválení druhou osobou (ADR-59).
        if (r.requested_by === ctx.principal.id) throw problems.notAllowed(msg('api.privacy.o_vlastni_zadosti_o'))
        const b = ctx.body as { decision: 'approve' | 'reject'; comment?: string }
        if (b.decision === 'reject' && !b.comment) throw problems.validation([{ field: 'comment', message: msg('api.privacy.zamitnuti_vyzaduje_komentar') }])
        const decided = { decided_by: ctx.principal.id, decided_at: new Date(), decision_comment: b.comment ?? null }
        const t = userTools(ctx)
        if (b.decision === 'reject') {
          const next = await update(tx, r, { ...decided, status: 'rejected' })
          await releaseLock(tx, t, next, 'rejected')
          await audit(ctx, 'privacy.erasure_rejected', r.id, ['status'])
          return respond(ctx, participants, next)
        }
        const approved = await update(tx, r, { ...decided, status: 'approved' })
        if (plan.length) {
          await tx
            .insertInto('privacy.module_runs')
            .values(plan.flatMap((p) => p.modules.map((m) => ({ request_id: r.id, module_id: m, phase: p.phase, status: 'waiting', counts: '{}' }))))
            .execute()
        }
        await emit(tx, t, approved, 'privacy.erasure_approved', { subject_type: approved.subject_type, subject_id: approved.subject_id })
        await audit(ctx, 'privacy.erasure_approved', r.id, ['status'])
        // Anonymizace běží asynchronně v modulech, žádost hned přejde do processing.
        return respond(ctx, participants, await startPhase(tx, t, ctx.policies, approved, firstPhase))
      },

      async withdrawErasureRequest(ctx) {
        const tx = ctx.db as Tx
        const r = await load(tx, ctx.params.id, true)
        requireVersion(ctx.ifMatch, r.version)
        if (r.requested_by !== ctx.principal.id) throw problems.notAllowed(msg('api.privacy.zadost_muze_stahnout_jen'))
        if (r.status !== 'requested') throw problems.invalidTransition(msg('api.privacy.stahnout_lze_jen_zadost'))
        const b = ctx.body as { reason_code: string; ticket_ref?: string }
        if (b.reason_code === 'other' && !b.ticket_ref) throw ticketRequired('ticket_ref')
        const next = await update(tx, r, { status: 'withdrawn', withdrawn_by: ctx.principal.id, withdrawn_at: new Date(), withdrawal: JSON.stringify({ reason_code: b.reason_code, ...(b.ticket_ref ? { ticket_ref: b.ticket_ref } : {}) }) as never })
        await releaseLock(tx, userTools(ctx), next, 'withdrawn')
        await audit(ctx, 'privacy.erasure_withdrawn', r.id, ['status'])
        return respond(ctx, participants, next)
      },

      // Pokračuje od fáze s nedokončenými moduly, dokončené moduly se neopakují (ADR-67).
      async retryErasureRequest(ctx) {
        const tx = ctx.db as Tx
        const r = await load(tx, ctx.params.id, true)
        requireVersion(ctx.ifMatch, r.version)
        if (r.status !== 'failed') throw problems.invalidTransition(msg('api.privacy.opakovat_lze_jen_zadost'))
        const next = await startNext(tx, userTools(ctx), ctx.policies, r, plan)
        await audit(ctx, 'privacy.erasure_retried', r.id, ['status'])
        return respond(ctx, participants, next, 202)
      },
    },
  }
}
