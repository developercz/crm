import { DEFAULT_LIMITS } from '@crm/conditions'
import { filterKeys, issueMessageKey, validateRule, type RuleDefinition } from '@crm/scoring'
import { ApiError, type Query, type Schemas } from '../src/api/client'
import { NOT_HANDLED } from './fakeSequences'

// Skórování v testovacím API v paměti (ADR-319). Kontrola pravidla stejnou funkcí sdíleného balíčku jako API, chyby
// s texty z katalogu. Přehled a skóre odběratele jsou ukázková data jen s počty.

export type ScoringData = {
  rules: (Omit<Schemas['ScoringRule'], 'definition'> & { definition: RuleDefinition })[]
  overview: Schemas['ScoringOverview']
  scores: Record<string, Schemas['SubscriberScore']>
  recalculations: Schemas['ScoreRecalculation'][]
}

type Ctx = {
  text(key: string): string
  fill(template: string, params?: Record<string, unknown>): string
  need(permission: string): void
  problem(status: number, slug: string, errors?: { field: string; message: string }[], detail?: string): ApiError
  id(): string
  now(): string
  fields: () => (Schemas['SegmentField'] & { label: string | null })[]
  policy(key: string): unknown
  userId: string
}

export const RULE_ID = '9a800000-0000-4000-8000-000000000001'
export const SCORED_SUBSCRIBER = '9c000000-0000-4000-8000-000000000001'

export function sampleScoring(): ScoringData {
  const rule = (id: string, name: string, definition: RuleDefinition, status: 'active' | 'archived' = 'active') => ({ id, name, description: null, definition, status, created_by: '0b000000-0000-4000-8000-000000000001', created_at: '2026-12-30T08:00:00Z', updated_at: '2026-12-30T08:00:00Z', version: 1 })
  return {
    rules: [
      rule(RULE_ID, 'Klik v newsletteru', { event: 'email_click', filter: {}, condition: null, points: 5, cap: { points: 20, days: 30 } }),
      rule('9a800000-0000-4000-8000-000000000002', 'Kvalifikovaný lead', { event: 'crm_lead_status', filter: { lead_statuses: ['qualified'] }, condition: null, points: 30, cap: null }),
      rule('9a800000-0000-4000-8000-000000000003', 'Prohraný obchod', { event: 'crm_deal_lost', filter: {}, condition: null, points: -20, cap: null }, 'archived'),
    ],
    overview: {
      mql_threshold: 50,
      bands: { zero: 820, below_half: 310, below_threshold: 64, at_or_above: 12 },
      handovers: { none: 1190, pending: 1, done: 14, blocked: 1, failed: 0 },
      blocked_codes: { name_missing: 1 },
      handed_over_30d: 9,
      crm_connected: true,
      crm_fields: { contact: { score: 'ok', status: 'ok' }, lead: { score: 'ok', status: 'missing' } },
    },
    scores: {
      [SCORED_SUBSCRIBER]: {
        subscriber_id: SCORED_SUBSCRIBER,
        score: 54,
        mql_threshold: 50,
        updated_at: '2026-12-29T09:00:00Z',
        won_at: null,
        handover: { state: 'done', code: null, crm_type: 'lead', crm_id: '9d000000-0000-4000-8000-000000000001', requested_at: '2026-12-29T09:00:00Z', completed_at: '2026-12-29T09:00:05Z', crm_synced_score: 54 },
        history: [
          { id: '9a810000-0000-4000-8000-000000000002', occurred_at: '2026-12-29T09:00:00Z', source: 'crm_lead_status', rule_id: '9a800000-0000-4000-8000-000000000002', sequence_id: null, points: 30, capped: false },
          { id: '9a810000-0000-4000-8000-000000000001', occurred_at: '2026-12-28T10:00:00Z', source: 'email_click', rule_id: RULE_ID, sequence_id: null, points: 5, capped: false },
        ],
      },
    },
    recalculations: [{ id: '9a820000-0000-4000-8000-000000000001', status: 'completed', requested_by: '0b000000-0000-4000-8000-000000000001', requested_at: '2026-12-28T07:00:00Z', finished_at: '2026-12-28T07:01:00Z', counts: { subscribers: 1206, changed: 380, handovers: 2 } }],
  }
}

export function scoringApi(d: ScoringData, c: Ctx, method: 'GET' | 'POST' | 'PATCH', path: string, body: Record<string, unknown>, opts: { ifMatch?: number; query?: Query }): unknown {
  const clone = <T>(v: T): T => structuredClone(v)
  const check = (definition: unknown) => {
    const issues = validateRule(definition, { openMaxPoints: Number(c.policy('score_open_max_points') ?? 0), conditionFields: c.fields(), conditionLimits: DEFAULT_LIMITS, crmAvailable: true })
    if (issues.length) throw c.problem(422, 'validation', issues.map((i) => ({ field: i.path, message: c.fill(c.text(issueMessageKey(i.code)), i.params) })))
  }
  const normalize = (def: RuleDefinition): RuleDefinition => ({ ...def, filter: Object.fromEntries(Object.entries(def.filter).filter(([k]) => (filterKeys(def.event) as string[]).includes(k))) })
  let m: RegExpExecArray | null
  if (method === 'GET') {
    if (path === '/v1/scoring/rules') {
      c.need('mk:scoring:read')
      return { items: clone(d.rules.filter((r) => !opts.query?.status || r.status === opts.query.status)) }
    }
    if ((m = /^\/v1\/scoring\/rules\/([^/]+)$/.exec(path))) {
      c.need('mk:scoring:read')
      const r = d.rules.find((x) => x.id === m![1])
      if (!r) throw c.problem(404, 'not-found')
      return clone(r)
    }
    if (path === '/v1/scoring/overview') {
      c.need('mk:scoring:read')
      return clone({ ...d.overview, mql_threshold: Number(c.policy('mql_threshold') ?? d.overview.mql_threshold) })
    }
    if (path === '/v1/scoring/recalculations') {
      c.need('mk:scoring:read')
      return { items: clone(d.recalculations) }
    }
    if ((m = /^\/v1\/subscribers\/([^/]+)\/score$/.exec(path))) {
      c.need('mk:scoring:read_personal')
      const s = d.scores[m[1]!]
      return clone(s ?? { subscriber_id: m[1]!, score: 0, mql_threshold: 50, updated_at: null, won_at: null, handover: { state: 'none', code: null, crm_type: null, crm_id: null, requested_at: null, completed_at: null, crm_synced_score: null }, history: [] })
    }
    return NOT_HANDLED
  }
  if (method === 'POST') {
    if (path === '/v1/scoring/rules') {
      c.need('mk:scoring:write')
      check(body.definition)
      const r = { id: c.id(), name: String(body.name).trim(), description: (body.description as string | null) ?? null, definition: normalize(body.definition as RuleDefinition), status: 'active' as const, created_by: c.userId, created_at: c.now(), updated_at: c.now(), version: 1 }
      d.rules.unshift(r)
      return clone(r)
    }
    if (path === '/v1/scoring/recalculations') {
      c.need('mk:scoring:write')
      if (d.recalculations.some((r) => r.status === 'running')) throw c.problem(409, 'conflict', undefined, c.text('api.scoring.prepocet_bezi'))
      const r: Schemas['ScoreRecalculation'] = { id: c.id(), status: 'running', requested_by: c.userId, requested_at: c.now(), finished_at: null, counts: { subscribers: 0, changed: 0, handovers: 0 } }
      d.recalculations.unshift(r)
      return clone(r)
    }
    return NOT_HANDLED
  }
  if ((m = /^\/v1\/scoring\/rules\/([^/]+)$/.exec(path))) {
    c.need('mk:scoring:write')
    const r = d.rules.find((x) => x.id === m![1])
    if (!r) throw c.problem(404, 'not-found')
    if (opts.ifMatch !== r.version) throw c.problem(412, 'precondition-failed')
    if (body.definition !== undefined && JSON.stringify(normalize(body.definition as RuleDefinition)) !== JSON.stringify(r.definition)) check(body.definition)
    if (body.name !== undefined) r.name = String(body.name).trim()
    if (body.description !== undefined) r.description = (body.description as string | null) ?? null
    if (body.definition !== undefined) r.definition = normalize(body.definition as RuleDefinition)
    if (body.status !== undefined) r.status = body.status as 'active'
    r.version += 1
    r.updated_at = c.now()
    return clone(r)
  }
  return NOT_HANDLED
}
