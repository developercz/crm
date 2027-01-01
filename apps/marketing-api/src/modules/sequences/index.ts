import { sql } from 'kysely'
import { evaluate, type Condition } from '@crm/conditions'
import { branchTarget, countSteps, firstStepId, issueMessageKey, locate, nextAfter, validateDefinition, walk, type Definition, type EmailStep, type Step, type Trigger, type TriggerType, type WaitEventStep } from '@crm/sequences'
import { writeAudit } from '../../platform/audit.js'
import type { Senders } from '../../platform/config.js'
import { activeTenants, json, withTenant, type Db, type TenantTx } from '../../platform/db.js'
import { etag, requireVersion } from '../../platform/http.js'
import type { Metrics } from '../../platform/metrics.js'
import { acrossTenants } from '../../platform/observability.js'
import type { ApiContext, ModuleDefinition } from '../../platform/modules.js'
import type { PolicyReader } from '../../platform/policies.js'
import { msg, PermanentError, problems, RetryableError, type FieldError } from '../../platform/problem.js'
import type { AudiencePort } from '../audience/index.js'
import type { ConsentPort } from '../consent/index.js'
import type { DeliveryPort, OutgoingEntry, SettleOutcome } from '../delivery/index.js'
import type { FormsPort } from '../forms/index.js'
import type { ScoringPort } from '../scoring/index.js'
import type { SegmentsPort } from '../segments/index.js'
import type { SettingsPort } from '../settings/index.js'
import type { TemplatesPort } from '../templates/index.js'
import type { TenantsPort } from '../tenants/index.js'
import type { TrackingPort } from '../tracking/index.js'
import { nextWindowStart, type SendWindow } from './window.js'

// Automatické řady (ADR-228, ADR-300 až ADR-306). Jediný engine řad v produktu. Řada má koncept a neměnné publikované
// verze, běh odběratele drží verzi, ve které začal. Plánovač bere splatné kroky z tabulky běhů materializovanou CTE se
// SKIP LOCKED a leasem, každý krok proběhne v běhu nejvýš jednou a jeho vedlejší účinek je idempotentní: e-mail jde do
// brány odesílání s klíčem deduplikace z id běhu a kroku, zápis do CRM s klíčem idempotence ze stejných id. Síť se volá
// mimo transakci. Zastavení (odhlášení, odvolání souhlasu, potlačení, výmaz, zámek, předání) přichází od modulů, které
// data vlastní, přes jejich porty v transakci změny a kontroluje se znovu před každým krokem i v bráně odesílání.

export type CrmSignal = { kind: 'lead_status'; status: string } | { kind: 'activity'; direction: 'inbound' | 'outbound' | null } | { kind: 'record_changed' }
export type CrmTarget = { contactId: string | null; leadId: string | null; ownerId: string | null; ownerEmail: string | null }
// Akce v CRM dodává konektor CRM registrací, doména na konektoru nezávisí (ADR-290). Bez registrace kroky CRM nejdou.
export type CrmAdapter = {
  connected(tenantId: string): boolean
  target(tx: TenantTx, subscriberId: string): Promise<CrmTarget | null>
  // Úkol k leadu, a když odběratel lead nemá, ke kontaktu (kontrakt CRM v1.57, ADR-315). Právě jedna vazba.
  createTask(tenantId: string, input: { title: string; dueAt: string; assigneeId: string; leadId: string | null; contactId: string | null }, idempotencyKey: string): Promise<void>
  createNote(tenantId: string, input: { subject: string; occurredAt: string; contactId: string | null; leadId: string | null }, idempotencyKey: string): Promise<void>
}

export type SequencesPort = {
  registerCrm(adapter: CrmAdapter): void
  // Signál z CRM pro propojené odběratele: stav leadu, aktivita, změna záznamu (ADR-302 až ADR-304).
  crmSignal(tx: TenantTx, subscriberIds: string[], signal: CrmSignal): Promise<void>
  // Předání obchodníkovi (skórování M11) zastaví běhy okamžitě (ADR-304).
  handOver(tx: TenantTx, subscriberIds: string[]): Promise<void>
}

export type SequencesDeps = {
  db: Db
  policies: PolicyReader
  metrics: Metrics | null
  senders: Map<string, Senders>
  audience: AudiencePort
  consent: ConsentPort
  delivery: DeliveryPort
  forms: FormsPort
  scoring: ScoringPort
  segments: SegmentsPort
  settings: SettingsPort
  templates: TemplatesPort
  tenants: TenantsPort
  tracking: TrackingPort
  steps?: { batch?: number }
  log?: (message: string, fields?: Record<string, unknown>) => void
}

export type ExitReason = 'completed' | 'goal_met' | 'wait_timeout' | 'unsubscribed' | 'consent_withdrawn' | 'no_consent' | 'suppressed' | 'erased' | 'locked' | 'handed_over' | 'replied' | 'lead_status' | 'manual' | 'sequence_archived'
type StepState = 'ready' | 'waiting_time' | 'waiting_event' | 'waiting_delivery' | 'crm_pending'
type SeqStatus = 'draft' | 'active' | 'paused' | 'archived'

type SeqRow = { id: string; name: string; description: string | null; status: SeqStatus; draft: Definition; published_version: number | null; paused_at: Date | null; created_by: string | null; created_at: Date; updated_at: Date; version: number }
const SEQ_COLUMNS = ['id', 'name', 'description', 'status', 'draft', 'published_version', 'paused_at', 'created_by', 'created_at', 'updated_at', 'version'] as const
type RunRow = {
  id: string
  sequence_id: string
  version: number
  subscriber_id: string
  purpose_key: string
  trigger: TriggerType
  status: 'active' | 'completed' | 'stopped'
  step_id: string | null
  step_state: StepState | null
  step_started_at: Date | null
  due_at: Date | null
  attempts: number
  steps_executed: number
  exit_reason: ExitReason | null
  entered_at: Date
  finished_at: Date | null
  version_lock: number
}
const RUN_COLUMNS = [
  'id',
  'sequence_id',
  'version',
  'subscriber_id',
  'purpose_key',
  'trigger',
  'status',
  'step_id',
  'step_state',
  'step_started_at',
  'due_at',
  'attempts',
  'steps_executed',
  'exit_reason',
  'entered_at',
  'finished_at',
  'version_lock',
] as const

const KIND = 'sequences.email'
const LEASE_SECONDS = 120
// Důvod vynechání zprávy v bráně, který běh zastaví, protože další kroky by na něj narazily také (ADR-304).
const DELIVERY_STOPS: Record<string, ExitReason> = { no_consent: 'no_consent', suppressed: 'suppressed', locked: 'locked', erased: 'erased' }
const iso = (d: Date | null) => d?.toISOString() ?? null
const minutesOf = (d: { days: number; hours: number; minutes: number }) => d.days * 1440 + d.hours * 60 + d.minutes
const addMinutes = (at: Date, minutes: number) => new Date(at.getTime() + minutes * 60_000)

export function sequencesModule(deps: SequencesDeps): { module: ModuleDefinition; port: SequencesPort } {
  let crm: CrmAdapter | null = null
  const log = deps.log ?? (() => {})
  // Publikovaná verze je neměnná, definici jde držet v paměti podle tenanta, řady a verze.
  const definitions = new Map<string, Definition>()

  const definitionOf = async (tx: TenantTx, sequenceId: string, version: number): Promise<Definition> => {
    const key = `${tx.tenantId}:${sequenceId}:${version}`
    const hit = definitions.get(key)
    if (hit) return hit
    const row = await tx.selectFrom('sequences.versions').select('definition').where('sequence_id', '=', sequenceId).where('version', '=', version).executeTakeFirstOrThrow()
    const def = row.definition as Definition
    definitions.set(key, def)
    return def
  }

  const loadSeq = async (tx: TenantTx, id: string, lock = false) => {
    let q = tx
      .selectFrom('sequences.sequences')
      .select([...SEQ_COLUMNS])
      .where('id', '=', id)
    if (lock) q = q.forUpdate()
    return ((await q.executeTakeFirst()) as SeqRow | undefined) ?? null
  }
  const loadRun = async (tx: TenantTx, id: string, lock = false) => {
    let q = tx
      .selectFrom('sequences.runs')
      .select([...RUN_COLUMNS])
      .where('id', '=', id)
    if (lock) q = q.forUpdate()
    return ((await q.executeTakeFirst()) as RunRow | undefined) ?? null
  }

  // ---------- konec běhu a kroky ----------

  const finish = async (tx: TenantTx, runIds: string[], status: 'completed' | 'stopped', reason: ExitReason) => {
    if (!runIds.length) return 0
    const r = await tx
      .updateTable('sequences.runs')
      .set((eb) => ({ status, exit_reason: reason, finished_at: new Date(), step_state: null, due_at: null, paused_due_at: null, lease_until: null, updated_at: new Date(), version_lock: eb('version_lock', '+', 1) }))
      .where('id', 'in', runIds)
      .where('status', '=', 'active')
      .returning('id')
      .execute()
    if (r.length) deps.metrics?.sequenceRuns.inc({ event: status, reason }, r.length)
    return r.length
  }

  // Zastaví aktivní běhy odběratelů, volitelně jen řad s daným účelem souhlasu.
  const stopSubscribers = async (tx: TenantTx, subscriberIds: string[], reason: ExitReason, purposeKey?: string) => {
    if (!subscriberIds.length) return 0
    let q = tx.selectFrom('sequences.runs').select('id').where('subscriber_id', 'in', subscriberIds).where('status', '=', 'active')
    if (purposeKey) q = q.where('purpose_key', '=', purposeKey)
    return finish(
      tx,
      (await q.execute()).map((r) => r.id),
      'stopped',
      reason,
    )
  }

  // Historie kroků jde od M11 do sequences.step_log, run_steps se jen čte (ADR-315).
  const logStep = async (tx: TenantTx, run: Pick<RunRow, 'id' | 'sequence_id' | 'version'>, step: { id: string; kind: Step['kind'] }, outcome: string, detail: string | null = null) => {
    await tx
      .insertInto('sequences.step_log')
      .values({ tenant_id: tx.tenantId, run_id: run.id, step_id: step.id, outcome, sequence_id: run.sequence_id, version: run.version, kind: step.kind, detail_code: detail, at: new Date() })
      .onConflict((oc) => oc.doNothing())
      .execute()
    deps.metrics?.sequenceSteps.inc({ kind: step.kind, outcome })
  }

  // Přesun na krok. Pozastavená řada splatnost odloží do obnovení (ADR-304).
  const moveTo = async (tx: TenantTx, run: RunRow, stepId: string | null, due: Date = new Date()) => {
    if (stepId === null) {
      await finish(tx, [run.id], 'completed', 'completed')
      return
    }
    const seq = await loadSeq(tx, run.sequence_id)
    const paused = seq?.status === 'paused'
    await tx
      .updateTable('sequences.runs')
      .set((eb) => ({
        step_id: stepId,
        step_state: 'ready',
        step_started_at: new Date(),
        attempts: 0,
        steps_executed: eb('steps_executed', '+', 1),
        due_at: paused ? null : due,
        paused_due_at: paused ? due : null,
        lease_until: null,
        updated_at: new Date(),
        version_lock: eb('version_lock', '+', 1),
      }))
      .where('id', '=', run.id)
      .execute()
  }

  const setState = (tx: TenantTx, runId: string, set: { step_state?: StepState; due_at: Date | null; lease_until?: Date | null }) =>
    tx
      .updateTable('sequences.runs')
      .set((eb) => ({ lease_until: null, ...set, updated_at: new Date(), version_lock: eb('version_lock', '+', 1) }))
      .where('id', '=', runId)
      .execute()

  // ---------- kontroly ----------

  const sendWindowWait = async (tx: TenantTx) => nextWindowStart(new Date(), await deps.policies.get<SendWindow>(tx, 'sequence_send_window'), (await deps.tenants.info(tx)).timeZone)

  // Důvod, proč běh nesmí pokračovat, nebo null (fail-closed, ADR-304). Stejné kontroly dělá brána odesílání.
  const guard = async (tx: TenantTx, run: RunRow): Promise<ExitReason | null> => {
    const sub = await deps.audience.get(tx, run.subscriber_id)
    if (!sub || sub.status === 'erased' || !sub.emailHash) return 'erased'
    if ((await deps.audience.lockedIds(tx, [sub.id])).size) return 'locked'
    if (await deps.delivery.isSuppressed(tx, sub.emailHash)) return 'suppressed'
    if (!(await deps.consent.mayReceive(tx, sub.id, run.purpose_key))) return 'no_consent'
    return null
  }

  // Podmínka nad poli segmentů pro jednoho odběratele v paměti (větev a cíl, ADR-300, ADR-304). Pole, které už
  // neexistuje nebo ztratilo účel segmentace, je prázdné, stejně jako v SQL segmentů.
  const conditionHolds = async (tx: TenantTx, subscriberId: string, condition: Condition) => {
    const sub = await deps.audience.get(tx, subscriberId)
    if (!sub) return false
    const { fields, values } = await deps.segments.values(tx, [{ id: sub.id, emailHash: sub.emailHash }], 'cs-CZ')
    return evaluate(condition, fields, values.get(sub.id) ?? {}, null, { today: await deps.segments.today(tx) })
  }

  // ---------- zařazení ----------

  type EnrollResult = 'enrolled' | 'not_active' | 'erased' | 'locked' | 'suppressed' | 'no_consent' | 'already_active' | 'already_enrolled'

  const enroll = async (tx: TenantTx, seq: { id: string; status: string; published_version: number | null }, subscriberId: string, trigger: TriggerType): Promise<{ result: EnrollResult; runId: string | null }> => {
    if (seq.status !== 'active' || seq.published_version === null) return { result: 'not_active', runId: null }
    const def = await definitionOf(tx, seq.id, seq.published_version)
    const sub = await deps.audience.get(tx, subscriberId)
    if (!sub || sub.status === 'erased' || !sub.emailHash) return { result: 'erased', runId: null }
    if ((await deps.audience.lockedIds(tx, [sub.id])).size) return { result: 'locked', runId: null }
    if (await deps.delivery.isSuppressed(tx, sub.emailHash)) return { result: 'suppressed', runId: null }
    if (!(await deps.consent.mayReceive(tx, sub.id, def.purpose_key))) return { result: 'no_consent', runId: null }
    if (await tx.selectFrom('sequences.runs').select('id').where('sequence_id', '=', seq.id).where('subscriber_id', '=', sub.id).where('status', '=', 'active').executeTakeFirst()) return { result: 'already_active', runId: null }
    if (def.reentry === 'never' && (await tx.selectFrom('sequences.runs').select('id').where('sequence_id', '=', seq.id).where('subscriber_id', '=', sub.id).executeTakeFirst())) return { result: 'already_enrolled', runId: null }
    const row = await tx
      .insertInto('sequences.runs')
      .values({
        tenant_id: tx.tenantId,
        sequence_id: seq.id,
        version: seq.published_version,
        subscriber_id: sub.id,
        purpose_key: def.purpose_key,
        trigger,
        step_id: firstStepId(def),
        step_state: 'ready',
        step_started_at: new Date(),
        due_at: new Date(),
        paused_due_at: null,
        lease_until: null,
        exit_reason: null,
        finished_at: null,
        updated_at: new Date(),
      })
      .onConflict((oc) => oc.columns(['tenant_id', 'sequence_id', 'subscriber_id']).where('status', '=', 'active').doNothing())
      .returning('id')
      .executeTakeFirst()
    if (!row) return { result: 'already_active', runId: null }
    deps.metrics?.sequenceRuns.inc({ event: 'entered', reason: trigger })
    return { result: 'enrolled', runId: row.id }
  }

  // Aktivní řady s publikovanou verzí daného spouštěče.
  const activeByTrigger = async (tx: TenantTx, type: TriggerType) =>
    (await tx
      .selectFrom('sequences.sequences as s')
      .innerJoin('sequences.versions as v', (j) => j.onRef('v.sequence_id', '=', 's.id').onRef('v.version', '=', 's.published_version'))
      .select(['s.id', 's.status', 's.published_version', 'v.definition'])
      .where('s.status', '=', 'active')
      .where('v.trigger_type', '=', type)
      .execute()) as { id: string; status: string; published_version: number; definition: Definition }[]

  const activeRunsOf = async (tx: TenantTx, subscriberIds: string[]) =>
    subscriberIds.length
      ? ((await tx
          .selectFrom('sequences.runs')
          .select([...RUN_COLUMNS])
          .where('subscriber_id', 'in', subscriberIds)
          .where('status', '=', 'active')
          .forUpdate()
          .execute()) as RunRow[])
      : []

  // Událost, na kterou čeká krok wait_event: běh pokračuje dalším krokem.
  const eventArrived = async (tx: TenantTx, run: RunRow, def: Definition, match: (s: WaitEventStep) => boolean) => {
    if (run.step_state !== 'waiting_event' || !run.step_id) return false
    const step = locate(def, run.step_id)?.step
    if (!step || step.kind !== 'wait_event' || !match(step)) return false
    await logStep(tx, run, step, 'event')
    await moveTo(tx, run, nextAfter(def, step.id))
    return true
  }

  const goalCheck = async (tx: TenantTx, runs: RunRow[]) => {
    for (const run of runs) {
      const def = await definitionOf(tx, run.sequence_id, run.version)
      if (def.goal && (await conditionHolds(tx, run.subscriber_id, def.goal))) await finish(tx, [run.id], 'completed', 'goal_met')
    }
  }

  const port: SequencesPort = {
    registerCrm(adapter) {
      crm = adapter
    },
    async crmSignal(tx, subscriberIds, signal) {
      if (!subscriberIds.length) return
      for (const run of await activeRunsOf(tx, subscriberIds)) {
        const def = await definitionOf(tx, run.sequence_id, run.version)
        if (signal.kind === 'lead_status') {
          // Převedený lead převzal obchodník, řada končí vždy (ADR-304).
          if (signal.status === 'converted') await finish(tx, [run.id], 'stopped', 'handed_over')
          else if ((def.exit.on_lead_statuses as string[]).includes(signal.status)) await finish(tx, [run.id], 'stopped', 'lead_status')
          else await eventArrived(tx, run, def, (s) => s.event === 'lead_status' && ((s.lead_statuses ?? []) as string[]).includes(signal.status))
        } else if (signal.kind === 'activity' && signal.direction === 'inbound') {
          if (def.exit.on_reply) await finish(tx, [run.id], 'stopped', 'replied')
          else await eventArrived(tx, run, def, (s) => s.event === 'crm_reply')
        }
      }
      // Cíl se přepočítá po každé změně údajů z CRM u běhů, které pořád běží.
      await goalCheck(tx, await activeRunsOf(tx, subscriberIds))
      if (signal.kind === 'lead_status') {
        for (const seq of await activeByTrigger(tx, 'crm_lead_status')) {
          const t = seq.definition.trigger as Extract<Trigger, { type: 'crm_lead_status' }>
          if ((t.statuses as string[]).includes(signal.status)) for (const id of subscriberIds) await enroll(tx, seq, id, 'crm_lead_status')
        }
      } else if (signal.kind === 'activity') {
        for (const seq of await activeByTrigger(tx, 'crm_activity')) {
          const t = seq.definition.trigger as Extract<Trigger, { type: 'crm_activity' }>
          if (t.direction === 'any' || t.direction === signal.direction) for (const id of subscriberIds) await enroll(tx, seq, id, 'crm_activity')
        }
      }
    },
    async handOver(tx, subscriberIds) {
      await stopSubscribers(tx, subscriberIds, 'handed_over')
    },
  }

  // Zastavení od modulů, které data vlastní, v transakci změny (ADR-304).
  deps.consent.onStateChange(async (tx, c) => {
    if ((c.action === 'withdraw' || c.action === 'unsubscribe' || c.action === 'object') && (c.state === 'withdrawn' || c.state === 'objected')) {
      await stopSubscribers(tx, [c.subscriberId], c.action === 'unsubscribe' ? 'unsubscribed' : 'consent_withdrawn', c.purposeKey)
    }
    // Potvrzené odeslání formuláře (double opt-in) je spouštěč řady a událost kroku čekání (ADR-302).
    if (c.action === 'grant' && c.channel === 'double_opt_in' && c.formId) {
      const formId = c.formId
      for (const run of await activeRunsOf(tx, [c.subscriberId])) await eventArrived(tx, run, await definitionOf(tx, run.sequence_id, run.version), (s) => s.event === 'form_submitted' && s.form_id === formId)
      for (const seq of await activeByTrigger(tx, 'form_submitted')) if ((seq.definition.trigger as Extract<Trigger, { type: 'form_submitted' }>).form_id === formId) await enroll(tx, seq, c.subscriberId, 'form_submitted')
    }
  })
  // Předání obchodníkovi ze skórování a vynulování skóre diskvalifikací zastaví běhy (ADR-304, ADR-314).
  deps.scoring.onHandover((tx, ids) => port.handOver(tx, ids))
  deps.scoring.onReset(async (tx, ids) => {
    await stopSubscribers(tx, ids, 'lead_status')
  })
  deps.audience.onLifecycle(async (tx, e) => {
    await stopSubscribers(tx, e.subscriberIds, e.type)
    if (e.type === 'erased') await tx.deleteFrom('sequences.segment_members').where('subscriber_id', 'in', e.subscriberIds).execute()
  })
  deps.delivery.onSuppressed(async (tx, hash) => {
    const subs = await deps.audience.findByHashes(tx, [hash])
    await stopSubscribers(
      tx,
      subs.map((s) => s.id),
      'suppressed',
    )
  })

  // ---------- plánovač kroků ----------

  // Zabere splatné běhy a nastaví jim lease. Výběr s LIMIT a FOR UPDATE SKIP LOCKED je materializovaná CTE, takže se
  // vyhodnotí právě jednou (CLAUDE.md, ADR-136). Index runs_due pokrývá jen aktivní běhy se splatností.
  const claim = (tenantId: string, limit: number) =>
    withTenant(deps.db, tenantId, async (tx) => {
      const r = await sql<{ id: string }>`
        WITH picked AS MATERIALIZED (
          SELECT tenant_id, id FROM sequences.runs
           WHERE status = 'active' AND due_at <= now() AND (lease_until IS NULL OR lease_until < now())
           ORDER BY due_at LIMIT ${limit} FOR UPDATE SKIP LOCKED)
        UPDATE sequences.runs r SET lease_until = now() + make_interval(secs => ${LEASE_SECONDS}), attempts = r.attempts + 1
          FROM picked WHERE r.tenant_id = picked.tenant_id AND r.id = picked.id
        RETURNING r.id`.execute(tx)
      return r.rows.map((x) => x.id)
    })

  type CrmOp = { runId: string; stepId: string; kind: 'crm_task' | 'crm_activity'; key: string; call: () => Promise<void> }

  // Zpracuje běh v jedné transakci: kontroly, cíl a kroky, které nečekají. Vrací zápis do CRM, který se provede mimo
  // transakci, nebo null.
  async function step(tx: TenantTx, runId: string): Promise<CrmOp | null> {
    let run = await loadRun(tx, runId, true)
    if (!run || run.status !== 'active') return null
    const seq = await loadSeq(tx, run.sequence_id)
    if (!seq || seq.status === 'archived') {
      await finish(tx, [run.id], 'stopped', 'sequence_archived')
      return null
    }
    if (seq.status === 'paused') {
      await tx
        .updateTable('sequences.runs')
        .set({ paused_due_at: run.due_at ?? new Date(), due_at: null, lease_until: null })
        .where('id', '=', run.id)
        .execute()
      return null
    }
    const stop = await guard(tx, run)
    if (stop) {
      await finish(tx, [run.id], 'stopped', stop)
      return null
    }
    const def = await definitionOf(tx, run.sequence_id, run.version)
    if (def.goal && (await conditionHolds(tx, run.subscriber_id, def.goal))) {
      await finish(tx, [run.id], 'completed', 'goal_met')
      return null
    }
    const maxSteps = countSteps(def) + 1
    for (let i = 0; i <= maxSteps; i++) {
      if (!run.step_id) {
        await finish(tx, [run.id], 'completed', 'completed')
        return null
      }
      const located = locate(def, run.step_id)
      if (!located) throw new PermanentError('sequence_step_missing')
      const s = located.step
      let next: string | null | undefined
      switch (s.kind) {
        case 'email': {
          if (run.step_state !== 'ready') {
            await setState(tx, run.id, { due_at: null })
            return null
          }
          const until = await sendWindowWait(tx)
          if (until) {
            await setState(tx, run.id, { due_at: until })
            return null
          }
          // Klíč deduplikace z id běhu a kroku: opakované zpracování po pádu podu druhou zprávu nezařadí (ADR-276, ADR-303).
          await deps.delivery.submit(tx, { dedupeKey: `${KIND}:${run.id}:${s.id}`, stream: 'bulk', kind: KIND, subscriberId: run.subscriber_id, purposeKey: run.purpose_key, refId: run.id, params: { run_id: run.id, step_id: s.id } })
          await logStep(tx, run, s, 'queued')
          {
            await setState(tx, run.id, { step_state: 'waiting_delivery', due_at: null })
            return null
          }
        }
        case 'wait':
          if (run.step_state === 'ready') {
            await setState(tx, run.id, { step_state: 'waiting_time', due_at: addMinutes(new Date(), minutesOf(s.duration)) })
            return null
          }
          await logStep(tx, run, s, 'done')
          next = nextAfter(def, s.id)
          break
        case 'wait_event':
          if (run.step_state === 'ready') {
            await setState(tx, run.id, { step_state: 'waiting_event', due_at: addMinutes(new Date(), minutesOf(s.timeout)) })
            return null
          }
          await logStep(tx, run, s, 'timeout')
          if (s.on_timeout === 'exit') {
            await finish(tx, [run.id], 'completed', 'wait_timeout')
            return null
          }
          next = nextAfter(def, s.id)
          break
        case 'branch': {
          const ok = await conditionHolds(tx, run.subscriber_id, s.condition)
          await logStep(tx, run, s, ok ? 'then' : 'else')
          next = branchTarget(def, s, ok ? 'then' : 'else')
          break
        }
        case 'crm_task':
        case 'crm_activity': {
          const op = await crmOperation(tx, run, s)
          if (op && 'skip' in op) {
            await logStep(tx, run, s, 'skipped', op.skip)
            next = nextAfter(def, s.id)
            break
          }
          // Lease drží zápis pro tento pod. Po pádu lease vyprší, krok se zopakuje se stejným klíčem idempotence.
          await setState(tx, run.id, { step_state: 'crm_pending', due_at: addMinutes(new Date(), LEASE_SECONDS / 60), lease_until: addMinutes(new Date(), LEASE_SECONDS / 60) })
          return op
        }
        case 'score': {
          // Zápis skóre s klíčem z id běhu a kroku, opakování body nepřičte znovu (ADR-315).
          const r = await deps.scoring.addFromSequence(tx, run.subscriber_id, { sequenceId: run.sequence_id, points: s.points, ref: `${run.id}:${s.id}` })
          await logStep(tx, run, s, r === 'skipped' ? 'skipped' : 'done', r === 'skipped' ? 'not_scorable' : null)
          next = nextAfter(def, s.id)
          break
        }
        case 'exit': {
          await finish(tx, [run.id], 'completed', 'completed')
          return null
        }
      }
      await moveTo(tx, run, next ?? null)
      if (next === null) return null
      run = (await loadRun(tx, run.id, true))!
      if (run.status !== 'active' || run.due_at === null) return null
    }
    throw new PermanentError('sequence_step_limit')
  }

  // Zápis do CRM pro krok úkolu nebo poznámky, nebo důvod vynechání (ADR-306). Úkol jde k propojenému leadu a bez leadu
  // ke kontaktu (kontrakt CRM v1.57, ADR-315) pro vlastníka záznamu. Poznámka jde ke kontaktu i leadu.
  async function crmOperation(tx: TenantTx, run: RunRow, s: Extract<Step, { kind: 'crm_task' | 'crm_activity' }>): Promise<CrmOp | { skip: string }> {
    const adapter = crm
    if (!adapter || !adapter.connected(tx.tenantId)) return { skip: 'crm_not_connected' }
    const target = await adapter.target(tx, run.subscriber_id)
    const key = `marketing-sequence-${run.id}-${s.id}`
    const tenantId = tx.tenantId
    if (s.kind === 'crm_task') {
      if (!target?.leadId && !target?.contactId) return { skip: 'crm_record_missing' }
      if (!target.ownerId) return { skip: 'crm_owner_missing' }
      // Termín od začátku kroku, opakovaný pokus ho neposune.
      const dueAt = addMinutes(run.step_started_at ?? new Date(), minutesOf(s.due_in)).toISOString()
      const input = { title: s.title, dueAt, assigneeId: target.ownerId, leadId: target.leadId, contactId: target.leadId ? null : target.contactId }
      return { runId: run.id, stepId: s.id, kind: s.kind, key, call: () => adapter.createTask(tenantId, input, key) }
    }
    if (!target?.contactId && !target?.leadId) return { skip: 'crm_record_missing' }
    const input = { subject: s.subject, occurredAt: (run.step_started_at ?? new Date()).toISOString(), contactId: target.contactId, leadId: target.contactId ? null : target.leadId }
    return { runId: run.id, stepId: s.id, kind: s.kind, key, call: () => adapter.createNote(tenantId, input, key) }
  }

  async function runCrm(tenantId: string, op: CrmOp) {
    let outcome: { kind: 'done' } | { kind: 'failed'; code: string } | { kind: 'retry'; code: string; after: number | null }
    try {
      await op.call()
      outcome = { kind: 'done' }
    } catch (e) {
      if (e instanceof PermanentError) outcome = { kind: 'failed', code: e.code.replace(/[^a-z0-9_]/g, '_').slice(0, 60) }
      else if (e instanceof RetryableError) outcome = { kind: 'retry', code: e.code, after: e.retryAfterSeconds }
      else {
        log('chyba zápisu kroku řady do CRM', { err_type: (e as Error).name })
        outcome = { kind: 'retry', code: 'internal', after: null }
      }
    }
    await withTenant(deps.db, tenantId, async (tx) => {
      const run = await loadRun(tx, op.runId, true)
      if (!run || run.status !== 'active' || run.step_id !== op.stepId || run.step_state !== 'crm_pending') return
      const def = await definitionOf(tx, run.sequence_id, run.version)
      const s = { id: op.stepId, kind: op.kind }
      if (outcome.kind === 'retry') {
        const hours = await deps.policies.get<number>(tx, 'sequence_crm_step_timeout_hours')
        if ((run.step_started_at?.getTime() ?? 0) + hours * 3_600_000 > Date.now()) {
          const backoff = Math.max(outcome.after ?? 0, Math.min(3600, 30 * 2 ** Math.max(0, run.attempts - 1)))
          await setState(tx, run.id, { due_at: new Date(Date.now() + backoff * 1000) })
          return
        }
        outcome = { kind: 'failed', code: 'crm_timeout' }
      }
      await logStep(tx, run, s, outcome.kind === 'done' ? 'done' : 'failed', outcome.kind === 'failed' ? outcome.code : null)
      await moveTo(tx, run, nextAfter(def, op.stepId))
    })
  }

  async function processRun(tenantId: string, runId: string) {
    try {
      const op = await withTenant(deps.db, tenantId, (tx) => step(tx, runId))
      if (op) await runCrm(tenantId, op)
    } catch (e) {
      // Neočekávaná chyba nechá běh na místě a zkusí ho znovu s odstupem, lease se uvolní.
      log('chyba zpracování běhu řady', { err_type: (e as Error).name, code: (e as { code?: string }).code })
      await withTenant(deps.db, tenantId, (tx) =>
        tx
          .updateTable('sequences.runs')
          .set({ due_at: new Date(Date.now() + 300_000), lease_until: null })
          .where('id', '=', runId)
          .where('status', '=', 'active')
          .execute(),
      )
    }
  }

  async function runOnce(): Promise<number> {
    let n = 0
    for (const tenantId of await activeTenants(deps.db)) {
      for (const id of await claim(tenantId, deps.steps?.batch ?? 50)) {
        await processRun(tenantId, id)
        n++
      }
    }
    return n
  }

  // ---------- vstup do segmentu ----------

  // Noví členové segmentu s účelem řady vstoupí do řady, členové, kteří segment opustili, se zapomenou (ADR-302).
  // Vyhodnocení jde po stránkách v jedné transakci REPEATABLE READ, aby stránky viděly stejná data.
  async function segmentEntry(tenantId: string) {
    const seqs = await withTenant(deps.db, tenantId, (tx) => activeByTrigger(tx, 'segment_entry'))
    for (const seq of seqs) {
      try {
        await withTenant(deps.db, tenantId, (tx) => evaluateSegment(tx, seq), { repeatableRead: true })
      } catch (e) {
        const code = (e as { code?: string }).code
        if (code !== '57014' && code !== '40001') throw e
        log('vyhodnocení segmentu řady se zopakuje', { code })
      }
    }
  }

  async function evaluateSegment(tx: TenantTx, seq: { id: string; status: string; published_version: number; definition: Definition }) {
    const trigger = seq.definition.trigger as Extract<Trigger, { type: 'segment_entry' }>
    const segment = await deps.segments.get(tx, trigger.segment_id)
    if (!segment || segment.status !== 'active' || (await deps.segments.check(tx, segment.condition, 'condition')).length) return
    const state = await tx.selectFrom('sequences.segment_checks').select('segment_id').where('sequence_id', '=', seq.id).executeTakeFirst()
    if (state && state.segment_id !== trigger.segment_id) await tx.deleteFrom('sequences.segment_members').where('sequence_id', '=', seq.id).execute()
    const first = !state || state.segment_id !== trigger.segment_id
    const epoch = new Date()
    const batch = await deps.policies.get<number>(tx, 'sequence_segment_batch_size')
    let after: string | null = null
    for (;;) {
      const page = await deps.segments.eligibleRecipients(tx, segment.condition as Condition, seq.definition.purpose_key, { afterId: after, limit: batch })
      if (!page.length) break
      const rows = await sql<{ subscriber_id: string; inserted: boolean }>`
        INSERT INTO sequences.segment_members (tenant_id, sequence_id, subscriber_id, seen_at)
        SELECT ${tx.tenantId}::uuid, ${seq.id}::uuid, x, ${epoch}::timestamptz FROM unnest(${page.map((p) => p.id)}::uuid[]) AS x
        ON CONFLICT (tenant_id, sequence_id, subscriber_id) DO UPDATE SET seen_at = EXCLUDED.seen_at
        RETURNING subscriber_id, (xmax = 0) AS inserted`.execute(tx)
      if (!first || trigger.include_existing) for (const r of rows.rows) if (r.inserted) await enroll(tx, seq, r.subscriber_id, 'segment_entry')
      after = page.at(-1)!.id
      if (page.length < batch) break
    }
    await tx.deleteFrom('sequences.segment_members').where('sequence_id', '=', seq.id).where('seen_at', '<', epoch).execute()
    await tx
      .insertInto('sequences.segment_checks')
      .values({ tenant_id: tx.tenantId, sequence_id: seq.id, segment_id: trigger.segment_id, checked_at: epoch })
      .onConflict((oc) => oc.columns(['tenant_id', 'sequence_id']).doUpdateSet({ segment_id: trigger.segment_id, checked_at: epoch }))
      .execute()
  }

  // ---------- e-mail kroku v bráně odesílání ----------

  deps.delivery.registerComposer(KIND, {
    async compose(tx: TenantTx, entry: OutgoingEntry) {
      const runId = String(entry.params.run_id ?? '')
      const stepId = String(entry.params.step_id ?? '')
      const run = runId ? await loadRun(tx, runId) : null
      if (!run || run.status !== 'active' || run.step_id !== stepId || !entry.subscriberId) return { skip: 'cancelled' }
      const seq = await loadSeq(tx, run.sequence_id)
      if (!seq || seq.status === 'archived') return { skip: 'cancelled' }
      // Pozastavená řada drží zprávu v bráně, po obnovení odejde (ADR-304).
      if (seq.status === 'paused') return { defer: 'sequence_paused', until: new Date(Date.now() + 300_000) }
      // Okno odesílání platí i těsně před odesláním, zprávu mohl zdržet strop nebo nahřívání (ADR-303).
      const until = await sendWindowWait(tx)
      if (until) return { defer: 'send_window', until }
      const def = await definitionOf(tx, run.sequence_id, run.version)
      const s = locate(def, stepId)?.step as EmailStep | undefined
      if (!s || s.kind !== 'email' || s.template_version === null) return { skip: 'cancelled' }
      const links = deps.consent.messageLinks(tx.tenantId, entry.subscriberId, run.purpose_key)
      // Měření stejně jako u kampaní: přesměrování odkazů a pixel doplní composer jen u příjemce se souhlasem s měřením
      // v okamžiku složení (ConsentPort.mayTrack uvnitř TrackingPort.begin), šablona je nenese (ADR-292). Přehled
      // zapojení se sčítá po řadě (ref_id je id řady).
      const tracker = await deps.tracking.begin(tx, { messageId: entry.id, subscriberId: entry.subscriberId, kind: KIND, refId: run.sequence_id })
      let rendered
      try {
        rendered = (await deps.templates.renderForSubscribers(tx, { templateId: s.template_id, version: s.template_version, subscribers: [{ id: entry.subscriberId, links, ...(tracker ? { rewriteLink: tracker.rewriteLink } : {}) }] })).get(entry.subscriberId)
      } catch {
        return { skip: 'template_invalid' }
      }
      if (!rendered) return { skip: 'erased' }
      const body = tracker ? await tracker.finish(rendered) : rendered
      // Reply-To na vlastníka propojeného záznamu v CRM, odpověď tak dojde obchodníkovi (ADR-228 bod 4, ADR-306).
      const replyTo = s.reply_to === 'owner' && crm ? ((await crm.target(tx, entry.subscriberId))?.ownerEmail ?? null) : null
      return { subject: rendered.subject, text: body.text, html: body.html, ...(replyTo ? { replyTo } : {}) }
    },
    async settle(tx: TenantTx, entry: OutgoingEntry, outcome: SettleOutcome) {
      const run = await loadRun(tx, String(entry.params.run_id ?? ''), true)
      const stepId = String(entry.params.step_id ?? '')
      // Zpráva složená s měřením, která neodešla, se mezi měřené nepočítá (ADR-297).
      if (outcome.status !== 'sent') await deps.tracking.discard(tx, entry.id)
      if (!run) return
      await logStep(tx, run, { id: stepId, kind: 'email' }, outcome.status === 'sent' ? 'sent' : 'skipped', outcome.status === 'sent' ? null : outcome.reason)
      if (run.status !== 'active' || run.step_id !== stepId || run.step_state !== 'waiting_delivery') return
      const stop = outcome.status === 'skipped' ? DELIVERY_STOPS[outcome.reason] : undefined
      if (stop) {
        await finish(tx, [run.id], 'stopped', stop)
        return
      }
      const def = await definitionOf(tx, run.sequence_id, run.version)
      await moveTo(tx, run, nextAfter(def, stepId))
    },
  })

  // ---------- kontrola definice ----------

  const check = async (tx: TenantTx, draft: unknown, prefix: string, opts: { requireVersions?: boolean } = {}): Promise<FieldError[]> => {
    const fields = await deps.segments.fields(tx, 'cs-CZ')
    const issues = validateDefinition(
      draft,
      {
        maxSteps: await deps.policies.get<number>(tx, 'sequence_max_steps'),
        conditionFields: fields,
        conditionLimits: { maxNodes: await deps.policies.get<number>(tx, 'segment_condition_max_nodes'), maxDepth: 6, maxList: 100, maxText: 500 },
        requireVersions: opts.requireVersions ?? false,
        crmAvailable: !!crm && crm.connected(tx.tenantId),
      },
      prefix,
    )
    const errors: FieldError[] = issues.map((i) => ({ field: i.path, message: msg(issueMessageKey(i.code), i.params) }))
    if (errors.length) return errors
    // Odkazy na záznamy Marketingu ověří jen API, web je nezná.
    const def = draft as Definition
    const purpose = await deps.consent.purposeByKey(tx, def.purpose_key)
    if (!purpose || purpose.status !== 'active' || purpose.type !== 'marketing' || purpose.legalBasis !== 'consent') errors.push({ field: `${prefix}.purpose_key`, message: msg('api.sequences.ucel_nevhodny') })
    if (def.trigger.type === 'segment_entry') {
      const seg = await deps.segments.get(tx, def.trigger.segment_id)
      if (!seg || seg.status !== 'active') errors.push({ field: `${prefix}.trigger.segment_id`, message: msg('api.sequences.segment_neexistuje') })
    }
    if (def.trigger.type === 'form_submitted' && !(await deps.forms.isActive(tx, def.trigger.form_id))) errors.push({ field: `${prefix}.trigger.form_id`, message: msg('api.sequences.formular_neexistuje') })
    for (const l of walk(def, `${prefix}.steps`)) {
      const s = l.step
      if (s.kind === 'email') {
        const v = s.template_version ?? (await deps.templates.currentVersion(tx, s.template_id))
        if (v === null || !(await deps.templates.versionExists(tx, s.template_id, v))) errors.push({ field: `${l.path}.${s.template_version === null ? 'template_id' : 'template_version'}`, message: msg('api.sequences.sablona_neexistuje') })
      }
      if (s.kind === 'wait_event' && s.event === 'form_submitted' && s.form_id && !(await deps.forms.isActive(tx, s.form_id))) errors.push({ field: `${l.path}.form_id`, message: msg('api.sequences.formular_neexistuje') })
    }
    return errors
  }

  // ---------- odpovědi ----------

  // Historie kroků ze starší tabulky run_steps a z step_log od M11. Klíč záznamu je stejný, během nasazení ho mohly
  // zapsat obě verze, proto se počítá jednou (ADR-315).
  const stepRows = async (tx: TenantTx, runId: string) =>
    (
      await sql<{ step_id: string; kind: string; outcome: string; detail_code: string | null; at: Date }>`
        SELECT DISTINCT ON (step_id, outcome) step_id, kind, outcome, detail_code, at FROM (
          SELECT step_id, kind, outcome, detail_code, at FROM sequences.run_steps WHERE run_id = ${runId}::uuid
          UNION ALL
          SELECT step_id, kind, outcome, detail_code, at FROM sequences.step_log WHERE run_id = ${runId}::uuid) x
        ORDER BY step_id, outcome, at`.execute(tx)
    ).rows.sort((a, b) => a.at.getTime() - b.at.getTime() || a.outcome.localeCompare(b.outcome))

  const stepCounts = async (tx: TenantTx, sequenceId: string, version: number | undefined) =>
    (
      await sql<{ step_id: string; outcome: string; n: number }>`
        SELECT step_id, outcome, count(*)::int AS n FROM (
          SELECT run_id, step_id, outcome FROM sequences.run_steps WHERE sequence_id = ${sequenceId}::uuid AND (${version ?? null}::int IS NULL OR version = ${version ?? null}::int)
          UNION
          SELECT run_id, step_id, outcome FROM sequences.step_log WHERE sequence_id = ${sequenceId}::uuid AND (${version ?? null}::int IS NULL OR version = ${version ?? null}::int)) x
        GROUP BY step_id, outcome`.execute(tx)
    ).rows

  const runCounts = async (tx: TenantTx, ids: string[], version?: number) => {
    const out = new Map<string, { active: number; completed: number; stopped: number }>()
    for (const id of ids) out.set(id, { active: 0, completed: 0, stopped: 0 })
    if (!ids.length) return out
    let q = tx
      .selectFrom('sequences.runs')
      .select(['sequence_id', 'status', (eb) => eb.fn.countAll<string>().as('n')])
      .where('sequence_id', 'in', ids)
    if (version !== undefined) q = q.where('version', '=', version)
    for (const r of await q.groupBy(['sequence_id', 'status']).execute()) out.get(r.sequence_id)![r.status as 'active'] = Number(r.n)
    return out
  }

  const summary = (s: SeqRow, runs: { active: number; completed: number; stopped: number }) => ({
    id: s.id,
    name: s.name,
    description: s.description,
    status: s.status,
    published_version: s.published_version,
    paused_at: iso(s.paused_at),
    runs,
    created_by: s.created_by,
    created_at: s.created_at.toISOString(),
    updated_at: s.updated_at.toISOString(),
    version: s.version,
  })

  const respond = async (tx: TenantTx, s: SeqRow, status = 200) => {
    const counts = (await runCounts(tx, [s.id])).get(s.id)!
    const published = s.published_version ? await definitionOf(tx, s.id, s.published_version) : null
    return { status, body: { ...summary(s, counts), draft: s.draft, draft_changed: !published || JSON.stringify(published) !== JSON.stringify(s.draft) }, headers: { ETag: etag(s.version) } }
  }

  const runBrief = (r: RunRow, name: string) => ({ id: r.id, sequence_id: r.sequence_id, sequence_name: name, version: r.version, status: r.status, exit_reason: r.exit_reason, entered_at: r.entered_at.toISOString(), finished_at: iso(r.finished_at) })

  const runDetail = async (tx: TenantTx, r: RunRow) => {
    const seq = await loadSeq(tx, r.sequence_id)
    const steps = await stepRows(tx, r.id)
    return {
      ...runBrief(r, seq?.name ?? ''),
      subscriber_id: r.subscriber_id,
      trigger: r.trigger,
      current_step_id: r.status === 'active' ? r.step_id : null,
      step_state: r.step_state,
      due_at: iso(r.due_at),
      version_lock: r.version_lock,
      steps: steps.map((x) => ({ step_id: x.step_id, kind: x.kind, outcome: x.outcome, detail_code: x.detail_code, at: x.at.toISOString() })),
    }
  }

  const audit = (ctx: ApiContext, action: string, entityType: string, id: string, fields: string[] = []) =>
    writeAudit(ctx.tx, { actorType: ctx.principal.kind, actorId: ctx.principal.id, action, entityType, entityId: id, changedFields: fields, correlationId: ctx.correlationId })

  const seqOr404 = async (ctx: ApiContext, lock = false) => {
    const s = await loadSeq(ctx.tx, String(ctx.params.id), lock)
    if (!s) throw problems.notFound()
    return s
  }

  const update = async (tx: TenantTx, id: string, set: Record<string, unknown>) =>
    (await tx
      .updateTable('sequences.sequences')
      .set((eb) => ({ ...set, updated_at: new Date(), version: eb('version', '+', 1) }))
      .where('id', '=', id)
      .returning([...SEQ_COLUMNS])
      .executeTakeFirstOrThrow()) as SeqRow

  const requireValid = async (tx: TenantTx, draft: unknown) => {
    const errors = await check(tx, draft, 'draft')
    if (errors.length) throw problems.validation(errors)
  }

  // Publikace: kontroly odeslatelnosti stejné jako u kampaní (ADR-285 bod 5) a připnutí verzí šablon (ADR-301).
  const publishProblem = async (tx: TenantTx, tenantId: string, def: Definition) => {
    if (!(await deps.settings.senderIdentity(tx))) return msg('api.templates.chybi_identifikace_odesilatele')
    if (!deps.senders.get(tenantId)?.bulk) return msg('api.templates.odesilatel_neni_nastaven')
    for (const l of walk(def)) if (l.step.kind === 'email' && !(await deps.templates.versionUsable(tx, l.step.template_id, l.step.template_version!))) return msg('api.sequences.sablona_nejde_vykreslit')
    if (def.trigger.type === 'segment_entry') {
      const seg = await deps.segments.get(tx, def.trigger.segment_id)
      if (!seg || seg.status !== 'active' || (await deps.segments.check(tx, seg.condition, 'condition')).length) return msg('api.sequences.segment_neplatny')
    }
    return null
  }

  const reasonOf = (ctx: ApiContext) => `reason:${(ctx.body as { reason_code?: string } | null)?.reason_code ?? 'none'}`

  return {
    port,
    module: {
      id: 'sequences',
      category: 'domain',
      dependsOn: ['tenants', 'settings', 'audience', 'consent', 'delivery', 'forms', 'templates', 'segments', 'tracking', 'scoring'],
      schema: 'sequences',
      operations: {
        async listSequences(ctx) {
          let q = ctx.tx.selectFrom('sequences.sequences').select([...SEQ_COLUMNS])
          if (ctx.query.status) q = q.where('status', '=', String(ctx.query.status))
          const rows = (await q.orderBy('updated_at', 'desc').orderBy('id').limit(500).execute()) as SeqRow[]
          const counts = await runCounts(
            ctx.tx,
            rows.map((r) => r.id),
          )
          return { status: 200, body: { items: rows.map((r) => summary(r, counts.get(r.id)!)) } }
        },
        async createSequence(ctx) {
          const b = ctx.body as { name: string; description?: string | null; draft: Definition }
          await requireValid(ctx.tx, b.draft)
          const row = (await ctx.tx
            .insertInto('sequences.sequences')
            .values({ tenant_id: ctx.tenantId, name: b.name.trim(), description: b.description?.trim() || null, draft: json(b.draft), published_version: null, paused_at: null, created_by: ctx.principal.id, updated_by: ctx.principal.id })
            .returning([...SEQ_COLUMNS])
            .executeTakeFirstOrThrow()) as SeqRow
          await audit(ctx, 'sequences.created', 'sequence', row.id, ['name', 'draft'])
          return respond(ctx.tx, row, 201)
        },
        async getSequence(ctx) {
          return respond(ctx.tx, await seqOr404(ctx))
        },
        async updateSequence(ctx) {
          const s = await seqOr404(ctx, true)
          requireVersion(ctx.ifMatch, s.version)
          if (s.status === 'archived') throw problems.conflict(msg('api.sequences.archivovana'))
          const b = ctx.body as { name?: string; description?: string | null; draft?: Definition }
          if (b.draft !== undefined) await requireValid(ctx.tx, b.draft)
          const set: Record<string, unknown> = { updated_by: ctx.principal.id }
          if (b.name !== undefined) set.name = b.name.trim()
          if (b.description !== undefined) set.description = b.description?.trim() || null
          if (b.draft !== undefined) set.draft = json(b.draft)
          const row = await update(ctx.tx, s.id, set)
          await audit(ctx, 'sequences.updated', 'sequence', s.id, Object.keys(b))
          return respond(ctx.tx, row)
        },
        async publishSequence(ctx) {
          const s = await seqOr404(ctx, true)
          requireVersion(ctx.ifMatch, s.version)
          if (s.status === 'archived') throw problems.conflict(msg('api.sequences.archivovana'))
          await requireValid(ctx.tx, s.draft)
          // Koncept bez verze šablony dostane platnou verzi v okamžiku publikace (ADR-301).
          const def = structuredClone(s.draft)
          for (const l of walk(def)) if (l.step.kind === 'email' && l.step.template_version === null) l.step.template_version = await deps.templates.currentVersion(ctx.tx, l.step.template_id)
          const problem = await publishProblem(ctx.tx, ctx.tenantId, def)
          if (problem) throw problems.conflict(problem)
          if (s.status === 'draft') {
            const max = await deps.policies.get<number>(ctx.tx, 'sequences_max_active')
            const n = await ctx.tx
              .selectFrom('sequences.sequences')
              .select((eb) => eb.fn.countAll<string>().as('n'))
              .where('status', 'in', ['active', 'paused'])
              .executeTakeFirstOrThrow()
            if (Number(n.n) >= max) throw problems.conflict(msg('api.sequences.prilis_mnoho_rad', { max }))
          }
          const version = (s.published_version ?? 0) + 1
          const v = await ctx.tx
            .insertInto('sequences.versions')
            .values({ tenant_id: ctx.tenantId, sequence_id: s.id, version, definition: json(def), purpose_key: def.purpose_key, trigger_type: def.trigger.type, published_by: ctx.principal.id })
            .returning('id')
            .executeTakeFirstOrThrow()
          const pinned = new Set<string>()
          for (const l of walk(def)) {
            if (l.step.kind !== 'email') continue
            const key = `${l.step.template_id}:${l.step.template_version}`
            if (pinned.has(key)) continue
            pinned.add(key)
            await deps.templates.pin(ctx.tx, { templateId: l.step.template_id, version: l.step.template_version!, kind: 'sequence', refId: v.id })
          }
          const row = await update(ctx.tx, s.id, { status: s.status === 'draft' ? 'active' : s.status, published_version: version, draft: json(def), updated_by: ctx.principal.id })
          await audit(ctx, 'sequences.published', 'sequence', s.id, [`version:${version}`])
          return respond(ctx.tx, row)
        },
        async pauseSequence(ctx) {
          const s = await seqOr404(ctx, true)
          requireVersion(ctx.ifMatch, s.version)
          if (s.status !== 'active') throw problems.conflict(msg('api.sequences.nepovoleny_stav', { status: s.status }))
          await ctx.tx
            .updateTable('sequences.runs')
            .set((eb) => ({ paused_due_at: eb.ref('due_at'), due_at: null, lease_until: null }))
            .where('sequence_id', '=', s.id)
            .where('status', '=', 'active')
            .where('due_at', 'is not', null)
            .execute()
          const row = await update(ctx.tx, s.id, { status: 'paused', paused_at: new Date(), updated_by: ctx.principal.id })
          await audit(ctx, 'sequences.paused', 'sequence', s.id, [reasonOf(ctx)])
          return respond(ctx.tx, row)
        },
        async resumeSequence(ctx) {
          const s = await seqOr404(ctx, true)
          requireVersion(ctx.ifMatch, s.version)
          if (s.status !== 'paused') throw problems.conflict(msg('api.sequences.nepovoleny_stav', { status: s.status }))
          await ctx.tx
            .updateTable('sequences.runs')
            .set((eb) => ({ due_at: eb.ref('paused_due_at'), paused_due_at: null }))
            .where('sequence_id', '=', s.id)
            .where('status', '=', 'active')
            .where('paused_due_at', 'is not', null)
            .execute()
          const row = await update(ctx.tx, s.id, { status: 'active', paused_at: null, updated_by: ctx.principal.id })
          await audit(ctx, 'sequences.resumed', 'sequence', s.id, [reasonOf(ctx)])
          return respond(ctx.tx, row)
        },
        async archiveSequence(ctx) {
          const s = await seqOr404(ctx, true)
          requireVersion(ctx.ifMatch, s.version)
          if (s.status === 'archived') throw problems.conflict(msg('api.sequences.archivovana'))
          const active = await ctx.tx.selectFrom('sequences.runs').select('id').where('sequence_id', '=', s.id).where('status', '=', 'active').execute()
          const stopped = await finish(
            ctx.tx,
            active.map((r) => r.id),
            'stopped',
            'sequence_archived',
          )
          const row = await update(ctx.tx, s.id, { status: 'archived', paused_at: null, updated_by: ctx.principal.id })
          await audit(ctx, 'sequences.archived', 'sequence', s.id, [reasonOf(ctx), `runs:${stopped}`])
          return respond(ctx.tx, row)
        },
        async listSequenceVersions(ctx) {
          const s = await seqOr404(ctx)
          const rows = await ctx.tx.selectFrom('sequences.versions').select(['version', 'published_at', 'published_by']).where('sequence_id', '=', s.id).orderBy('version', 'desc').execute()
          const counts = await ctx.tx
            .selectFrom('sequences.runs')
            .select(['version', 'status', (eb) => eb.fn.countAll<string>().as('n')])
            .where('sequence_id', '=', s.id)
            .groupBy(['version', 'status'])
            .execute()
          const of = (v: number) => {
            const c = { active: 0, completed: 0, stopped: 0 }
            for (const r of counts) if (r.version === v) c[r.status as 'active'] = Number(r.n)
            return c
          }
          return { status: 200, body: { items: rows.map((r) => ({ version: r.version, published_at: r.published_at.toISOString(), published_by: r.published_by, runs: of(r.version) })) } }
        },
        async getSequenceVersion(ctx) {
          const s = await seqOr404(ctx)
          const r = await ctx.tx.selectFrom('sequences.versions').select(['version', 'published_at', 'published_by', 'definition']).where('sequence_id', '=', s.id).where('version', '=', Number(ctx.params.version)).executeTakeFirst()
          if (!r) throw problems.notFound()
          return { status: 200, body: { sequence_id: s.id, version: r.version, published_at: r.published_at.toISOString(), published_by: r.published_by, definition: r.definition } }
        },
        async getSequenceHistory(ctx) {
          const s = await seqOr404(ctx)
          const version = ctx.query.version === undefined ? undefined : Number(ctx.query.version)
          let runsQ = ctx.tx
            .selectFrom('sequences.runs')
            .select(['status', 'exit_reason', (eb) => eb.fn.countAll<string>().as('n')])
            .where('sequence_id', '=', s.id)
          let waitingQ = ctx.tx
            .selectFrom('sequences.runs')
            .select(['step_id', (eb) => eb.fn.countAll<string>().as('n')])
            .where('sequence_id', '=', s.id)
            .where('status', '=', 'active')
          if (version !== undefined) {
            runsQ = runsQ.where('version', '=', version)
            waitingQ = waitingQ.where('version', '=', version)
          }
          const runs = { active: 0, completed: 0, stopped: 0 }
          const exits: Record<string, number> = {}
          for (const r of await runsQ.groupBy(['status', 'exit_reason']).execute()) {
            runs[r.status as 'active'] += Number(r.n)
            if (r.exit_reason) exits[r.exit_reason] = (exits[r.exit_reason] ?? 0) + Number(r.n)
          }
          const waiting = new Map((await waitingQ.groupBy('step_id').execute()).map((r) => [r.step_id, Number(r.n)]))
          const outcomes = new Map<string, Record<string, number>>()
          for (const r of await stepCounts(ctx.tx, s.id, version)) outcomes.set(r.step_id, { ...(outcomes.get(r.step_id) ?? {}), [r.outcome]: r.n })
          // Pořadí kroků podle zvolené nebo poslední publikované verze, kroky jiných verzí za nimi.
          const v = version ?? s.published_version
          const order = v ? walk(await definitionOf(ctx.tx, s.id, v).catch(() => ({ steps: [] }) as unknown as Definition)).map((l) => l.step.id) : []
          const ids = [...new Set([...order, ...outcomes.keys(), ...[...waiting.keys()].filter((k): k is string => !!k)])]
          return { status: 200, body: { sequence_id: s.id, version: version ?? null, runs, exit_reasons: exits, steps: ids.map((id) => ({ step_id: id, waiting: waiting.get(id) ?? 0, outcomes: outcomes.get(id) ?? {} })) } }
        },
        async enrollSubscriber(ctx) {
          const s = await seqOr404(ctx)
          const subscriberId = (ctx.body as { subscriber_id: string }).subscriber_id
          if (!(await deps.audience.get(ctx.tx, subscriberId))) throw problems.notFound()
          const r = await enroll(ctx.tx, s, subscriberId, 'manual')
          if (r.result !== 'enrolled') throw problems.conflict(msg(`api.sequences.zarazeni_${r.result}`))
          await audit(ctx, 'sequences.enrolled', 'sequence_run', r.runId!, [`sequence:${s.id}`])
          const run = (await loadRun(ctx.tx, r.runId!))!
          return { status: 201, body: runBrief(run, s.name) }
        },
        async listSubscriberSequenceRuns(ctx) {
          const subscriberId = String(ctx.params.id)
          if (!(await deps.audience.get(ctx.tx, subscriberId))) throw problems.notFound()
          const rows = (await ctx.tx
            .selectFrom('sequences.runs')
            .select([...RUN_COLUMNS])
            .where('subscriber_id', '=', subscriberId)
            .orderBy('entered_at', 'desc')
            .limit(200)
            .execute()) as RunRow[]
          const names = new Map<string, string>()
          for (const id of new Set(rows.map((r) => r.sequence_id))) names.set(id, (await loadSeq(ctx.tx, id))?.name ?? '')
          await audit(ctx, 'sequences.runs_viewed', 'subscriber', subscriberId)
          return { status: 200, body: { items: rows.map((r) => runBrief(r, names.get(r.sequence_id) ?? '')) } }
        },
        async getSequenceRun(ctx) {
          const r = await loadRun(ctx.tx, String(ctx.params.id))
          if (!r) throw problems.notFound()
          await audit(ctx, 'sequences.run_viewed', 'sequence_run', r.id)
          return { status: 200, body: await runDetail(ctx.tx, r), headers: { ETag: etag(r.version_lock) } }
        },
        async stopSequenceRun(ctx) {
          const r = await loadRun(ctx.tx, String(ctx.params.id), true)
          if (!r) throw problems.notFound()
          requireVersion(ctx.ifMatch, r.version_lock)
          if (r.status !== 'active') throw problems.conflict(msg('api.sequences.beh_skoncil'))
          await finish(ctx.tx, [r.id], 'stopped', 'manual')
          await audit(ctx, 'sequences.run_stopped', 'sequence_run', r.id, [reasonOf(ctx)])
          const after = (await loadRun(ctx.tx, r.id))!
          return { status: 200, body: await runDetail(ctx.tx, after), headers: { ETag: etag(after.version_lock) } }
        },
      },
      jobs: [{ name: 'sequences.segment_entry', intervalSeconds: async (tx) => 60 * (await deps.policies.get<number>(tx, 'sequence_segment_check_minutes')), run: segmentEntry }],
      workers: [{ name: 'sequences.steps', intervalMs: 1000, runOnce }],
      // Zpoždění plánovače kroků: splatné běhy bez lease a stáří nejstaršího z nich (ADR-322). Běh čekající na okno
      // odesílání, čas nebo událost má splatnost v budoucnu a do zpoždění se nepočítá.
      gauges: [
        {
          name: 'marketing_sequence_steps_due',
          help: 'Splatné kroky běhů řad čekající na plánovač (count) a stáří nejstaršího z nich v sekundách (oldest_seconds)',
          labels: ['measure'],
          read: async () => {
            let count = 0
            let oldest = 0
            for (const r of await acrossTenants(deps.db, async (tx) => (await sql<{ n: number; age: number }>`SELECT count(*)::int AS n, coalesce(extract(epoch FROM now() - min(due_at)), 0)::float AS age FROM sequences.runs WHERE status = 'active' AND due_at <= now() AND (lease_until IS NULL OR lease_until < now())`.execute(tx)).rows[0]!)) {
              count += r.n
              oldest = Math.max(oldest, r.age)
            }
            return [
              { labels: { measure: 'count' }, value: count },
              { labels: { measure: 'oldest_seconds' }, value: oldest },
            ]
          },
        },
      ],
    },
  }
}
