import { issueMessageKey, validateDefinition, walk, type Definition } from '@crm/sequences'
import { DEFAULT_LIMITS } from '@crm/conditions'
import { ApiError, type Query, type Schemas } from '../src/api/client'

// Řady v testovacím API v paměti (ADR-307). Kontrola konceptu stejnou funkcí sdíleného balíčku jako API, chyby s texty
// z katalogu. Běhy a historie jsou ukázková data jen s počty.

export type SequenceData = {
  sequences: (Omit<Schemas['Sequence'], 'draft'> & { draft: Definition })[]
  versions: { sequence_id: string; version: number; definition: Definition; published_at: string }[]
  runs: Schemas['SequenceRun'][]
}

type Ctx = {
  text(key: string): string
  fill(template: string, params?: Record<string, unknown>): string
  need(permission: string): void
  problem(status: number, slug: string, errors?: { field: string; message: string }[], detail?: string): ApiError
  id(): string
  now(): string
  fields: () => (Schemas['SegmentField'] & { label: string | null })[]
  maxSteps: () => number
  templateVersion(id: string): number | null
  userId: string
}

export const NOT_HANDLED = Symbol('not handled')

const T1 = '9a200000-0000-4000-8000-000000000001'
export const SEQ_ID = '9a700000-0000-4000-8000-000000000001'
export const RUN_ID = '9a710000-0000-4000-8000-000000000001'

export function sampleSequences(): SequenceData {
  const definition: Definition = {
    purpose_key: 'newsletter',
    trigger: { type: 'form_submitted', form_id: '9e000000-0000-4000-8000-000000000001' },
    goal: { all: [{ field: 'campaigns_received_30d', op: 'gte', value: '3' }] },
    exit: { on_reply: true, on_lead_statuses: ['qualified', 'converted', 'disqualified'] },
    reentry: 'never',
    steps: [
      { id: 'uvitani', kind: 'email', template_id: T1, template_version: 2, reply_to: 'owner' },
      { id: 'pauza', kind: 'wait', duration: { days: 3, hours: 0, minutes: 0 } },
      {
        id: 'velkoobchod',
        kind: 'branch',
        condition: { all: [{ field: 'attr.segment', op: 'eq', value: 'Velkoobchod' }] },
        then: [{ id: 'zavolat', kind: 'crm_task', title: 'Zavolat novému odběrateli', due_in: { days: 1, hours: 0, minutes: 0 } }],
        else: [{ id: 'tipy', kind: 'email', template_id: T1, template_version: 2, reply_to: 'none' }],
      },
      { id: 'konec', kind: 'exit' },
    ],
  }
  return {
    sequences: [
      { id: SEQ_ID, name: 'Uvítání nových odběratelů', description: 'Tři e-maily po přihlášení formulářem', status: 'active', published_version: 2, paused_at: null, runs: { active: 42, completed: 310, stopped: 18 }, created_by: '0b000000-0000-4000-8000-000000000001', created_at: '2026-12-29T08:00:00Z', updated_at: '2026-12-30T08:00:00Z', version: 4, draft: definition, draft_changed: false },
      { id: '9a700000-0000-4000-8000-000000000002', name: 'Obnovení zájmu', description: null, status: 'draft', published_version: null, paused_at: null, runs: { active: 0, completed: 0, stopped: 0 }, created_by: '0b000000-0000-4000-8000-000000000001', created_at: '2026-12-30T08:00:00Z', updated_at: '2026-12-30T08:00:00Z', version: 1, draft: { ...definition, trigger: { type: 'manual' }, goal: null, steps: [{ id: 'pripominka', kind: 'email', template_id: T1, template_version: null, reply_to: 'none' }] }, draft_changed: true },
    ],
    versions: [
      { sequence_id: SEQ_ID, version: 1, definition: { ...definition, steps: definition.steps.slice(0, 2) }, published_at: '2026-12-29T09:00:00Z' },
      { sequence_id: SEQ_ID, version: 2, definition, published_at: '2026-12-30T08:00:00Z' },
    ],
    runs: [
      {
        id: RUN_ID,
        sequence_id: SEQ_ID,
        sequence_name: 'Uvítání nových odběratelů',
        version: 2,
        status: 'active',
        exit_reason: null,
        entered_at: '2026-12-30T10:00:00Z',
        finished_at: null,
        subscriber_id: '9c000000-0000-4000-8000-000000000001',
        trigger: 'form_submitted',
        current_step_id: 'pauza',
        step_state: 'waiting_time',
        due_at: '2027-01-02T10:00:00Z',
        version_lock: 3,
        steps: [
          { step_id: 'uvitani', kind: 'email', outcome: 'queued', detail_code: null, at: '2026-12-30T10:00:01Z' },
          { step_id: 'uvitani', kind: 'email', outcome: 'sent', detail_code: null, at: '2026-12-30T10:00:03Z' },
        ],
      },
    ],
  }
}

export function sequencesApi(d: SequenceData, c: Ctx, method: 'GET' | 'POST' | 'PATCH', path: string, body: Record<string, unknown>, opts: { ifMatch?: number; query?: Query }): unknown {
  const clone = <T>(v: T): T => structuredClone(v)
  const find = (id: string | undefined) => {
    const s = d.sequences.find((x) => x.id === id)
    if (!s) throw c.problem(404, 'not-found')
    return s
  }
  const check = (draft: unknown) => {
    const issues = validateDefinition(draft, { maxSteps: c.maxSteps(), conditionFields: c.fields(), conditionLimits: DEFAULT_LIMITS, crmAvailable: true })
    if (issues.length) throw c.problem(422, 'validation', issues.map((i) => ({ field: i.path, message: c.fill(c.text(issueMessageKey(i.code)), i.params) })))
  }
  const summary = (s: SequenceData['sequences'][number]) => {
    const { draft: _d, draft_changed: _c, ...rest } = s
    return clone(rest)
  }
  const version = (s: SequenceData['sequences'][number]) => {
    if (opts.ifMatch !== undefined && opts.ifMatch !== s.version) throw c.problem(412, 'precondition-failed')
    s.version += 1
    s.updated_at = c.now()
  }
  let m: RegExpExecArray | null
  if (method === 'GET') {
    if (path === '/v1/sequences') {
      c.need('mk:sequences:read')
      return { items: d.sequences.filter((s) => !opts.query?.status || s.status === opts.query.status).map(summary) }
    }
    if ((m = /^\/v1\/sequences\/([^/]+)$/.exec(path))) {
      c.need('mk:sequences:read')
      return clone(find(m[1]))
    }
    if ((m = /^\/v1\/sequences\/([^/]+)\/versions$/.exec(path))) {
      c.need('mk:sequences:read')
      const s = find(m[1])
      return { items: d.versions.filter((v) => v.sequence_id === s.id).sort((a, b) => b.version - a.version).map((v) => ({ version: v.version, published_at: v.published_at, published_by: c.userId, runs: v.version === s.published_version ? s.runs : { active: 0, completed: 0, stopped: 0 } })) }
    }
    if ((m = /^\/v1\/sequences\/([^/]+)\/versions\/(\d+)$/.exec(path))) {
      c.need('mk:sequences:read')
      const v = d.versions.find((x) => x.sequence_id === m![1] && x.version === Number(m![2]))
      if (!v) throw c.problem(404, 'not-found')
      return { sequence_id: v.sequence_id, version: v.version, published_at: v.published_at, published_by: c.userId, definition: clone(v.definition) }
    }
    if ((m = /^\/v1\/sequences\/([^/]+)\/history$/.exec(path))) {
      c.need('mk:sequences:read')
      const s = find(m[1])
      const ids = walk(s.draft).map((l) => l.step.id)
      const sample: Record<string, Record<string, number>> = { uvitani: { queued: 370, sent: 366, skipped: 4 }, pauza: { done: 328 }, velkoobchod: { then: 40, else: 288 }, zavolat: { done: 38, skipped: 2 }, tipy: { queued: 288, sent: 285, skipped: 3 } }
      return {
        sequence_id: s.id,
        version: opts.query?.version ? Number(opts.query.version) : null,
        runs: s.runs,
        exit_reasons: s.published_version ? { completed: 280, goal_met: 30, unsubscribed: 11, replied: 5, locked: 2 } : {},
        steps: s.published_version ? ids.map((id) => ({ step_id: id, waiting: id === 'pauza' ? 42 : 0, outcomes: sample[id] ?? {} })) : [],
      }
    }
    if ((m = /^\/v1\/subscribers\/([^/]+)\/sequence-runs$/.exec(path))) {
      c.need('mk:sequences:runs_personal')
      return { items: d.runs.filter((r) => r.subscriber_id === m![1]).map(({ subscriber_id: _s, trigger: _t, current_step_id: _c, step_state: _x, due_at: _d, steps: _st, version_lock: _v, ...brief }) => clone(brief)) }
    }
    if ((m = /^\/v1\/sequence-runs\/([^/]+)$/.exec(path))) {
      c.need('mk:sequences:runs_personal')
      const r = d.runs.find((x) => x.id === m![1])
      if (!r) throw c.problem(404, 'not-found')
      return clone(r)
    }
    return NOT_HANDLED
  }
  if (method === 'POST') {
    if (path === '/v1/sequences') {
      c.need('mk:sequences:write')
      check(body.draft)
      const s = { id: c.id(), name: String(body.name), description: (body.description as string | null) ?? null, status: 'draft' as const, published_version: null, paused_at: null, runs: { active: 0, completed: 0, stopped: 0 }, created_by: c.userId, created_at: c.now(), updated_at: c.now(), version: 1, draft: body.draft as Definition, draft_changed: true }
      d.sequences.unshift(s)
      return clone(s)
    }
    if ((m = /^\/v1\/sequences\/([^/]+)\/(publish|pause|resume|archive)$/.exec(path))) {
      c.need('mk:sequences:publish')
      const s = find(m[1])
      const action = m[2]
      const allowed: Record<string, string[]> = { publish: ['draft', 'active', 'paused'], pause: ['active'], resume: ['paused'], archive: ['draft', 'active', 'paused'] }
      if (!allowed[action!]!.includes(s.status)) throw c.problem(409, 'conflict', undefined, c.fill(c.text('api.sequences.nepovoleny_stav'), { status: s.status }))
      version(s)
      if (action === 'publish') {
        check(s.draft)
        for (const l of walk(s.draft)) if (l.step.kind === 'email' && l.step.template_version === null) l.step.template_version = c.templateVersion(l.step.template_id)
        const v = (s.published_version ?? 0) + 1
        d.versions.push({ sequence_id: s.id, version: v, definition: clone(s.draft), published_at: c.now() })
        s.published_version = v
        s.draft_changed = false
        if (s.status === 'draft') s.status = 'active'
      } else if (action === 'pause') Object.assign(s, { status: 'paused', paused_at: c.now() })
      else if (action === 'resume') Object.assign(s, { status: 'active', paused_at: null })
      else Object.assign(s, { status: 'archived', paused_at: null })
      return clone(s)
    }
    if ((m = /^\/v1\/sequences\/([^/]+)\/enrollments$/.exec(path))) {
      c.need('mk:sequences:enroll')
      const s = find(m[1])
      if (s.status !== 'active') throw c.problem(409, 'conflict', undefined, c.text('api.sequences.zarazeni_not_active'))
      if (d.runs.some((r) => r.sequence_id === s.id && r.subscriber_id === body.subscriber_id && r.status === 'active')) throw c.problem(409, 'conflict', undefined, c.text('api.sequences.zarazeni_already_active'))
      const r: Schemas['SequenceRun'] = { id: c.id(), sequence_id: s.id, sequence_name: s.name, version: s.published_version!, status: 'active', exit_reason: null, entered_at: c.now(), finished_at: null, subscriber_id: String(body.subscriber_id), trigger: 'manual', current_step_id: walk(s.draft)[0]?.step.id ?? null, step_state: 'ready', due_at: c.now(), version_lock: 1, steps: [] }
      d.runs.unshift(r)
      const { subscriber_id: _s, trigger: _t, current_step_id: _c, step_state: _x, due_at: _d, steps: _st, version_lock: _v, ...brief } = r
      return clone(brief)
    }
    if ((m = /^\/v1\/sequence-runs\/([^/]+)\/stop$/.exec(path))) {
      c.need('mk:sequences:enroll')
      const r = d.runs.find((x) => x.id === m![1])
      if (!r) throw c.problem(404, 'not-found')
      if (r.version_lock !== opts.ifMatch) throw c.problem(412, 'precondition-failed')
      if (r.status !== 'active') throw c.problem(409, 'conflict', undefined, c.text('api.sequences.beh_skoncil'))
      Object.assign(r, { status: 'stopped', exit_reason: 'manual', finished_at: c.now(), current_step_id: null, step_state: null, due_at: null, version_lock: r.version_lock + 1 })
      return clone(r)
    }
    return NOT_HANDLED
  }
  if ((m = /^\/v1\/sequences\/([^/]+)$/.exec(path))) {
    c.need('mk:sequences:write')
    const s = find(m[1])
    if (s.status === 'archived') throw c.problem(409, 'conflict', undefined, c.text('api.sequences.archivovana'))
    if (body.draft !== undefined) check(body.draft)
    version(s)
    if (body.name !== undefined) s.name = String(body.name)
    if (body.description !== undefined) s.description = (body.description as string | null) ?? null
    if (body.draft !== undefined) {
      s.draft = body.draft as Definition
      const published = d.versions.find((v) => v.sequence_id === s.id && v.version === s.published_version)
      s.draft_changed = !published || JSON.stringify(published.definition) !== JSON.stringify(s.draft)
    }
    return clone(s)
  }
  return NOT_HANDLED
}
