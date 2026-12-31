import { sql } from 'kysely'
import type { TenantTx } from '../../platform/db.js'

// Nahřívání a reputace hromadného proudu tenanta (ADR-278). Denní strop roste po dnech s odesláním podle politiky
// warmup_daily_limits, ve stavu slowed se den neposouvá a strop se sníží na warmup_slowdown_percent. Míra trvalých
// odrazů a stížností za okno reputation_window_hours přepne stav na slowed nebo paused podle prahů z požadavků
// Gmailu a Yahoo (plan-marketing.md 9.1). Ze stavu paused vede jen ruční obnovení s auditem.

export type WarmupState = 'active' | 'slowed' | 'paused'
export type ReputationPolicies = { windowHours: number; minSample: number; bounceSlow: number; bouncePause: number; complaintSlow: number; complaintPause: number }
export type StateChange = { from: WarmupState; to: WarmupState; reason: string | null }

const ensure = (tx: TenantTx) => tx.insertInto('delivery.warmup').values({ tenant_id: tx.tenantId, changed_at: new Date(), changed_by: null }).onConflict((oc) => oc.column('tenant_id').doNothing()).execute()

type Row = { state: WarmupState; current_day: string | null; day_index: number; evaluated_since: Date | null; evaluated_at: Date | null }

async function load(tx: TenantTx, lock: boolean): Promise<Row | null> {
  const r = await sql<Row>`SELECT state, current_day::text AS current_day, day_index, evaluated_since, evaluated_at FROM delivery.warmup ${lock ? sql`FOR UPDATE` : sql``}`.execute(tx)
  return r.rows[0] ?? null
}

// Denní strop hromadného proudu pro dnešek v pásmu tenanta. Bez dryRun zapíše posun dne. null znamená bez stropu
// nahřívání (plán je dokončený a stav active).
export async function todaysBulkLimit(tx: TenantTx, today: string, policy: { limits: number[]; slowdownPercent: number }, opts: { dryRun?: boolean } = {}): Promise<{ state: WarmupState; dayIndex: number; limit: number | null; remaining: number | null }> {
  if (!opts.dryRun) await ensure(tx)
  const row = (await load(tx, !opts.dryRun)) ?? { state: 'active' as const, current_day: null, day_index: 0, evaluated_since: null, evaluated_at: null }
  let dayIndex = row.day_index
  if (row.current_day !== null && row.current_day < today && row.state === 'active') dayIndex += 1
  if (!opts.dryRun && row.current_day !== today) {
    await sql`UPDATE delivery.warmup SET current_day = ${today}::date, day_index = ${dayIndex}, started_on = coalesce(started_on, ${today}::date)`.execute(tx)
  }
  const usage = await sql<{ day: string; sent: number }>`SELECT day::text AS day, sent FROM delivery.daily_usage WHERE stream = 'bulk' AND day <= ${today}::date ORDER BY day DESC LIMIT 2`.execute(tx)
  const sentToday = usage.rows.find((r) => r.day === today)?.sent ?? 0
  let limit: number | null = dayIndex < policy.limits.length ? policy.limits[dayIndex]! : null
  if (row.state === 'slowed') {
    const yesterday = usage.rows.find((r) => r.day !== today)?.sent ?? 0
    const base = limit ?? Math.max(policy.limits[policy.limits.length - 1] ?? 0, yesterday)
    limit = Math.max(1, Math.floor((base * policy.slowdownPercent) / 100))
  }
  return { state: row.state, dayIndex, limit, remaining: limit === null ? null : Math.max(0, limit - sentToday) }
}

// Vyhodnotí míru trvalých odrazů a stížností v procentech odeslaných zpráv za okno a podle prahů změní stav.
export async function evaluateReputation(tx: TenantTx, p: ReputationPolicies, opts: { onlyIfOlderThanSeconds?: number }): Promise<StateChange | null> {
  await ensure(tx)
  const row = (await load(tx, true))!
  if (opts.onlyIfOlderThanSeconds && row.evaluated_at && Date.now() - row.evaluated_at.getTime() < opts.onlyIfOlderThanSeconds * 1000) return null
  const windowStart = new Date(Date.now() - p.windowHours * 3_600_000)
  const since = row.evaluated_since && row.evaluated_since > windowStart ? row.evaluated_since : windowStart
  const c = await sql<{ sample: number; bounces: number; complaints: number }>`
    SELECT (SELECT count(*)::int FROM delivery.outgoing WHERE status = 'sent' AND sent_at >= ${since}) AS sample,
           (SELECT count(*)::int FROM delivery.events WHERE type = 'hard_bounce' AND occurred_at >= ${since}) AS bounces,
           (SELECT count(*)::int FROM delivery.events WHERE type = 'complaint' AND occurred_at >= ${since}) AS complaints`.execute(tx)
  const { sample, bounces, complaints } = c.rows[0]!
  const bounceRate = sample ? (bounces * 100) / sample : 0
  const complaintRate = sample ? (complaints * 100) / sample : 0
  let to: WarmupState = row.state
  let reason: string | null = null
  if (sample >= p.minSample && row.state !== 'paused') {
    if (complaintRate >= p.complaintPause) [to, reason] = ['paused', 'complaint_rate']
    else if (bounceRate >= p.bouncePause) [to, reason] = ['paused', 'bounce_rate']
    else if (complaintRate >= p.complaintSlow) [to, reason] = ['slowed', 'complaint_rate']
    else if (bounceRate >= p.bounceSlow) [to, reason] = ['slowed', 'bounce_rate']
    else to = 'active'
  }
  const changed = to !== row.state
  await sql`UPDATE delivery.warmup SET bounce_rate = ${bounceRate}, complaint_rate = ${complaintRate}, sample = ${sample}, evaluated_at = now()
             ${changed ? sql`, state = ${to}, reason = ${reason}, changed_at = now(), changed_by = NULL, version = version + 1` : sql``}`.execute(tx)
  return changed ? { from: row.state, to, reason } : null
}
