import { sql } from 'kysely'
import { evaluate, type Condition } from '@crm/conditions'
import { addPoints, decayFactor, filterKeys, issueMessageKey, scoreOf, validateRule, TRACKING_EVENTS, type RuleDefinition, type ScoringEvent } from '@crm/scoring'
import { writeAudit } from '../../platform/audit.js'
import { json, withTenant, type Db, type TenantTx } from '../../platform/db.js'
import { etag, requireVersion } from '../../platform/http.js'
import type { Metrics } from '../../platform/metrics.js'
import { acrossTenants } from '../../platform/observability.js'
import type { ApiContext, ModuleDefinition, QueueItem } from '../../platform/modules.js'
import type { PolicyReader } from '../../platform/policies.js'
import { msg, PermanentError, problems, RetryableError, type FieldError } from '../../platform/problem.js'
import { enqueue } from '../../platform/queue.js'
import type { SegmentFieldProvider } from '../../platform/segment-sql.js'
import type { AudiencePort, CrmType } from '../audience/index.js'
import type { ConsentPort } from '../consent/index.js'
import type { FormsPort } from '../forms/index.js'
import type { SegmentsPort } from '../segments/index.js'
import type { TenantsPort } from '../tenants/index.js'
import type { TrackingPort } from '../tracking/index.js'

// Skórování leadů a předání do CRM (ADR-230, ADR-310 až ADR-315). Body přidělují pravidla tenanta za lidské kliky
// a otevření po ustálení rozpoznání skenerů, za potvrzení formuláře, za signály z CRM a krok řady. Skóre je přesná
// hodnota s poločasem rozpadu a celé skóre pro segmenty. Dosažení prahu mql_threshold předá odběratele do CRM přes
// outbox mimo transakci: nový lead se zdrojem marketing, nebo skóre a stav mql do polí spravovaných integrací. Historie
// nese jen body a zdroj. Modul na konektoru CRM nezávisí, akce v CRM mu konektor registruje (ADR-290).

export type FieldStatus = 'ok' | 'missing' | 'not_owned' | 'wrong_type' | 'unknown'
export type FieldKeys = { score: string; status: string }
export type ScoringCrmTarget = { contactId: string | null; leadId: string | null; leadStatus: string | null }
export type ScoringCrmAdapter = {
  connected(tenantId: string): boolean
  target(tx: TenantTx, subscriberId: string): Promise<ScoringCrmTarget | null>
  // Stav polí skóre podle katalogu polí CRM, který načítá konektor. V transakci se síť nevolá.
  fieldStatus(tx: TenantTx, type: CrmType, keys: FieldKeys): Promise<{ score: FieldStatus; status: FieldStatus }>
  createLead(tenantId: string, input: { firstName: string | null; lastName: string; email: string; locale: string | null; custom: Record<string, unknown> }, key: string): Promise<{ id: string }>
  writeCustom(tenantId: string, type: CrmType, id: string, custom: Record<string, unknown>): Promise<'written' | 'not_found'>
}

// Signál z CRM pro propojené odběratele (ADR-314). ref je klíč idempotence změny v CRM (záznam, verze, druh).
export type ScoringCrmSignal =
  | { kind: 'lead_status'; status: string; ref: string }
  | { kind: 'lead_converted'; ref: string }
  | { kind: 'deal_created'; ref: string }
  | { kind: 'deal_won'; ref: string }
  | { kind: 'deal_lost'; ref: string }
  | { kind: 'activity'; direction: 'inbound' | 'outbound' | null; ref: string }

export type ScoringPort = {
  registerCrm(adapter: ScoringCrmAdapter): void
  crmSignal(tx: TenantTx, subscriberIds: string[], signal: ScoringCrmSignal): Promise<void>
  // Krok řady zápisu skóre (ADR-315). ref je id běhu a kroku, opakování body nepřičte znovu.
  addFromSequence(tx: TenantTx, subscriberId: string, input: { sequenceId: string; points: number; ref: string }): Promise<'applied' | 'duplicate' | 'skipped'>
  // Posluchači předání a vynulování v transakci změny. Řady se registrují a zastaví běhy (ADR-304, ADR-314).
  onHandover(listener: (tx: TenantTx, subscriberIds: string[]) => Promise<void>): void
  onReset(listener: (tx: TenantTx, subscriberIds: string[]) => Promise<void>): void
}

export type ScoringDeps = {
  db: Db
  policies: PolicyReader
  metrics: Metrics | null
  audience: AudiencePort
  consent: ConsentPort
  forms: FormsPort
  segments: SegmentsPort
  tenants: TenantsPort
  tracking: TrackingPort
  log?: (message: string, fields?: Record<string, unknown>) => void
}

type Source = ScoringEvent | 'sequence_step' | 'crm_disqualified' | 'recalculation'
type Entry = { source: Source; ruleId: string | null; sequenceId: string | null; points: number; capped: boolean; ref: string | null }
type RuleRow = { id: string; name: string; description: string | null; event: string; definition: RuleDefinition; status: 'active' | 'archived'; created_by: string | null; created_at: Date; updated_at: Date; version: number }
type ScoreRow = {
  subscriber_id: string
  value: number
  score: number
  value_at: Date
  won_at: Date | null
  handover_state: 'none' | 'pending' | 'done' | 'blocked' | 'failed'
  handover_code: string | null
  handover_seq: number
  crm_type: CrmType | null
  crm_id: string | null
  handover_requested_at: Date | null
  handover_completed_at: Date | null
  blocked_at: Date | null
  crm_synced_score: number | null
  crm_sync_pending: boolean
  updated_at: Date
}

const RULE_COLUMNS = ['id', 'name', 'description', 'event', 'definition', 'status', 'created_by', 'created_at', 'updated_at', 'version'] as const
const HANDOVER_STATES = ['none', 'pending', 'done', 'blocked', 'failed'] as const
const BATCH = 500
const HISTORY_LIMIT = 100
const iso = (d: Date | null) => d?.toISOString() ?? null
const ruleBody = (r: RuleRow) => ({ id: r.id, name: r.name, description: r.description, definition: r.definition, status: r.status, created_by: r.created_by, created_at: r.created_at.toISOString(), updated_at: r.updated_at.toISOString(), version: r.version })

// Přesná hodnota skóre z historie bodů v časovém pořadí s rozpadem a spodní mezí nula (přepočet a odebrání bodů z měření).
export function valueFromHistory(entries: { points: number; occurredAt: Date }[], now: Date, halfLifeDays: number): number {
  let value = 0
  let at: Date | null = null
  for (const e of [...entries].sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime())) {
    value = at ? addPoints(value, at, e.occurredAt, halfLifeDays, e.points) : Math.max(0, e.points)
    at = e.occurredAt
  }
  return at ? value * decayFactor(now.getTime() - at.getTime(), halfLifeDays) : 0
}

// Doména cílové stránky z politiky nebo její poddoména.
export const hostMatches = (host: string | null, domains: readonly string[]) => !!host && domains.some((d) => host === d || host.endsWith(`.${d}`))

export function scoringModule(deps: ScoringDeps): { module: ModuleDefinition; port: ScoringPort } {
  let crm: ScoringCrmAdapter | null = null
  const log = deps.log ?? (() => {})
  const handoverListeners: ((tx: TenantTx, ids: string[]) => Promise<void>)[] = []
  const resetListeners: ((tx: TenantTx, ids: string[]) => Promise<void>)[] = []
  const policy = <T>(tx: TenantTx, key: string) => deps.policies.get<T>(tx, key)

  // Řádek skóre zamčený pro změnu, chybějící se založí s nulou.
  const lockScore = async (tx: TenantTx, subscriberId: string): Promise<ScoreRow> => {
    await tx.insertInto('scoring.scores').values({ tenant_id: tx.tenantId, subscriber_id: subscriberId, value: 0, score: 0, value_at: new Date(), won_at: null, handover_code: null, crm_type: null, crm_id: null, handover_requested_at: null, handover_completed_at: null, blocked_at: null, crm_synced_score: null, updated_at: new Date() }).onConflict((oc) => oc.columns(['tenant_id', 'subscriber_id']).doNothing()).execute()
    return (await tx.selectFrom('scoring.scores').selectAll().where('subscriber_id', '=', subscriberId).forUpdate().executeTakeFirstOrThrow()) as unknown as ScoreRow
  }

  // Skórovat jde jen aktivního odběratele bez zámku výmazu (ADR-225 bod 3).
  const scorable = async (tx: TenantTx, subscriberId: string) => {
    const sub = await deps.audience.get(tx, subscriberId)
    if (!sub || sub.status !== 'active') return false
    return !(await deps.audience.lockedIds(tx, [subscriberId])).size
  }

  // Zápis do CRM jde přes outbox. Opakovaná potřeba zápisu se slije do jedné zprávy podle příznaku.
  const requestSync = async (tx: TenantTx, row: ScoreRow) => {
    if (row.crm_sync_pending) return
    await tx.updateTable('scoring.scores').set({ crm_sync_pending: true }).where('subscriber_id', '=', row.subscriber_id).execute()
    await enqueue(tx, 'scoring.crm_sync', { subscriber_id: row.subscriber_id })
  }

  const startHandover = async (tx: TenantTx, row: ScoreRow) => {
    const seq = row.handover_seq + 1
    await tx.updateTable('scoring.scores').set({ handover_state: 'pending', handover_code: null, handover_seq: seq, handover_requested_at: new Date(), handover_completed_at: null, blocked_at: null }).where('subscriber_id', '=', row.subscriber_id).execute()
    await enqueue(tx, 'scoring.handover', { subscriber_id: row.subscriber_id, seq })
    return seq
  }

  // Po změně skóre: dosažení prahu spustí předání, u předaného odběratele dostatečná změna zápis skóre do CRM.
  const afterChange = async (tx: TenantTx, row: ScoreRow, score: number): Promise<boolean> => {
    const threshold = await policy<number>(tx, 'mql_threshold')
    if (row.handover_state === 'none' && score >= threshold) {
      await startHandover(tx, row)
      return true
    }
    if (row.handover_state === 'done') {
      const delta = await policy<number>(tx, 'score_crm_sync_min_delta')
      if (row.crm_synced_score === null || Math.abs(score - row.crm_synced_score) >= delta) await requestSync(tx, row)
    }
    return false
  }

  // Přičte záznamy bodů v jedné transakci. Záznam se stejným klíčem zdroje se přeskočí (idempotence).
  const apply = async (tx: TenantTx, subscriberId: string, entries: Entry[]): Promise<number> => {
    if (!entries.length) return 0
    const row = await lockScore(tx, subscriberId)
    const now = new Date()
    let applied = 0
    let sum = 0
    for (const e of entries) {
      const inserted = await tx
        .insertInto('scoring.history')
        .values({ tenant_id: tx.tenantId, subscriber_id: subscriberId, source: e.source, rule_id: e.ruleId, sequence_id: e.sequenceId, points: e.points, capped: e.capped, source_ref: e.ref, occurred_at: now })
        .onConflict((oc) => oc.doNothing())
        .returning('id')
        .executeTakeFirst()
      deps.metrics?.scoringPoints.inc({ source: e.source, outcome: inserted ? (e.capped ? 'capped' : 'awarded') : 'duplicate' })
      if (!inserted) continue
      applied++
      sum += e.points
    }
    if (!applied) return 0
    const halfLife = await policy<number>(tx, 'score_half_life_days')
    const value = addPoints(row.value, row.value_at, now, halfLife, sum)
    const score = scoreOf(value)
    await tx.updateTable('scoring.scores').set({ value, score, value_at: now, updated_at: now }).where('subscriber_id', '=', subscriberId).execute()
    await afterChange(tx, row, score)
    return applied
  }

  // Podmínka pravidla nad poli segmentů jednoho odběratele v paměti jako u větví řad (ADR-300 bod 3).
  const conditionHolds = async (tx: TenantTx, subscriberId: string, condition: Condition) => {
    const sub = await deps.audience.get(tx, subscriberId)
    if (!sub) return false
    const { fields, values } = await deps.segments.values(tx, [{ id: sub.id, emailHash: sub.emailHash }], 'cs-CZ')
    return evaluate(condition, fields, values.get(sub.id) ?? {}, null, { today: await deps.segments.today(tx) })
  }

  type EventContext = { formId?: string | null; leadStatus?: string; direction?: 'inbound' | 'outbound' | null }
  const filterMatches = (def: RuleDefinition, c: EventContext) => {
    if (def.event === 'form_confirmed') return !def.filter.form_id || def.filter.form_id === c.formId
    if (def.event === 'crm_lead_status') return ((def.filter.lead_statuses ?? []) as string[]).includes(c.leadStatus ?? '')
    if (def.event === 'crm_activity') return def.filter.direction === 'any' || def.filter.direction === c.direction
    return true
  }

  // Body za událost podle aktivních pravidel. Pravidla platí od založení, starší události nedostanou nic (ADR-311).
  const score = async (tx: TenantTx, subscriberId: string, event: ScoringEvent, c: EventContext, ref: string | null, occurredAt: Date = new Date()) => {
    if (!(await scorable(tx, subscriberId))) return 0
    const rules = (await tx.selectFrom('scoring.rules').select([...RULE_COLUMNS]).where('event', '=', event).where('status', '=', 'active').where('created_at', '<=', occurredAt).orderBy('created_at').execute()) as unknown as RuleRow[]
    const entries: Entry[] = []
    for (const r of rules) {
      const def = r.definition
      if (!filterMatches(def, c)) continue
      if (def.condition && !(await conditionHolds(tx, subscriberId, def.condition))) continue
      let points = def.points
      let capped = false
      if (def.cap && points > 0) {
        const since = new Date(Date.now() - def.cap.days * 86_400_000)
        const used = await tx.selectFrom('scoring.history').select((eb) => eb.fn.coalesce(eb.fn.sum<number>('points'), sql<number>`0`).as('n')).where('rule_id', '=', r.id).where('subscriber_id', '=', subscriberId).where('occurred_at', '>=', since).executeTakeFirstOrThrow()
        const left = def.cap.points - Number(used.n)
        if (left <= 0) {
          deps.metrics?.scoringPoints.inc({ source: event, outcome: 'cap_reached' })
          continue
        }
        if (left < points) {
          points = left
          capped = true
        }
      }
      entries.push({ source: event, ruleId: r.id, sequenceId: null, points, capped, ref })
    }
    return apply(tx, subscriberId, entries)
  }

  // Vynulování při diskvalifikaci (ADR-314): záznam historie s odečtením, zrušení stavu předání a zápis nuly do CRM,
  // pokud už skóre v CRM je. Posluchači zastaví běhy řad.
  const reset = async (tx: TenantTx, subscriberIds: string[], ref: string) => {
    const done: string[] = []
    for (const id of subscriberIds) {
      const row = await lockScore(tx, id)
      if (row.score === 0 && row.value === 0 && row.handover_state === 'none') {
        done.push(id)
        continue
      }
      const inserted = await tx
        .insertInto('scoring.history')
        .values({ tenant_id: tx.tenantId, subscriber_id: id, source: 'crm_disqualified', rule_id: null, sequence_id: null, points: -row.score, capped: false, source_ref: ref, occurred_at: new Date() })
        .onConflict((oc) => oc.doNothing())
        .returning('id')
        .executeTakeFirst()
      if (!inserted) continue
      const wasInCrm = row.crm_synced_score !== null
      await tx.updateTable('scoring.scores').set({ value: 0, score: 0, value_at: new Date(), handover_state: 'none', handover_code: null, blocked_at: null, updated_at: new Date() }).where('subscriber_id', '=', id).execute()
      if (wasInCrm) await requestSync(tx, { ...row, handover_state: 'none' })
      deps.metrics?.scoringResets.inc({ reason: 'crm_disqualified' })
      done.push(id)
    }
    if (done.length) for (const l of resetListeners) await l(tx, done)
  }

  // Odebrání bodů z měření po konci souhlasu s měřením (ADR-312): záznamy se smažou a skóre se spočítá z ostatních.
  const removeTrackingPoints = async (tx: TenantTx, subscriberId: string) => {
    const removed = await tx.deleteFrom('scoring.history').where('subscriber_id', '=', subscriberId).where('source', 'in', [...TRACKING_EVENTS]).returning('id').execute()
    if (!removed.length) return
    await recompute(tx, subscriberId, false)
  }

  // Skóre z historie s aktuálním poločasem. S evaluate vyhodnotí i práh (přepočet). Vrací změnu a spuštěné předání.
  const recompute = async (tx: TenantTx, subscriberId: string, evaluateThreshold: boolean): Promise<{ changed: boolean; handover: boolean }> => {
    const row = await lockScore(tx, subscriberId)
    const rows = await tx.selectFrom('scoring.history').select(['points', 'occurred_at']).where('subscriber_id', '=', subscriberId).execute()
    const now = new Date()
    const value = valueFromHistory(
      rows.map((r) => ({ points: r.points, occurredAt: r.occurred_at })),
      now,
      await policy<number>(tx, 'score_half_life_days'),
    )
    const score = scoreOf(value)
    await tx.updateTable('scoring.scores').set({ value, score, value_at: now, updated_at: now }).where('subscriber_id', '=', subscriberId).execute()
    const handover = evaluateThreshold && (await scorable(tx, subscriberId)) ? await afterChange(tx, row, score) : false
    if (!evaluateThreshold && row.handover_state === 'done' && row.crm_synced_score !== null && row.crm_synced_score !== score) await requestSync(tx, row)
    return { changed: score !== row.score, handover }
  }

  // ---------- zdroje bodů ----------

  // Lidská událost měření se použije až po ustálení označení. Zpráva outboxu nese jen id události a odběratele.
  deps.tracking.onHumanEvent(async (tx, e) => {
    await enqueue(tx, 'scoring.engagement', { event_id: e.eventId, subscriber_id: e.subscriberId }, { availableAt: e.settleAfter })
  })

  async function engagement(item: QueueItem): Promise<'done' | 'ignored'> {
    return withTenant(deps.db, item.tenantId, async (tx) => {
      const eventId = String(item.payload.event_id)
      const info = await deps.tracking.eventInfo(tx, eventId)
      // Událost zmizela (odvolání souhlasu, výmaz) nebo ji rozpoznání mezitím označilo jako skener.
      if (!info || info.classification !== 'human' || info.subscriberId !== item.payload.subscriber_id) return 'ignored'
      if (info.type === 'open') await score(tx, info.subscriberId, 'email_open', {}, eventId, info.occurredAt)
      else {
        await score(tx, info.subscriberId, 'email_click', {}, eventId, info.occurredAt)
        if (hostMatches(info.host, await policy<string[]>(tx, 'scoring_landing_domains'))) await score(tx, info.subscriberId, 'landing_visit', {}, eventId, info.occurredAt)
      }
      return 'done'
    })
  }

  // Potvrzení přihlášení formulářem (double opt-in) v transakci potvrzení (ADR-302 bod 3).
  deps.consent.onStateChange(async (tx, c) => {
    if (c.action === 'grant' && c.channel === 'double_opt_in' && c.formId) await score(tx, c.subscriberId, 'form_confirmed', { formId: c.formId }, `doi:${c.formId}:${c.purposeKey}`)
  })

  // Konec souhlasu s měřením: body z měření se odeberou. Archivace účelu měření projde odběratele po dávkách.
  deps.consent.onTrackingConsentEnded(async (tx, target) => {
    if ('all' in target) {
      await enqueue(tx, 'scoring.tracking_reconcile', {})
      return
    }
    if (!(await deps.consent.mayTrack(tx, target.subscriberId))) await removeTrackingPoints(tx, target.subscriberId)
  })

  async function trackingReconcile(item: QueueItem) {
    let after = String(item.payload.after ?? '00000000-0000-0000-0000-000000000000')
    const done = await withTenant(deps.db, item.tenantId, async (tx) => {
      const subs = await sql<{ subscriber_id: string }>`
        SELECT DISTINCT subscriber_id FROM scoring.history WHERE source = ANY(${[...TRACKING_EVENTS]}::text[]) AND subscriber_id > ${after}::uuid ORDER BY subscriber_id LIMIT ${BATCH}`.execute(tx)
      for (const r of subs.rows) if (!(await deps.consent.mayTrack(tx, r.subscriber_id))) await removeTrackingPoints(tx, r.subscriber_id)
      if (subs.rows.length < BATCH) return true
      after = subs.rows.at(-1)!.subscriber_id
      return false
    })
    if (!done) await withTenant(deps.db, item.tenantId, (tx) => enqueue(tx, 'scoring.tracking_reconcile', { after }))
    return 'done' as const
  }

  // Výmaz smaže skóre, historii i stav předání. Zámek výmazu zastaví předání, zápis do CRM se neprovede (ADR-312).
  deps.audience.onLifecycle(async (tx, e) => {
    if (e.type === 'erased') {
      await tx.deleteFrom('scoring.history').where('subscriber_id', 'in', e.subscriberIds).execute()
      await tx.deleteFrom('scoring.scores').where('subscriber_id', 'in', e.subscriberIds).execute()
    }
  })

  // ---------- pole segmentů ----------

  const provider: SegmentFieldProvider = {
    group: 'engagement',
    async fields() {
      return [
        { key: 'score', type: 'number', group: 'engagement', label: null, personal: false },
        { key: 'score_handover', type: 'enum', values: [...HANDOVER_STATES], group: 'engagement', label: null, personal: false },
        { key: 'crm_won_at', type: 'datetime', group: 'engagement', label: null, personal: false },
      ]
    },
    valueSql(field, row) {
      // Alias sc, aby se nepletl s aliasem řádku odběratele ve vnějším dotazu modulu audience.
      if (field.key === 'score') return sql`to_jsonb(coalesce((SELECT sc.score FROM scoring.scores sc WHERE sc.subscriber_id = ${row.id}), 0))`
      if (field.key === 'score_handover') return sql`to_jsonb(coalesce((SELECT sc.handover_state FROM scoring.scores sc WHERE sc.subscriber_id = ${row.id}), 'none'))`
      if (field.key === 'crm_won_at') return sql`to_jsonb((SELECT date_trunc('milliseconds', sc.won_at) FROM scoring.scores sc WHERE sc.subscriber_id = ${row.id}))`
      return sql`NULL::jsonb`
    },
    async values(tx, subscribers) {
      const out = new Map<string, Record<string, unknown>>(subscribers.map((x) => [x.id, { score: 0, score_handover: 'none', crm_won_at: null }]))
      if (!subscribers.length) return out
      const rows = await sql<{ subscriber_id: string; score: number; handover_state: string; won_at: Date | null }>`
        SELECT subscriber_id, score, handover_state, date_trunc('milliseconds', won_at) AS won_at FROM scoring.scores WHERE subscriber_id = ANY(${subscribers.map((x) => x.id)}::uuid[])`.execute(tx)
      for (const r of rows.rows) out.set(r.subscriber_id, { score: r.score, score_handover: r.handover_state, crm_won_at: iso(r.won_at) })
      return out
    },
  }
  deps.segments.registerProvider(provider)

  // ---------- port ----------

  const port: ScoringPort = {
    registerCrm(adapter) {
      crm = adapter
    },
    async crmSignal(tx, subscriberIds, signal) {
      for (const id of subscriberIds) {
        switch (signal.kind) {
          case 'lead_status':
            if (signal.status === 'disqualified') {
              if ((await policy<string>(tx, 'score_disqualified_action')) === 'reset_and_stop') await reset(tx, [id], signal.ref)
            } else await score(tx, id, 'crm_lead_status', { leadStatus: signal.status }, signal.ref)
            break
          case 'lead_converted':
            await score(tx, id, 'crm_lead_converted', {}, signal.ref)
            break
          case 'deal_created':
            await score(tx, id, 'crm_deal_created', {}, signal.ref)
            break
          case 'deal_won':
            // Výhra vyplní pole crm_won_at pro segment zákazníků, i bez pravidla bodů (ADR-314).
            await lockScore(tx, id)
            await tx.updateTable('scoring.scores').set({ won_at: new Date(), updated_at: new Date() }).where('subscriber_id', '=', id).execute()
            await score(tx, id, 'crm_deal_won', {}, signal.ref)
            break
          case 'deal_lost':
            await score(tx, id, 'crm_deal_lost', {}, signal.ref)
            break
          case 'activity':
            await score(tx, id, 'crm_activity', { direction: signal.direction }, signal.ref)
            break
        }
      }
    },
    async addFromSequence(tx, subscriberId, input) {
      if (!(await scorable(tx, subscriberId))) return 'skipped'
      const n = await apply(tx, subscriberId, [{ source: 'sequence_step', ruleId: null, sequenceId: input.sequenceId, points: input.points, capped: false, ref: input.ref }])
      return n ? 'applied' : 'duplicate'
    },
    onHandover(listener) {
      handoverListeners.push(listener)
    },
    onReset(listener) {
      resetListeners.push(listener)
    },
  }

  // ---------- předání do CRM ----------

  type Plan =
    | { mode: 'blocked'; code: string }
    | { mode: 'create'; input: { firstName: string | null; lastName: string; email: string; locale: string | null }; score: number; keys: FieldKeys }
    | { mode: 'update'; writes: { type: CrmType; id: string; keys: FieldKeys }[]; score: number }

  const crmKeys = async (tx: TenantTx) => policy<{ contact: FieldKeys; lead: FieldKeys }>(tx, 'crm_score_fields')
  const fieldsOk = async (tx: TenantTx, adapter: ScoringCrmAdapter, type: CrmType, keys: FieldKeys) => {
    const st = await adapter.fieldStatus(tx, type, keys)
    return st.score === 'ok' && st.status === 'ok'
  }

  // Záznamy CRM, kam jde skóre: propojený kontakt a otevřený lead (převedený lead je konečný, skóre jde na kontakt).
  const writeTargets = async (tx: TenantTx, adapter: ScoringCrmAdapter, subscriberId: string): Promise<{ type: CrmType; id: string; keys: FieldKeys }[] | 'fields_missing' | null> => {
    const target = await adapter.target(tx, subscriberId)
    if (!target) return null
    const keys = await crmKeys(tx)
    const out: { type: CrmType; id: string; keys: FieldKeys }[] = []
    let missing = false
    if (target.contactId) {
      if (await fieldsOk(tx, adapter, 'contact', keys.contact)) out.push({ type: 'contact', id: target.contactId, keys: keys.contact })
      else missing = true
    }
    if (target.leadId && target.leadStatus !== 'converted') {
      if (await fieldsOk(tx, adapter, 'lead', keys.lead)) out.push({ type: 'lead', id: target.leadId, keys: keys.lead })
      else missing = true
    }
    if (!out.length) return target.contactId || target.leadId ? (missing ? 'fields_missing' : null) : null
    return out
  }

  const plan = async (tx: TenantTx, row: ScoreRow): Promise<Plan> => {
    const sub = await deps.audience.get(tx, row.subscriber_id)
    if (!sub || sub.status !== 'active') return { mode: 'blocked', code: 'erased' }
    if ((await deps.audience.lockedIds(tx, [sub.id])).size) return { mode: 'blocked', code: 'locked' }
    const adapter = crm
    if (!adapter || !adapter.connected(tx.tenantId)) return { mode: 'blocked', code: 'crm_not_connected' }
    if (sub.crmContactId || sub.crmLeadId) {
      const writes = await writeTargets(tx, adapter, sub.id)
      if (writes === 'fields_missing') return { mode: 'blocked', code: 'fields_missing' }
      if (!writes) return { mode: 'blocked', code: 'no_record' }
      return { mode: 'update', writes, score: row.score }
    }
    // Nový lead: CRM vyžaduje příjmení, adresu má každý aktivní odběratel (ADR-313 bod 2).
    const person = await deps.audience.personalization(tx, sub.id)
    if (!person?.email) return { mode: 'blocked', code: 'erased' }
    if (!person.lastName?.trim()) return { mode: 'blocked', code: 'name_missing' }
    const keys = (await crmKeys(tx)).lead
    if (!(await fieldsOk(tx, adapter, 'lead', keys))) return { mode: 'blocked', code: 'fields_missing' }
    return { mode: 'create', input: { firstName: person.firstName, lastName: person.lastName.trim(), email: person.email, locale: person.locale }, score: row.score, keys }
  }

  const block = async (tx: TenantTx, subscriberId: string, code: string, state: 'blocked' | 'failed' = 'blocked') => {
    await tx.updateTable('scoring.scores').set({ handover_state: state, handover_code: code, blocked_at: new Date() }).where('subscriber_id', '=', subscriberId).execute()
    deps.metrics?.scoringHandovers.inc({ mode: 'none', outcome: code })
  }

  const lastAttempt = async (item: QueueItem) => item.attempts >= (await withTenant(deps.db, item.tenantId, (tx) => policy<number>(tx, 'outbox_max_attempts')))

  async function handover(item: QueueItem): Promise<'done' | 'ignored'> {
    const subscriberId = String(item.payload.subscriber_id)
    const seq = Number(item.payload.seq)
    const prepared = await withTenant(deps.db, item.tenantId, async (tx) => {
      const row = (await tx.selectFrom('scoring.scores').selectAll().where('subscriber_id', '=', subscriberId).forUpdate().executeTakeFirst()) as unknown as ScoreRow | undefined
      // Přehrání z dead letter najde stav failed se stejným pořadím předání a pokračuje.
      if (!row || row.handover_seq !== seq || (row.handover_state !== 'pending' && !(row.handover_state === 'failed' && row.handover_code === 'dead_letter'))) return null
      const p = await plan(tx, row)
      if (p.mode === 'blocked') {
        await block(tx, subscriberId, p.code)
        return null
      }
      return p
    })
    if (!prepared) return 'ignored'
    const adapter = crm!
    let result: { type: CrmType; id: string } | null = null
    try {
      if (prepared.mode === 'create') {
        // Vlastní pole typu number nese CRM jako desetinné číslo v řetězci (CustomValue).
        const custom = { [prepared.keys.score]: String(prepared.score), [prepared.keys.status]: 'mql' }
        const lead = await adapter.createLead(item.tenantId, { ...prepared.input, custom }, `marketing-handover-${subscriberId}-${seq}`)
        result = { type: 'lead', id: lead.id }
      } else {
        for (const w of prepared.writes) {
          const r = await adapter.writeCustom(item.tenantId, w.type, w.id, { [w.keys.score]: String(prepared.score), [w.keys.status]: 'mql' })
          deps.metrics?.scoringCrmWrites.inc({ outcome: r })
          if (r === 'written' && !result) result = { type: w.type, id: w.id }
        }
      }
    } catch (e) {
      if (e instanceof PermanentError) {
        await withTenant(deps.db, item.tenantId, (tx) => block(tx, subscriberId, 'crm_rejected', 'failed'))
        log('předání do CRM odmítnuto', { code: e.code })
        return 'done'
      }
      // Odložení bránou odchozích volání pokus nezapočítá, předání se do dead letter nedostane (ADR-324).
      if (!(e instanceof RetryableError && e.deferred) && (await lastAttempt(item))) await withTenant(deps.db, item.tenantId, (tx) => block(tx, subscriberId, 'dead_letter', 'failed'))
      throw e instanceof RetryableError ? e : new RetryableError('internal')
    }
    await withTenant(deps.db, item.tenantId, async (tx) => {
      const row = (await tx.selectFrom('scoring.scores').selectAll().where('subscriber_id', '=', subscriberId).forUpdate().executeTakeFirst()) as unknown as ScoreRow | undefined
      if (!row || row.handover_seq !== seq) return
      if (!result) {
        await block(tx, subscriberId, 'no_record')
        return
      }
      // Nový lead se hned propojí, aby další zápis šel na něj. Událost lead.created ho propojí znovu bez změny.
      if (prepared.mode === 'create') await deps.audience.linkCrm(tx, subscriberId, 'lead', result.id)
      await tx.updateTable('scoring.scores').set({ handover_state: 'done', handover_code: null, crm_type: result.type, crm_id: result.id, handover_completed_at: new Date(), blocked_at: null, crm_synced_score: prepared.score }).where('subscriber_id', '=', subscriberId).execute()
      deps.metrics?.scoringHandovers.inc({ mode: prepared.mode, outcome: 'done' })
      if (row.handover_requested_at) deps.metrics?.scoringHandoverDuration.observe({ mode: prepared.mode }, Math.max(0, (Date.now() - row.handover_requested_at.getTime()) / 1000))
      for (const l of handoverListeners) await l(tx, [subscriberId])
      // Skóre se mezitím mohlo změnit, dorovná ho zápis skóre.
      const fresh = (await tx.selectFrom('scoring.scores').selectAll().where('subscriber_id', '=', subscriberId).executeTakeFirstOrThrow()) as unknown as ScoreRow
      const delta = await policy<number>(tx, 'score_crm_sync_min_delta')
      if (Math.abs(fresh.score - prepared.score) >= delta) await requestSync(tx, fresh)
    })
    return 'done'
  }

  // Zápis aktuálního skóre a stavu do CRM po předání nebo po vynulování. Čte stav až při zpracování, takže zpráva
  // nese jen id odběratele a opakování zapíše vždy poslední hodnotu.
  async function crmSync(item: QueueItem): Promise<'done' | 'ignored'> {
    const subscriberId = String(item.payload.subscriber_id)
    const prepared = await withTenant(deps.db, item.tenantId, async (tx) => {
      const row = (await tx.selectFrom('scoring.scores').selectAll().where('subscriber_id', '=', subscriberId).executeTakeFirst()) as unknown as ScoreRow | undefined
      if (!row || !row.crm_sync_pending) return null
      const adapter = crm
      const clear = () => tx.updateTable('scoring.scores').set({ crm_sync_pending: false }).where('subscriber_id', '=', subscriberId).execute()
      if (!adapter || !adapter.connected(tx.tenantId) || !(await scorable(tx, subscriberId))) {
        await clear()
        return null
      }
      const writes = await writeTargets(tx, adapter, subscriberId)
      if (!writes || writes === 'fields_missing') {
        await clear()
        return null
      }
      return { writes, score: row.score, status: row.handover_state === 'done' ? 'mql' : null }
    })
    if (!prepared) return 'ignored'
    try {
      for (const w of prepared.writes) deps.metrics?.scoringCrmWrites.inc({ outcome: await crm!.writeCustom(item.tenantId, w.type, w.id, { [w.keys.score]: String(prepared.score), [w.keys.status]: prepared.status }) })
    } catch (e) {
      if (e instanceof PermanentError) {
        deps.metrics?.scoringCrmWrites.inc({ outcome: 'rejected' })
        await withTenant(deps.db, item.tenantId, (tx) => tx.updateTable('scoring.scores').set({ crm_sync_pending: false }).where('subscriber_id', '=', subscriberId).execute())
        return 'done'
      }
      throw e
    }
    await withTenant(deps.db, item.tenantId, async (tx) => {
      const row = (await tx.selectFrom('scoring.scores').selectAll().where('subscriber_id', '=', subscriberId).forUpdate().executeTakeFirst()) as unknown as ScoreRow | undefined
      if (!row) return
      await tx.updateTable('scoring.scores').set({ crm_synced_score: prepared.score, crm_sync_pending: false }).where('subscriber_id', '=', subscriberId).execute()
      // Skóre se během zápisu změnilo natolik, že je potřeba další zápis.
      const delta = await policy<number>(tx, 'score_crm_sync_min_delta')
      if (row.score !== prepared.score && (Math.abs(row.score - prepared.score) >= delta || row.score === 0)) await requestSync(tx, { ...row, crm_sync_pending: false })
    })
    return 'done'
  }

  // ---------- úlohy ----------

  // Denní rozpad skóre po dávkách materializovanou CTE se SKIP LOCKED (ADR-311, CLAUDE.md ADR-136). Hodnota pod
  // setinu bodu se vynuluje, aby se řádek dál nepřepočítával.
  async function decay(tenantId: string) {
    for (let round = 0; round < 200; round++) {
      const n = await withTenant(deps.db, tenantId, async (tx) => {
        const halfLife = await policy<number>(tx, 'score_half_life_days')
        const r = await sql`
          WITH picked AS MATERIALIZED (
            SELECT tenant_id, subscriber_id FROM scoring.scores
             WHERE value > 0 AND value_at < now() - interval '1 day'
             ORDER BY value_at LIMIT ${BATCH} FOR UPDATE SKIP LOCKED),
          next AS (
            SELECT s.tenant_id, s.subscriber_id, s.value * power(0.5, extract(epoch FROM now() - s.value_at) / (${halfLife}::float8 * 86400)) AS v
              FROM scoring.scores s JOIN picked p ON p.tenant_id = s.tenant_id AND p.subscriber_id = s.subscriber_id)
          UPDATE scoring.scores s
             SET value = CASE WHEN next.v < 0.01 THEN 0 ELSE next.v END,
                 score = greatest(0, floor(next.v + 0.5))::int,
                 value_at = now(), updated_at = now()
            FROM next WHERE s.tenant_id = next.tenant_id AND s.subscriber_id = next.subscriber_id`.execute(tx)
        return Number(r.numAffectedRows ?? 0)
      })
      if (n < BATCH) break
    }
  }

  async function retention(tenantId: string) {
    for (let round = 0; round < 200; round++) {
      const n = await withTenant(deps.db, tenantId, async (tx) => {
        const days = await policy<number>(tx, 'score_history_retention_days')
        const r = await sql`
          WITH picked AS MATERIALIZED (
            SELECT tenant_id, id FROM scoring.history WHERE occurred_at < now() - make_interval(days => ${days})
             ORDER BY occurred_at LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)
          DELETE FROM scoring.history h USING picked WHERE h.tenant_id = picked.tenant_id AND h.id = picked.id`.execute(tx)
        return Number(r.numAffectedRows ?? 0)
      })
      if (n < BATCH) break
    }
  }

  // Zablokovaná předání zkusí úloha znovu po handover_blocked_retry_hours, jen pokud skóre pořád dosahuje prahu.
  async function retryBlocked(tenantId: string) {
    await withTenant(deps.db, tenantId, async (tx) => {
      const hours = await policy<number>(tx, 'handover_blocked_retry_hours')
      const threshold = await policy<number>(tx, 'mql_threshold')
      const rows = await sql<{ subscriber_id: string }>`
        WITH picked AS MATERIALIZED (
          SELECT tenant_id, subscriber_id FROM scoring.scores
           WHERE handover_state = 'blocked' AND handover_code = ANY(${['crm_not_connected', 'name_missing', 'fields_missing', 'no_record']}::text[])
             AND blocked_at < now() - make_interval(hours => ${hours})
           ORDER BY blocked_at LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)
        SELECT subscriber_id FROM picked`.execute(tx)
      for (const r of rows.rows) {
        const row = await lockScore(tx, r.subscriber_id)
        if (row.score >= threshold) {
          await tx.updateTable('scoring.scores').set({ handover_state: 'pending', handover_code: null, blocked_at: null }).where('subscriber_id', '=', row.subscriber_id).execute()
          await enqueue(tx, 'scoring.handover', { subscriber_id: row.subscriber_id, seq: row.handover_seq })
        } else await tx.updateTable('scoring.scores').set({ handover_state: 'none', handover_code: null, blocked_at: null }).where('subscriber_id', '=', row.subscriber_id).execute()
      }
    })
  }

  // Přepočet po stránkách podle id odběratele, každá stránka jako zpráva outboxu (ADR-311).
  async function recalculate(item: QueueItem) {
    const id = String(item.payload.id)
    const after = String(item.payload.after ?? '00000000-0000-0000-0000-000000000000')
    await withTenant(deps.db, item.tenantId, async (tx) => {
      const rc = await tx.selectFrom('scoring.recalculations').select(['status']).where('id', '=', id).forUpdate().executeTakeFirst()
      if (!rc || rc.status !== 'running') return
      const page = await tx.selectFrom('scoring.scores').select('subscriber_id').where('subscriber_id', '>', after).orderBy('subscriber_id').limit(BATCH).execute()
      let changed = 0
      let handovers = 0
      for (const p of page) {
        const r = await recompute(tx, p.subscriber_id, true)
        if (r.changed) changed++
        if (r.handover) handovers++
      }
      const last = page.length === BATCH ? page.at(-1)!.subscriber_id : null
      await tx
        .updateTable('scoring.recalculations')
        .set((eb) => ({ subscribers: eb('subscribers', '+', page.length), changed: eb('changed', '+', changed), handovers: eb('handovers', '+', handovers), ...(last ? {} : { status: 'completed', finished_at: new Date() }) }))
        .where('id', '=', id)
        .execute()
      if (last) await enqueue(tx, 'scoring.recalculate', { id, after: last })
    })
    return 'done' as const
  }

  // ---------- operace ----------

  const check = async (tx: TenantTx, definition: unknown, prefix: string): Promise<FieldError[]> => {
    const issues = validateRule(
      definition,
      {
        openMaxPoints: await policy<number>(tx, 'score_open_max_points'),
        conditionFields: await deps.segments.fields(tx, 'cs-CZ'),
        conditionLimits: { maxNodes: await policy<number>(tx, 'segment_condition_max_nodes'), maxDepth: 6, maxList: 100, maxText: 500 },
        crmAvailable: !!crm && crm.connected(tx.tenantId),
      },
      prefix,
    )
    return issues.map((i) => ({ field: i.path, message: msg(issueMessageKey(i.code), i.params) }))
  }

  const requireValid = async (tx: TenantTx, definition: RuleDefinition) => {
    const errors = await check(tx, definition, 'definition')
    if (errors.length) throw problems.validation(errors)
    // Formulář ověří jen API, web ho vybírá ze seznamu.
    if (definition.event === 'form_confirmed' && definition.filter.form_id && !(await deps.forms.isActive(tx, definition.filter.form_id))) throw problems.validation([{ field: 'definition.filter.form_id', message: msg('api.scoring.formular_neexistuje') }])
  }

  const activeLimit = async (tx: TenantTx) => {
    const max = await policy<number>(tx, 'scoring_rules_max_active')
    const r = await tx.selectFrom('scoring.rules').select((eb) => eb.fn.countAll<string>().as('n')).where('status', '=', 'active').executeTakeFirstOrThrow()
    if (Number(r.n) >= max) throw problems.conflict(msg('api.scoring.prilis_mnoho_pravidel', { max }))
  }

  const audit = (ctx: ApiContext, action: string, entityType: string, id: string | null, fields: string[] = []) =>
    writeAudit(ctx.tx, { actorType: ctx.principal.kind, actorId: ctx.principal.id, action, entityType, entityId: id, changedFields: fields, correlationId: ctx.correlationId })

  const ruleOr404 = async (ctx: ApiContext, lock = false) => {
    let q = ctx.tx
      .selectFrom('scoring.rules')
      .select([...RULE_COLUMNS])
      .where('id', '=', String(ctx.params.id))
    if (lock) q = q.forUpdate()
    const r = (await q.executeTakeFirst()) as unknown as RuleRow | undefined
    if (!r) throw problems.notFound()
    return r
  }

  // Filtr pravidla bez klíčů jiných událostí, aby uložená definice nesla jen to, co událost používá.
  const normalize = (def: RuleDefinition): RuleDefinition => {
    const keys = filterKeys(def.event) as string[]
    return { ...def, filter: Object.fromEntries(Object.entries(def.filter).filter(([k]) => keys.includes(k))) }
  }

  const recalcBody = (r: { id: string; status: string; requested_by: string | null; requested_at: Date; finished_at: Date | null; subscribers: number; changed: number; handovers: number }) => ({
    id: r.id,
    status: r.status,
    requested_by: r.requested_by,
    requested_at: r.requested_at.toISOString(),
    finished_at: iso(r.finished_at),
    counts: { subscribers: r.subscribers, changed: r.changed, handovers: r.handovers },
  })

  const dayStart = async (tx: TenantTx) => {
    const tz = (await deps.tenants.info(tx)).timeZone
    const r = await sql<{ t: Date }>`SELECT (date_trunc('day', now() AT TIME ZONE ${tz}) AT TIME ZONE ${tz}) AS t`.execute(tx)
    return r.rows[0]!.t
  }

  return {
    port,
    module: {
      id: 'scoring',
      category: 'domain',
      dependsOn: ['tenants', 'settings', 'audience', 'consent', 'forms', 'segments', 'tracking'],
      schema: 'scoring',
      operations: {
        async listScoringRules(ctx) {
          let q = ctx.tx.selectFrom('scoring.rules').select([...RULE_COLUMNS])
          if (ctx.query.status) q = q.where('status', '=', String(ctx.query.status))
          const rows = (await q.orderBy('updated_at', 'desc').orderBy('id').limit(500).execute()) as unknown as RuleRow[]
          return { status: 200, body: { items: rows.map(ruleBody) } }
        },
        async createScoringRule(ctx) {
          const b = ctx.body as { name: string; description?: string | null; definition: RuleDefinition }
          await requireValid(ctx.tx, b.definition)
          await activeLimit(ctx.tx)
          const def = normalize(b.definition)
          const row = (await ctx.tx
            .insertInto('scoring.rules')
            .values({ tenant_id: ctx.tenantId, name: b.name.trim(), description: b.description?.trim() || null, event: def.event, definition: json(def), created_by: ctx.principal.id, updated_by: ctx.principal.id })
            .returning([...RULE_COLUMNS])
            .executeTakeFirstOrThrow()) as unknown as RuleRow
          await audit(ctx, 'scoring.rule_created', 'scoring_rule', row.id, ['name', 'definition'])
          return { status: 201, body: ruleBody(row), headers: { ETag: etag(row.version) } }
        },
        async getScoringRule(ctx) {
          const r = await ruleOr404(ctx)
          return { status: 200, body: ruleBody(r), headers: { ETag: etag(r.version) } }
        },
        async updateScoringRule(ctx) {
          const r = await ruleOr404(ctx, true)
          requireVersion(ctx.ifMatch, r.version)
          const b = ctx.body as { name?: string; description?: string | null; definition?: RuleDefinition; status?: 'active' | 'archived' }
          // Neměněná definice se znovu nekontroluje, aby snížení politiky nebo archivace pole uložené pravidlo nerozbily.
          if (b.definition !== undefined && JSON.stringify(normalize(b.definition)) !== JSON.stringify(r.definition)) await requireValid(ctx.tx, b.definition)
          if (b.status === 'active' && r.status === 'archived') await activeLimit(ctx.tx)
          const set: Record<string, unknown> = { updated_by: ctx.principal.id, updated_at: new Date() }
          if (b.name !== undefined) set.name = b.name.trim()
          if (b.description !== undefined) set.description = b.description?.trim() || null
          if (b.definition !== undefined) {
            const def = normalize(b.definition)
            set.definition = json(def)
            set.event = def.event
          }
          if (b.status !== undefined) set.status = b.status
          const updated = (await ctx.tx
            .updateTable('scoring.rules')
            .set((eb) => ({ ...set, version: eb('version', '+', 1) }))
            .where('id', '=', r.id)
            .returning([...RULE_COLUMNS])
            .executeTakeFirstOrThrow()) as unknown as RuleRow
          await audit(ctx, b.status === 'archived' && r.status !== 'archived' ? 'scoring.rule_archived' : 'scoring.rule_updated', 'scoring_rule', r.id, Object.keys(b))
          return { status: 200, body: ruleBody(updated), headers: { ETag: etag(updated.version) } }
        },
        async getScoringOverview(ctx) {
          const threshold = await policy<number>(ctx.tx, 'mql_threshold')
          const bands = (
            await sql<{ zero: number; below_half: number; below_threshold: number; at_or_above: number }>`
              SELECT count(*) FILTER (WHERE score = 0)::int AS zero,
                     count(*) FILTER (WHERE score > 0 AND score * 2 < ${threshold})::int AS below_half,
                     count(*) FILTER (WHERE score * 2 >= ${threshold} AND score < ${threshold})::int AS below_threshold,
                     count(*) FILTER (WHERE score >= ${threshold})::int AS at_or_above
                FROM scoring.scores`.execute(ctx.tx)
          ).rows[0]!
          const handovers = Object.fromEntries(HANDOVER_STATES.map((s) => [s, 0])) as Record<(typeof HANDOVER_STATES)[number], number>
          for (const r of await ctx.tx.selectFrom('scoring.scores').select(['handover_state', (eb) => eb.fn.countAll<string>().as('n')]).groupBy('handover_state').execute()) handovers[r.handover_state as 'none'] = Number(r.n)
          const codes: Record<string, number> = {}
          for (const r of await ctx.tx.selectFrom('scoring.scores').select(['handover_code', (eb) => eb.fn.countAll<string>().as('n')]).where('handover_code', 'is not', null).groupBy('handover_code').execute()) codes[r.handover_code!] = Number(r.n)
          const recent = await ctx.tx.selectFrom('scoring.scores').select((eb) => eb.fn.countAll<string>().as('n')).where('handover_state', '=', 'done').where('handover_completed_at', '>=', new Date(Date.now() - 30 * 86_400_000)).executeTakeFirstOrThrow()
          const adapter = crm
          const connected = !!adapter && adapter.connected(ctx.tenantId)
          const keys = await crmKeys(ctx.tx)
          const unknown = { score: 'unknown', status: 'unknown' } as const
          const crmFields = connected ? { contact: await adapter!.fieldStatus(ctx.tx, 'contact', keys.contact), lead: await adapter!.fieldStatus(ctx.tx, 'lead', keys.lead) } : { contact: unknown, lead: unknown }
          return { status: 200, body: { mql_threshold: threshold, bands, handovers, blocked_codes: codes, handed_over_30d: Number(recent.n), crm_connected: connected, crm_fields: crmFields } }
        },
        async listScoreRecalculations(ctx) {
          const rows = await ctx.tx.selectFrom('scoring.recalculations').selectAll().orderBy('requested_at', 'desc').limit(50).execute()
          return { status: 200, body: { items: rows.map(recalcBody) } }
        },
        async createScoreRecalculation(ctx) {
          if (await ctx.tx.selectFrom('scoring.recalculations').select('id').where('status', '=', 'running').executeTakeFirst()) throw problems.conflict(msg('api.scoring.prepocet_bezi'))
          const max = await policy<number>(ctx.tx, 'score_recalculations_per_day')
          const today = await ctx.tx.selectFrom('scoring.recalculations').select((eb) => eb.fn.countAll<string>().as('n')).where('requested_at', '>=', await dayStart(ctx.tx)).executeTakeFirstOrThrow()
          if (Number(today.n) >= max) throw problems.conflict(msg('api.scoring.prilis_mnoho_prepoctu', { max }))
          const row = await ctx.tx.insertInto('scoring.recalculations').values({ tenant_id: ctx.tenantId, requested_by: ctx.principal.id, finished_at: null }).returningAll().executeTakeFirstOrThrow()
          await enqueue(ctx.tx, 'scoring.recalculate', { id: row.id })
          await audit(ctx, 'scoring.recalculation_started', 'score_recalculation', row.id)
          return { status: 202, body: recalcBody(row) }
        },
        async getSubscriberScore(ctx) {
          const subscriberId = String(ctx.params.id)
          if (!(await deps.audience.get(ctx.tx, subscriberId))) throw problems.notFound()
          const row = (await ctx.tx.selectFrom('scoring.scores').selectAll().where('subscriber_id', '=', subscriberId).executeTakeFirst()) as unknown as ScoreRow | undefined
          const history = await ctx.tx.selectFrom('scoring.history').select(['id', 'occurred_at', 'source', 'rule_id', 'sequence_id', 'points', 'capped']).where('subscriber_id', '=', subscriberId).orderBy('occurred_at', 'desc').orderBy('id').limit(HISTORY_LIMIT).execute()
          await audit(ctx, 'scoring.viewed', 'subscriber', subscriberId)
          return {
            status: 200,
            body: {
              subscriber_id: subscriberId,
              score: row?.score ?? 0,
              mql_threshold: await policy<number>(ctx.tx, 'mql_threshold'),
              updated_at: iso(row?.value_at ?? null),
              won_at: iso(row?.won_at ?? null),
              handover: {
                state: row?.handover_state ?? 'none',
                code: row?.handover_code ?? null,
                crm_type: row?.crm_type ?? null,
                crm_id: row?.crm_id ?? null,
                requested_at: iso(row?.handover_requested_at ?? null),
                completed_at: iso(row?.handover_completed_at ?? null),
                crm_synced_score: row?.crm_synced_score ?? null,
              },
              history: history.map((h) => ({ id: h.id, occurred_at: h.occurred_at.toISOString(), source: h.source, rule_id: h.rule_id, sequence_id: h.sequence_id, points: h.points, capped: h.capped })),
            },
          }
        },
      },
      outboxHandlers: {
        'scoring.engagement': engagement,
        'scoring.handover': handover,
        'scoring.crm_sync': crmSync,
        'scoring.tracking_reconcile': trackingReconcile,
        'scoring.recalculate': recalculate,
      },
      jobs: [
        { name: 'scoring.decay', intervalSeconds: async () => 3600, run: decay },
        { name: 'scoring.retention', intervalSeconds: async () => 3600, run: retention },
        { name: 'scoring.handover_retry', intervalSeconds: async () => 3600, run: retryBlocked },
      ],
      // Otevřená předání do CRM podle stavu a kódu a stáří nejstaršího čekajícího (ADR-320, ADR-322). Kódy jsou výčet
      // z ADR-313, žádné id odběratele ani záznamu CRM.
      gauges: [
        {
          name: 'marketing_scoring_handovers_open',
          help: 'Předání do CRM ve stavu pending, blocked a failed podle stavu a kódu',
          labels: ['state', 'code'],
          read: async () => {
            const sums = new Map<string, number>([['pending|none', 0], ['failed|dead_letter', 0]])
            for (const rows of await acrossTenants(deps.db, async (tx) => (await sql<{ state: string; code: string | null; n: number }>`SELECT handover_state AS state, handover_code AS code, count(*)::int AS n FROM scoring.scores WHERE handover_state IN ('pending', 'blocked', 'failed') GROUP BY 1, 2`.execute(tx)).rows))
              for (const r of rows) sums.set(`${r.state}|${r.code ?? 'none'}`, (sums.get(`${r.state}|${r.code ?? 'none'}`) ?? 0) + r.n)
            return [...sums].map(([k, value]) => {
              const [state, code] = k.split('|') as [string, string]
              return { labels: { state, code }, value }
            })
          },
        },
        {
          name: 'marketing_scoring_handover_pending_oldest_seconds',
          help: 'Stáří nejstaršího čekajícího předání do CRM od požadavku v sekundách',
          labels: [],
          read: async () => {
            let oldest = 0
            for (const age of await acrossTenants(deps.db, async (tx) => (await sql<{ age: number }>`SELECT coalesce(extract(epoch FROM now() - min(handover_requested_at)), 0)::float AS age FROM scoring.scores WHERE handover_state = 'pending'`.execute(tx)).rows[0]!.age))
              oldest = Math.max(oldest, age)
            return [{ labels: {}, value: oldest }]
          },
        },
      ],
    },
  }
}
