import { randomUUID } from 'node:crypto'
import type { Selectable } from 'kysely'
import type { OperationHandler, RequestContext } from '../../platform/modules.js'
import type { Database, Db, Tx } from '../../platform/db.js'
import { msg, ProblemError, problems, type FieldError } from '../../platform/problem.js'
import { etag, requireVersion } from '../../platform/http.js'
import { writeAudit } from '../../platform/audit.js'
import type { FeatureReader } from '../../platform/features.js'
import { usersWithRole } from '../../platform/users.js'
import { allowedCurrencies, discountPercent, fromCents, toCents, type Money } from '../../platform/money.js'
import { dealForApproval, type DealForApproval } from '../deals/index.js'
import { deadlineCalendarFor, stageDue } from './deadlines.js'
import type { DealApprovals, GateReason, InvalidationCause } from '../deals/ports.js'
import { managerChain } from '../org/index.js'
import { currentDefinition, definitionVersion } from './definitions.js'
import { audit, event, finished, history, loadVisible, parentVisible, queueMember, save, presentInstance, type Instance, type ProcessCtx } from './instances.js'
import { QUEUE_PERMISSIONS } from './definitions.js'

type RuleRow = Selectable<Database['processes.discount_rules']>
type StepRow = Selectable<Database['processes.approval_steps']>
type Approver = { kind: 'manager_level' | 'role'; manager_level?: number; role?: string }

// ---------- pravidla slev ----------

function toRule(r: RuleRow, ctx: RequestContext) {
  const seesCost = ctx.principal.has('crm:products:cost')
  const hasMargin = r.max_margin_percent !== null
  return {
    id: r.id,
    level: r.level,
    combine: r.combine,
    min_discount_percent: r.min_discount_percent === null ? null : Number(r.min_discount_percent),
    min_discount_amounts: r.min_discount_amounts ?? null,
    // Bez crm:products:cost se maržová podmínka vynechá a nastaví se příznak (ADR-81).
    ...(seesCost ? { max_margin_percent: hasMargin ? Number(r.max_margin_percent) : null } : {}),
    margin_condition_hidden: !seesCost && hasMargin,
    approver: r.approver,
    sla_hours: r.sla_hours,
    active: r.active,
    version: r.version,
    changed_by: r.changed_by ?? null,
    changed_at: r.changed_at ? new Date(r.changed_at).toISOString() : null,
  }
}

async function validateRule(ctx: RequestContext, b: Record<string, any>, existingMargin: string | null): Promise<FieldError[]> {
  const errors: FieldError[] = []
  const margin = 'max_margin_percent' in b ? b.max_margin_percent : existingMargin
  if (b.min_discount_percent == null && b.min_discount_amounts == null && margin == null) {
    errors.push({ field: '(tělo)', message: msg('api.processes.pravidlo_musi_mit_aspon') })
  }
  // Prahy musí pokrýt všechny měny politiky allowed_currencies a smí mít i měny mimo ni, které platí pro obchody
  // v odebrané měně (ADR-77, ADR-181).
  if (b.min_discount_amounts != null) {
    const currencies = (b.min_discount_amounts as Money[]).map((m) => m.currency)
    const allowed = await allowedCurrencies(ctx.policies)
    const missing = allowed.filter((c) => !currencies.includes(c))
    if (new Set(currencies).size !== currencies.length) errors.push({ field: 'min_discount_amounts', message: msg('api.processes.prah_jen_jednou_na_menu') })
    if (missing.length) errors.push({ field: 'min_discount_amounts', message: msg('api.processes.prah_chybi_pro_meny', { currencies: missing }) })
  }
  const a = b.approver as Approver
  if (a.kind === 'manager_level' && !a.manager_level) errors.push({ field: 'approver.manager_level', message: msg('api.processes.povinne_pro_manager_level') })
  if (a.kind === 'role') {
    if (!a.role) errors.push({ field: 'approver.role', message: msg('api.processes.povinne_pro_role') })
    else {
      // Fronta role vyžaduje obě oprávnění práce z fronty (ADR-175).
      for (const p of QUEUE_PERMISSIONS) if (!(await ctx.roleHas(a.role, p))) errors.push({ field: 'approver.role', message: msg('api.processes.role_nema_opravneni_fronty', { p }) })
    }
  }
  return errors
}

function ruleValues(b: Record<string, any>) {
  return {
    level: b.level,
    combine: b.combine ?? 'any',
    min_discount_percent: b.min_discount_percent ?? null,
    min_discount_amounts: b.min_discount_amounts == null ? null : JSON.stringify(b.min_discount_amounts),
    approver: JSON.stringify(b.approver),
    sla_hours: b.sla_hours ?? null,
    active: b.active,
  }
}

async function ruleAudit(ctx: RequestContext, action: string, id: string, fields: string[]) {
  await writeAudit(ctx.db, { actorType: 'user', actorId: ctx.principal.id, action, entityType: 'discount_rule', entityId: id, changedFields: fields, correlationId: ctx.correlationId })
}

export const ruleOperations: Record<string, OperationHandler> = {
  async listDiscountRules(ctx) {
    const rows = await ctx.db.selectFrom('processes.discount_rules').selectAll().orderBy('level').orderBy('id').execute()
    return { status: 200, body: { items: rows.map((r) => toRule(r, ctx)) } }
  },

  async createDiscountRule(ctx) {
    const b = ctx.body
    if ('max_margin_percent' in b && !ctx.principal.has('crm:products:cost')) throw problems.forbidden(['crm:products:cost'])
    const errors = await validateRule(ctx, b, null)
    if (errors.length) throw problems.validation(errors)
    const id = randomUUID()
    const row = await (ctx.db as Tx)
      .insertInto('processes.discount_rules')
      .values({ id, ...ruleValues(b), max_margin_percent: b.max_margin_percent ?? null, version: 1, changed_by: ctx.principal.id, changed_at: new Date() })
      .returningAll()
      .executeTakeFirstOrThrow()
    await ruleAudit(ctx, 'discount_rule.created', id, Object.keys(b))
    return { status: 201, body: toRule(row, ctx), headers: { ETag: etag(1) } }
  },

  async getDiscountRule(ctx) {
    const row = await ctx.db.selectFrom('processes.discount_rules').selectAll().where('id', '=', ctx.params.id).executeTakeFirst()
    if (!row) throw problems.notFound()
    return { status: 200, body: toRule(row, ctx), headers: { ETag: etag(row.version) } }
  },

  async replaceDiscountRule(ctx) {
    const tx = ctx.db as Tx
    const row = await tx.selectFrom('processes.discount_rules').selectAll().where('id', '=', ctx.params.id).forUpdate().executeTakeFirst()
    if (!row) throw problems.notFound()
    requireVersion(ctx.ifMatch, row.version)
    const b = ctx.body
    // Bez crm:products:cost se maržová podmínka nesmí uvést a zůstane beze změny (ADR-81).
    if ('max_margin_percent' in b && !ctx.principal.has('crm:products:cost')) throw problems.forbidden(['crm:products:cost'])
    const errors = await validateRule(ctx, b, row.max_margin_percent)
    if (errors.length) throw problems.validation(errors)
    const version = row.version + 1
    const updated = await tx
      .updateTable('processes.discount_rules')
      .set({ ...ruleValues(b), ...('max_margin_percent' in b ? { max_margin_percent: b.max_margin_percent } : {}), version, updated_at: new Date(), changed_by: ctx.principal.id, changed_at: new Date() })
      .where('id', '=', row.id)
      .returningAll()
      .executeTakeFirstOrThrow()
    await ruleAudit(ctx, 'discount_rule.replaced', row.id, Object.keys(b))
    return { status: 200, body: toRule(updated, ctx), headers: { ETag: etag(version) } }
  },
}

// ---------- vyhodnocení ----------

type Snapshot = { amount: Money; list_amount: Money | null; discount_percent: number; discount_amount: Money; margin_percent: number | null; line_items_hash: null }
// marginRuleActive: vyhodnocení zahrnulo aktivní pravidlo s maržovou podmínkou (pro audit podle ADR-93).
type Evaluation = { requiredLevel: number; levels: Map<number, { approver: Approver; sla_hours: number | null; triggered: string[] }>; snapshot: Snapshot; marginRuleActive: boolean }

function snapshotOf(d: DealForApproval): Snapshot {
  const amount = toCents(d.amount)
  const list = d.listAmount === null ? null : toCents(d.listAmount)
  const discount = list === null ? 0n : list - amount
  return {
    amount: { amount: fromCents(amount), currency: d.currency },
    list_amount: list === null ? null : { amount: fromCents(list), currency: d.currency },
    discount_percent: list === null ? 0 : (discountPercent(list, amount) ?? 0),
    discount_amount: { amount: fromCents(discount), currency: d.currency },
    // Nákupní ceny z ERP zatím nejsou (C4), marži nelze spočítat.
    margin_percent: null,
    line_items_hash: null,
  }
}

const sameSnapshot = (a: Snapshot, b: Snapshot) => JSON.stringify([a.amount, a.list_amount]) === JSON.stringify([b.amount, b.list_amount])

// Výsledná úroveň je nejvyšší úroveň, jejíž pravidlo je splněno (ADR-50). Sleva se měří proti list_amount (ADR-64).
// Pravidla s maržovou podmínkou jsou aktivní jen se zapnutým funkčním flagem margin_rules (ADR-50, ADR-137).
// Maržová podmínka je splněná, když je marže nižší nebo rovna prahu, nebo když marži nelze spočítat (ADR-81).
// Podmínka částky platí jen v měně obchodu (ADR-77). Pravidlo s podmínkou částky bez prahu v měně obchodu (měna přidaná
// do politiky po uložení pravidla) má podmínku splněnou pro každou kladnou slevu, chybějící práh tak schválení neobejde
// stejně jako chybějící nákupní cena (ADR-81, ADR-181). Obchod bez slevy schválení nevyžaduje (ADR-72).
function evaluate(rules: RuleRow[], d: DealForApproval, marginRules: boolean): Evaluation {
  const snapshot = snapshotOf(d)
  const levels: Evaluation['levels'] = new Map()
  const discount = toCents(snapshot.discount_amount.amount)
  let requiredLevel = 0
  let marginRuleActive = false
  for (const r of rules) {
    const hasMargin = r.max_margin_percent !== null
    if (!r.active || (hasMargin && !marginRules)) continue
    if (hasMargin) marginRuleActive = true
    if (!levels.has(r.level)) levels.set(r.level, { approver: r.approver as Approver, sla_hours: r.sla_hours, triggered: [] })
    if (discount <= 0n) continue
    const checks: [string, boolean][] = []
    if (r.min_discount_percent !== null) checks.push(['discount_percent', snapshot.discount_percent >= Number(r.min_discount_percent)])
    if (r.min_discount_amounts !== null) {
      const threshold = (r.min_discount_amounts as Money[]).find((m) => m.currency === d.currency)
      checks.push(['discount_amount', threshold ? discount >= toCents(threshold.amount) : true])
    }
    if (hasMargin) checks.push(['margin', snapshot.margin_percent === null || snapshot.margin_percent <= Number(r.max_margin_percent)])
    if (!checks.length) continue
    const hit = r.combine === 'all' ? checks.every(([, ok]) => ok) : checks.some(([, ok]) => ok)
    if (!hit) continue
    requiredLevel = Math.max(requiredLevel, r.level)
    levels.set(r.level, { approver: r.approver as Approver, sla_hours: r.sla_hours, triggered: checks.filter(([, ok]) => ok).map(([k]) => k) })
  }
  return { requiredLevel, levels, snapshot, marginRuleActive }
}

async function activeRules(db: Db | Tx) {
  return db.selectFrom('processes.discount_rules').selectAll().where('active', '=', true).orderBy('level').execute()
}

// ---------- schvalovatelé ----------

type Resolved = { approver_id: string | null; approver_role: string | null; unassigned: boolean; cause: 'rule' | 'escalated' }

// Schvalovatel se určuje při přidělení úrovně podle hierarchie platné k tomuto dni (ADR-76).
// Nesmí to být vlastník obchodu, žadatel ani schvalovatel jiné úrovně (ADR-86). Nedostupného řeší politika
// approver_unavailable_action ze snapshotu: escalate jde výš v hierarchii, reject_start eskalaci nepovoluje.
async function resolveApprover(ctx: ProcessCtx, approver: Approver, ownerId: string, requesterId: string, excluded: string[], escalate: boolean): Promise<Resolved> {
  const blocked = new Set([ownerId, requesterId, ...excluded])
  const eligible = async (id: string) => {
    if (blocked.has(id)) return false
    const u = await ctx.knownUser(id)
    return !!u?.active && u.permissions.has('crm:processes:write')
  }
  const chain = await managerChain(ctx.db, ownerId, await ctx.policies.today())
  const fromChain = async (start: number): Promise<Resolved | null> => {
    const candidates = escalate ? chain.slice(start) : chain.slice(start, start + 1)
    for (const [i, id] of candidates.entries()) {
      if (await eligible(id)) return { approver_id: id, approver_role: null, unassigned: false, cause: i === 0 && start === (approver.manager_level ?? 1) - 1 ? 'rule' : 'escalated' }
    }
    return null
  }
  if (approver.kind === 'manager_level') {
    return (await fromChain((approver.manager_level ?? 1) - 1)) ?? { approver_id: null, approver_role: null, unassigned: true, cause: 'rule' }
  }
  const holders = (await usersWithRole(ctx.db as Db, approver.role!)).filter((id) => !blocked.has(id))
  if (holders.length && (await roleWorksQueue(ctx, approver.role!))) return { approver_id: null, approver_role: approver.role!, unassigned: false, cause: 'rule' }
  // Fronta bez oprávněného držitele je nedostupná a eskaluje na nadřízené vlastníka (ADR-97).
  if (escalate) {
    const up = await fromChain(0)
    if (up) return { ...up, cause: 'escalated' }
  }
  return { approver_id: null, approver_role: null, unassigned: true, cause: 'rule' }
}

async function steps(db: Db | Tx, processId: string): Promise<StepRow[]> {
  return db.selectFrom('processes.approval_steps').selectAll().where('process_id', '=', processId).orderBy('level').execute()
}

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null)

export async function approvalView(ctx: RequestContext, inst: Instance) {
  const seesCost = ctx.principal.has('crm:products:cost')
  return {
    required_level: inst.required_level,
    snapshot: inst.approval_snapshot,
    steps: (await steps(ctx.db, inst.id)).map((s) => ({
      level: s.level,
      approver_id: s.approver_id,
      approver_role: s.approver_role,
      assignment_cause: s.assignment_cause,
      unassigned: s.unassigned,
      // Bez crm:products:cost vždy null, aby nešlo rozlišit maržovou úroveň (ADR-81).
      triggered_by: seesCost ? s.triggered_by : null,
      assigned_at: iso(s.assigned_at),
      due_at: iso(s.due_at),
      decision: s.decision,
      decided_by: s.decided_by,
      decided_at: iso(s.decided_at),
      comment: s.comment,
    })),
  }
}

async function assignStep(ctx: ProcessCtx, inst: Instance, step: StepRow, r: Resolved, cause: string): Promise<Instance> {
  const tx = ctx.db as Tx
  // Lhůta úrovně podle základu a kalendáře ze snapshotu podprocesu v pásmu schvalovatele (ADR-178).
  const due = await stageDue(tx, inst, step.sla_hours, r.approver_id)
  await tx
    .updateTable('processes.approval_steps')
    .set({ decision: 'pending', approver_id: r.approver_id, approver_role: r.approver_role, unassigned: r.unassigned, assignment_cause: cause, assigned_at: new Date(), due_at: due })
    .where('process_id', '=', inst.id)
    .where('level', '=', step.level)
    .execute()
  const updated = await save(ctx, inst, { assignee_id: r.approver_id, assignee_role: r.approver_role, unassigned: r.unassigned, due_at: due })
  await history(ctx, inst.id, { change_type: 'assigned', level: step.level, assignee_id: r.approver_id, assignment_cause: cause })
  await event(ctx, updated, 'discount_approval.step_assigned', {
    process_id: inst.id,
    deal_id: inst.parent_id,
    level: step.level,
    approver_id: r.approver_id,
    approver_role: r.approver_role,
    unassigned: r.unassigned,
    cause,
    due_at: iso(due),
  })
  return updated
}

// Schvalovatel aktuální úrovně, u fronty role její oprávněný držitel mimo vlastníka, žadatele a schvalovatele jiných úrovní.
function canDecide(ctx: RequestContext, inst: Instance, step: StepRow, all: StepRow[], ownerId: string): boolean {
  if (step.unassigned) return false
  const me = ctx.principal.id
  if (me === ownerId || me === inst.requested_by) return false
  if (all.some((s) => s.level !== step.level && (s.approver_id === me || s.decided_by === me))) return false
  if (step.approver_id) return step.approver_id === me
  return queueMember(ctx.principal, step.approver_role)
}

// Role má obě oprávnění práce z fronty (ADR-175).
async function roleWorksQueue(ctx: ProcessCtx, role: string): Promise<boolean> {
  for (const p of QUEUE_PERMISSIONS) if (!(await ctx.roleHas(role, p))) return false
  return true
}

// ---------- spuštění, rozhodnutí, přeřazení ----------

export async function startApproval(ctx: RequestContext, b: { parent_type: string; parent_id: string }) {
  const tx = ctx.db as Tx
  if (b.parent_type !== 'deal') throw problems.validation([{ field: 'parent_type', message: msg('api.processes.schvaleni_slevy_jen_na') }])
  const deal = await dealForApproval(tx, b.parent_id)
  if (!deal || !(await parentVisible(ctx, { ownerId: deal.ownerId }))) {
    throw problems.validation([{ field: 'parent_id', message: msg('api.processes.obchod_neexistuje') }])
  }
  if (!deal.open) throw problems.conflict(msg('api.processes.obchod_je_uzavreny'))
  const rules = await activeRules(tx)
  const ev = evaluate(rules, deal, await ctx.features.featureEnabled('margin_rules'))
  // Každé vyhodnocení pravidel se audituje, i když schválení není potřeba (ADR-93).
  await writeAudit(tx, { actorType: 'user', actorId: ctx.principal.id, action: 'discount_rules.evaluated', entityType: 'deal', entityId: deal.id, changedFields: [], reason: `required_level=${ev.requiredLevel}`, correlationId: ctx.correlationId })
  // Odpověď bez výjimky, aby transakce s auditem vyhodnocení doběhla. Výjimka by audit vrátila rollbackem (ADR-93).
  if (ev.requiredLevel === 0) return { status: 422, body: new ProblemError(422, 'approval-not-required', msg('api.processes.brana_discount_approval_je')) }
  const def = (await currentDefinition(tx, 'discount_approval'))!
  const snapshot: Record<string, unknown> = {}
  for (const key of ctx.snapshotPolicies('discount_approval')) snapshot[key] = await ctx.policies.get(key)
  const escalate = snapshot.approver_unavailable_action === 'escalate'
  // reject_start odmítne spuštění, pokud některou úroveň nelze obsadit už teď (ADR-76).
  if (!escalate) {
    const taken: string[] = []
    for (let level = 1; level <= ev.requiredLevel; level++) {
      const lv = ev.levels.get(level)
      const r = lv ? await resolveApprover(ctx, lv.approver, deal.ownerId, ctx.principal.id, taken, false) : null
      if (!r || r.unassigned) throw problems.validation([{ field: 'parent_id', message: msg('api.processes.uroven_nema_dostupneho_schvalovatele', { level }) }])
      if (r.approver_id) taken.push(r.approver_id)
    }
  }
  // Kalendář lhůt subjektu obchodu pro lhůty úrovní schválení (ADR-178).
  const deadlineCalendar = await deadlineCalendarFor(tx, snapshot, deal.legalEntityId)
  const id = randomUUID()
  const first = def.stages[0]!
  let inst = await tx
    .insertInto('processes.instances')
    .values({
      id,
      definition_id: def.definitionId,
      definition_version: def.version,
      type: 'discount_approval',
      parent_type: 'deal',
      parent_id: deal.id,
      transferred_from_lead_id: null,
      subject_attachment_id: null,
      policy_snapshot: JSON.stringify(snapshot),
      deadline_calendar: deadlineCalendar ? JSON.stringify(deadlineCalendar) : null,
      stage_id: first.id,
      status: 'active',
      assignee_id: null,
      assignee_role: null,
      unassigned: false,
      requested_by: ctx.principal.id,
      due_at: null,
      finished_at: null,
      version: 1,
      approval_snapshot: JSON.stringify(ev.snapshot),
      approval_rules: JSON.stringify(Object.fromEntries(ev.levels)),
      required_level: ev.requiredLevel,
    })
    .returningAll()
    .executeTakeFirstOrThrow()
    .catch((e) => {
      if (e?.code === '23505') throw problems.conflict(msg('api.processes.schvaleni_slevy_uz_na'))
      throw e
    })
  for (let level = 1; level <= ev.requiredLevel; level++) {
    const lv = ev.levels.get(level)
    await tx
      .insertInto('processes.approval_steps')
      .values({
        process_id: id,
        level,
        approver_kind: lv?.approver.kind ?? 'manager_level',
        manager_level: lv?.approver.manager_level ?? null,
        approver_role: null,
        approver_id: null,
        assignment_cause: null,
        unassigned: !lv,
        triggered_by: lv?.triggered ?? [],
        sla_hours: lv?.sla_hours ?? null,
        assigned_at: null,
        due_at: null,
        decision: 'waiting',
        decided_by: null,
        decided_at: null,
        comment: null,
      })
      .execute()
  }
  await history(ctx, id, { change_type: 'started', to_stage_id: first.id })
  await event(ctx, inst, 'process.started', { process_id: id, process_type: 'discount_approval', parent_type: 'deal', parent_id: deal.id, definition_id: def.definitionId, definition_version: def.version })
  const step1 = (await steps(tx, id))[0]!
  const lv1 = ev.levels.get(1)
  const r = lv1 ? await resolveApprover(ctx, lv1.approver, deal.ownerId, ctx.principal.id, [], escalate) : { approver_id: null, approver_role: null, unassigned: true, cause: 'rule' as const }
  inst = await assignStep(ctx, inst, step1, r, r.cause)
  await audit(ctx, 'process.started', id)
  return { status: 201, body: { ...(await presentInstance(ctx, inst)), approval: await approvalView(ctx, inst) }, headers: { ETag: etag(inst.version) } }
}

async function invalidateInstance(ctx: RequestContext, inst: Instance, cause: string) {
  const updated = await save(ctx, inst, { status: 'invalidated', finished_at: inst.finished_at ?? new Date(), due_at: null })
  await history(ctx, inst.id, { change_type: 'invalidated', comment: cause })
  await event(ctx, updated, 'discount_approval.invalidated', { process_id: inst.id, deal_id: inst.parent_id, cause })
  if (inst.status === 'active') await finished(ctx, updated, 'invalidated')
}

export const approvalOperations: Record<string, OperationHandler> = {
  async decideApproval(ctx) {
    const { inst } = await loadVisible(ctx, ctx.params.id, true, true)
    requireVersion(ctx.ifMatch, inst.version)
    if (inst.type !== 'discount_approval') throw problems.invalidTransition(msg('api.processes.rozhodnuti_je_jen_pro'))
    if (inst.status !== 'active') throw problems.invalidTransition(msg('api.processes.schvaleni_je_ukoncene'))
    const deal = (await dealForApproval(ctx.db, inst.parent_id))!
    const all = await steps(ctx.db, inst.id)
    const step = all.find((s) => s.decision === 'pending')!
    if (!canDecide(ctx, inst, step, all, deal.ownerId)) throw problems.notAllowed(msg('api.processes.only_current_approver'))
    const b = ctx.body
    if (b.decision === 'reject' && !b.comment) throw problems.validation([{ field: 'comment', message: msg('api.processes.povinne_pro_reject') }])
    // Obchod se od žádosti nesmí změnit, jinak se schválení zneplatní (ADR-50, ADR-65).
    if (!sameSnapshot(inst.approval_snapshot as Snapshot, snapshotOf(deal))) {
      await invalidateInstance(ctx, inst, 'gate_check')
      throw problems.invalidTransition(msg('api.processes.obchod_se_od_zadosti'))
    }
    const decision = b.decision === 'approve' ? 'approved' : 'rejected'
    await (ctx.db as Tx)
      .updateTable('processes.approval_steps')
      .set({ decision, decided_by: ctx.principal.id, decided_at: new Date(), comment: b.comment ?? null, approver_id: step.approver_id ?? ctx.principal.id })
      .where('process_id', '=', inst.id)
      .where('level', '=', step.level)
      .execute()
    await history(ctx, inst.id, { change_type: 'decision', level: step.level, decision, comment: b.comment ?? null })
    let updated = await save(ctx, inst, {})
    await event(ctx, updated, 'discount_approval.step_decided', { process_id: inst.id, deal_id: inst.parent_id, level: step.level, decision })
    if (decision === 'rejected') {
      updated = await save(ctx, updated, { status: 'rejected', finished_at: new Date(), due_at: null, assignee_id: null, assignee_role: null })
      await finished(ctx, updated, 'rejected')
    } else {
      const next = all.find((s) => s.level === step.level + 1)
      if (next) {
        const rules = (inst.approval_rules ?? {}) as Record<string, { approver: Approver }>
        const escalate = (inst.policy_snapshot as Record<string, unknown>).approver_unavailable_action === 'escalate'
        const taken = [...all.map((s) => s.approver_id).filter((x): x is string => !!x), ctx.principal.id]
        const lv = rules[String(next.level)]
        const r = lv ? await resolveApprover(ctx, lv.approver, deal.ownerId, inst.requested_by, taken, escalate) : { approver_id: null, approver_role: null, unassigned: true, cause: 'rule' as const }
        updated = await assignStep(ctx, updated, next, r, r.cause)
      } else {
        const def = await definitionVersion(ctx.db, inst.definition_id, inst.definition_version, 'discount_approval')
        const final = def.stages.at(-1)!
        updated = await save(ctx, updated, { status: 'approved', stage_id: final.id, finished_at: new Date(), due_at: null, assignee_id: null, assignee_role: null })
        await history(ctx, inst.id, { change_type: 'completed', to_stage_id: final.id })
        await finished(ctx, updated, 'approved')
      }
    }
    await audit(ctx, 'discount_approval.decided', inst.id, b.comment ?? null)
    return { status: 200, body: { ...(await presentInstance(ctx, updated)), approval: await approvalView(ctx, updated) }, headers: { ETag: etag(updated.version) } }
  },
}

// Přeřazení schvalovatele aktuální úrovně (ADR-86). U manager_level jen nadřízený vlastníka na stejné nebo vyšší úrovni,
// u fronty role jen držitel role. Nikdy vlastník, žadatel ani schvalovatel jiné úrovně.
export async function reassignApprover(ctx: RequestContext, inst: Instance, assigneeId: string, reason: string) {
  const deal = (await dealForApproval(ctx.db, inst.parent_id))!
  const all = await steps(ctx.db, inst.id)
  const step = all.find((s) => s.decision === 'pending')!
  const blocked = new Set([deal.ownerId, inst.requested_by, ...all.filter((s) => s.level !== step.level).flatMap((s) => [s.approver_id, s.decided_by])])
  const u = await ctx.knownUser(assigneeId)
  let allowed = !blocked.has(assigneeId) && !!u?.active && u.permissions.has('crm:processes:write')
  if (allowed && step.approver_kind === 'manager_level') {
    const chain = await managerChain(ctx.db, deal.ownerId, await ctx.policies.today())
    allowed = chain.indexOf(assigneeId) >= (step.manager_level ?? 1) - 1
  }
  if (allowed && step.approver_kind === 'role') {
    const rules = (inst.approval_rules ?? {}) as Record<string, { approver: Approver }>
    const role = rules[String(step.level)]?.approver.role
    allowed = (!!role && u?.roles.includes(role as never)) || (await managerChain(ctx.db, deal.ownerId, await ctx.policies.today())).includes(assigneeId)
  }
  if (!allowed) throw problems.validation([{ field: 'assignee_id', message: msg('api.processes.schvalovatel_nesplnuje_pravidla_prerazeni') }])
  const updated = await assignStep(ctx, inst, step, { approver_id: assigneeId, approver_role: null, unassigned: false, cause: 'rule' }, 'reassigned')
  await audit(ctx, 'discount_approval.reassigned', inst.id, reason)
  return { status: 200, body: { ...(await presentInstance(ctx, updated)), approval: await approvalView(ctx, updated) }, headers: { ETag: etag(updated.version) } }
}

// ---------- brána a háčky obchodu ----------

async function approvalsOf(ctx: RequestContext, dealId: string, statuses: string[]) {
  return (ctx.db as Tx).selectFrom('processes.instances').selectAll().where('parent_type', '=', 'deal').where('parent_id', '=', dealId).where('type', '=', 'discount_approval').where('status', 'in', statuses).forUpdate().execute()
}

// Brána schválení slevy (ADR-65, ADR-72): splněná, pokud obchod schválení nevyžaduje, nebo existuje schválení
// se snapshotem shodným s aktuálním obchodem. Čtení i přechod používají stejné vyhodnocení (ADR-119).
type DiscountGateState = { satisfied: boolean; reason: GateReason; process_id: string | null; mismatched: Instance[] }

// marginRules je hodnota flagu margin_rules. Čtení i přechod ji berou ze stejné čtečky flagů (ADR-119, ADR-137).
async function discountGateState(db: Db | Tx, dealId: string, approved: Instance[], active: Instance[], marginRules: boolean): Promise<DiscountGateState & { ev: Evaluation }> {
  const deal = (await dealForApproval(db, dealId))!
  const ev = evaluate(await activeRules(db), deal, marginRules)
  if (ev.requiredLevel === 0) return { satisfied: true, reason: 'not_required', process_id: null, mismatched: [], ev }
  const matching = approved.find((i) => sameSnapshot(i.approval_snapshot as Snapshot, ev.snapshot))
  if (matching) return { satisfied: true, reason: 'satisfied', process_id: matching.id, mismatched: [], ev }
  const mismatched = approved.filter((i) => !sameSnapshot(i.approval_snapshot as Snapshot, ev.snapshot))
  if (active[0]) return { satisfied: false, reason: 'in_progress', process_id: active[0].id, mismatched, ev }
  if (mismatched[0]) return { satisfied: false, reason: 'approval_mismatch', process_id: mismatched[0].id, mismatched, ev }
  return { satisfied: false, reason: 'missing', process_id: null, mismatched, ev }
}

// Přechod fáze: neshodné schválení bránu nesplní a zneplatní se (ADR-65).
// Vyhodnocení s aktivním pravidlem s marží se audituje, když uživatel nemá crm:products:cost (ADR-93).
export const discountGate = async (ctx: RequestContext, dealId: string): Promise<boolean> => {
  const state = await discountGateState(ctx.db, dealId, await approvalsOf(ctx, dealId, ['approved']), [], await ctx.features.featureEnabled('margin_rules'))
  if (state.ev.marginRuleActive && !ctx.principal.has('crm:products:cost')) {
    await writeAudit(ctx.db, { actorType: 'user', actorId: ctx.principal.id, action: 'discount_rules.evaluated', entityType: 'deal', entityId: dealId, changedFields: [], reason: `required_level=${state.ev.requiredLevel}`, correlationId: ctx.correlationId })
  }
  if (state.satisfied) return true
  for (const inst of state.mismatched) await invalidateInstance(ctx, inst, 'gate_check')
  return false
}

// Čtení pro pruh fází bez zámků a bez zneplatnění (ADR-119).
export async function discountGateStatus(db: Db | Tx, features: FeatureReader, dealId: string): Promise<Omit<DiscountGateState, 'mismatched'>> {
  const all = await db.selectFrom('processes.instances').selectAll().where('parent_type', '=', 'deal').where('parent_id', '=', dealId).where('type', '=', 'discount_approval').where('status', 'in', ['approved', 'active']).execute()
  const { mismatched: _m, ev: _e, ...state } = await discountGateState(db, dealId, all.filter((i) => i.status === 'approved'), all.filter((i) => i.status === 'active'), await features.featureEnabled('margin_rules'))
  return state
}

export const dealApprovals: DealApprovals = {
  async hasActive(ctx, dealId) {
    return (await approvalsOf(ctx, dealId, ['active'])).length > 0
  },
  async invalidate(ctx, dealId, cause: InvalidationCause) {
    const deal = (await dealForApproval(ctx.db, dealId))!
    let any = false
    for (const inst of await approvalsOf(ctx, dealId, ['active', 'approved'])) {
      if (sameSnapshot(inst.approval_snapshot as Snapshot, snapshotOf(deal))) continue
      await invalidateInstance(ctx, inst, cause)
      any = true
    }
    return any
  },
  async ownerChanged(ctx, dealId, newOwnerId) {
    let invalidated = false
    for (const inst of await approvalsOf(ctx, dealId, ['active', 'approved'])) {
      const all = await steps(ctx.db, inst.id)
      // Nový vlastník rozhodl některou úroveň, schválení se zneplatní (ADR-97).
      if (all.some((s) => s.decided_by === newOwnerId || (s.decision === 'approved' && s.approver_id === newOwnerId))) {
        await invalidateInstance(ctx, inst, 'owner_changed')
        invalidated = true
        continue
      }
      if (inst.status !== 'active') continue
      const pending = all.find((s) => s.decision === 'pending')!
      const rules = (inst.approval_rules ?? {}) as Record<string, { approver: Approver }>
      const lv = rules[String(pending.level)]
      const escalate = (inst.policy_snapshot as Record<string, unknown>).approver_unavailable_action === 'escalate'
      const taken = all.filter((s) => s.level !== pending.level).map((s) => s.decided_by).filter((x): x is string => !!x)
      const r = lv ? await resolveApprover(ctx, lv.approver, newOwnerId, inst.requested_by, taken, escalate) : { approver_id: null, approver_role: null, unassigned: true, cause: 'rule' as const }
      await assignStep(ctx, inst, pending, r, 'owner_changed')
    }
    // Řešitel předprodeje nebo právní kontroly, který se stal vlastníkem, přestává být řešitelem (ADR-97).
    const others = await (ctx.db as Tx).selectFrom('processes.instances').selectAll().where('parent_type', '=', 'deal').where('parent_id', '=', dealId).where('status', '=', 'active').where('assignee_id', '=', newOwnerId).where('type', '!=', 'discount_approval').forUpdate().execute()
    for (const inst of others) {
      const updated = await save(ctx, inst, { assignee_id: null, unassigned: true })
      await history(ctx, inst.id, { change_type: 'assigned', assignee_id: null, assignment_cause: 'owner_changed' })
      await event(ctx, updated, 'process.assignee_changed', { process_id: inst.id, process_type: inst.type, from_assignee_id: newOwnerId, to_assignee_id: null, unassigned: true, cause: 'owner_changed' })
    }
    return invalidated
  },
}


// Čekající úrovně schválení neaktivního uživatele se přeřadí eskalací podle ADR-76 s auditem (ADR-138, ADR-150).
// Schvalovatel se určí znovu podle pravidla úrovně a approver_unavailable_action ze snapshotu: escalate přidělí dalšímu
// dostupnému nadřízenému, reject_start nechá úroveň unassigned bez eskalace (ADR-86). Fronta role se přeřadí, jen když
// v ní po deaktivaci nezbude oprávněný držitel (ADR-97). Úroveň unassigned čeká na přeřazení přes /assignee.
export async function reassignInactiveApprovals(ctx: ProcessCtx, userId: string, roles: string[]): Promise<number> {
  const tx = ctx.db as Tx
  const candidates = await tx
    .selectFrom('processes.approval_steps as s')
    .innerJoin('processes.instances as i', 'i.id', 's.process_id')
    .select('i.id')
    .where('i.type', '=', 'discount_approval')
    .where('i.status', '=', 'active')
    .where('s.decision', '=', 'pending')
    .where('s.unassigned', '=', false)
    .where((eb) => eb.or([eb('s.approver_id', '=', userId), ...(roles.length ? [eb.and([eb('s.approver_id', 'is', null), eb('s.approver_role', 'in', roles)])] : [])]))
    .orderBy('i.id')
    .execute()
  let changed = 0
  for (const { id } of candidates) {
    const inst = await tx.selectFrom('processes.instances').selectAll().where('id', '=', id).forUpdate().executeTakeFirstOrThrow()
    if (inst.status !== 'active') continue
    const all = await steps(tx, inst.id)
    const pending = all.find((s) => s.decision === 'pending')
    if (!pending || pending.unassigned) continue
    const deal = (await dealForApproval(tx, inst.parent_id))!
    const rules = (inst.approval_rules ?? {}) as Record<string, { approver: Approver }>
    const lv = rules[String(pending.level)]
    const escalate = (inst.policy_snapshot as Record<string, unknown>).approver_unavailable_action === 'escalate'
    const taken = all.filter((s) => s.level !== pending.level).flatMap((s) => [s.approver_id, s.decided_by]).filter((x): x is string => !!x)
    const r: Resolved = lv ? await resolveApprover(ctx, lv.approver, deal.ownerId, inst.requested_by, taken, escalate) : { approver_id: null, approver_role: null, unassigned: true, cause: 'rule' }
    // Fronta role, ve které zůstal oprávněný držitel, se nemění.
    if (!pending.approver_id && !r.unassigned && r.approver_role === pending.approver_role) continue
    await assignStep(ctx, inst, pending, r, 'assignee_inactive')
    await audit(ctx, 'discount_approval.reassigned', inst.id, `assignee_inactive ${r.unassigned ? 'unassigned' : r.cause}`)
    changed++
  }
  return changed
}
