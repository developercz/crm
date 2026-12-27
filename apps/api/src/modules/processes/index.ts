import { implement, replayById, type ModuleDefinition, type PortResolver, type RequestContext, type ScopeExceptionProvider } from '../../platform/modules.js'
import type { Job } from '../../platform/scheduler.js'
import type { Db, Tx } from '../../platform/db.js'
import { clearAuditReasons } from '../../platform/audit.js'
import type { Handler } from '../../platform/events.js'
import { knownUser } from '../../platform/users.js'
import { sql } from 'kysely'
import { approvalsPort, gateEvaluatorPort, gateStatusPort, type GateEvaluator, type GateStatusReader } from '../deals/ports.js'
import { leadProcessesPort, type LeadProcesses } from '../leads/ports.js'
import { erasureDealIds } from '../leads/index.js'
import { processesConfigKinds } from './config.js'
import { definitionOperations, QUEUE_PERMISSIONS, type SignatureAvailability } from './definitions.js'
import { allProcessPorts } from './ports.js'
import { ERASED_REASON, cancelErased, cancelInstance, instanceOperations, reassignInactiveAssignee, toInstance, type Instance, type ProcessCtx } from './instances.js'
import { approvalOperations, dealApprovals, discountGate, discountGateStatus, reassignInactiveApprovals, ruleOperations } from './discounts.js'

// Brány obchodu (ADR-49, ADR-72). Předprodej a právní kontrola jsou splněné podprocesem na obchodu
// s požadovaným výsledkem, včetně podprocesu přeneseného z leadu (ADR-73). Schválení slevy je splněné,
// když ho obchod podle pravidel slev nevyžaduje, nebo má platné schválení se shodným snapshotem (ADR-65).
const processGates: GateEvaluator = async (ctx, deal, gates) => {
  const unmet = []
  for (const g of gates) {
    if (g.process_type === 'discount_approval') {
      if (!(await discountGate(ctx, deal.id))) unmet.push(g)
      continue
    }
    const hit = await ctx.db
      .selectFrom('processes.instances')
      .select('id')
      .where('parent_type', '=', 'deal')
      .where('parent_id', '=', deal.id)
      .where('type', '=', g.process_type)
      .where('status', '=', g.required_outcome)
      .executeTakeFirst()
    if (!hit) unmet.push(g)
  }
  return unmet
}

// Stav bran pro pruh fází bez vedlejších účinků (ADR-119). Pravidlo splnění je stejné jako v processGates.
const processGateStatus: GateStatusReader = async (db, features, dealId, gates) => {
  const out = []
  for (const g of gates) {
    if (g.process_type === 'discount_approval') {
      out.push({ ...g, ...(await discountGateStatus(db, features, dealId)) })
      continue
    }
    const rows = await db.selectFrom('processes.instances').select(['id', 'status']).where('parent_type', '=', 'deal').where('parent_id', '=', dealId).where('type', '=', g.process_type).where('status', 'in', [g.required_outcome, 'active']).execute()
    const done = rows.find((r) => r.status === g.required_outcome)
    const running = rows.find((r) => r.status === 'active')
    out.push(
      done
        ? { ...g, satisfied: true, reason: 'satisfied' as const, process_id: done.id }
        : running
          ? { ...g, satisfied: false, reason: 'in_progress' as const, process_id: running.id }
          : { ...g, satisfied: false, reason: 'missing' as const, process_id: null },
    )
  }
  return out
}

async function event(ctx: RequestContext, i: Instance, data: Record<string, unknown>) {
  await ctx.events.write(ctx.db as Tx, {
    type: 'process.transferred',
    aggregateType: 'process',
    aggregateId: i.id,
    aggregateVersion: i.version,
    actor: { type: 'user', id: ctx.principal.id },
    correlationId: ctx.correlationId,
    data,
  })
}

// Podprocesy leadu při konverzi v téže transakci (ADR-66, ADR-73).
const leadProcesses: LeadProcesses = {
  async active(ctx, leadId) {
    const rows = await ctx.db.selectFrom('processes.instances').select('id').where('parent_type', '=', 'lead').where('parent_id', '=', leadId).where('status', '=', 'active').execute()
    return rows.map((r) => r.id)
  },
  async transfer(ctx, leadId, dealId) {
    const tx = ctx.db as Tx
    const all = await tx.selectFrom('processes.instances').selectAll().where('parent_type', '=', 'lead').where('parent_id', '=', leadId).forUpdate().execute()
    for (const i of all) {
      const moved = await tx
        .updateTable('processes.instances')
        .set({ parent_type: 'deal', parent_id: dealId, transferred_from_lead_id: leadId, version: i.version + 1 })
        .where('id', '=', i.id)
        .returningAll()
        .executeTakeFirstOrThrow()
      await tx
        .insertInto('processes.history')
        .values({ process_id: i.id, actor_id: ctx.principal.id, change_type: 'transferred', from_parent: JSON.stringify({ parent_type: 'lead', parent_id: leadId }) } as never)
        .execute()
      await event(ctx, moved, { process_id: i.id, process_type: i.type, from_lead_id: leadId, to_deal_id: dealId, status: moved.status })
    }
    return all.map((i) => i.id)
  },
  async cancelActive(ctx, leadId, reason) {
    const tx = ctx.db as Tx
    const active = await tx.selectFrom('processes.instances').selectAll().where('parent_type', '=', 'lead').where('parent_id', '=', leadId).where('status', '=', 'active').forUpdate().execute()
    for (const i of active) await cancelInstance(ctx, i, reason)
    return active.map((i) => i.id)
  },
}

// Výjimka rozsahu dat pro přiděleného řešitele a frontu role po dobu přidělení (ADR-92, ADR-99). Člen fronty musí mít
// citlivé crm:processes:queue, protože výjimka otevírá rodiče a přílohy všech podprocesů ve frontě (ADR-175).
const scopeExceptions: ScopeExceptionProvider = async (db: Db | Tx, principal, entityType, id) => {
  let q = db.selectFrom('processes.instances').select('id').where('status', '=', 'active').where('unassigned', '=', false)
  if (entityType === 'process') q = q.where('id', '=', id)
  else if (entityType === 'attachment') q = q.where('subject_attachment_id', '=', id)
  else if (entityType === 'deal' || entityType === 'lead') q = q.where('parent_type', '=', entityType).where('parent_id', '=', id)
  else return false
  q = q.where((eb) =>
    principal.roles.length && QUEUE_PERMISSIONS.every((p) => principal.has(p))
      ? eb.or([eb('assignee_id', '=', principal.id), eb.and([eb('assignee_id', 'is', null), eb('assignee_role', 'in', principal.roles)])])
      : eb('assignee_id', '=', principal.id),
  )
  return !!(await q.executeTakeFirst())
}

// Uplynutí lhůty fáze nebo úrovně schválení (ADR-65, ADR-93). Upozornění podle process_sla_breach_action
// ze snapshotu, zatím jen notify, tedy událost process.sla_breached pro modul upozornění.
const slaJob: Job = {
  name: 'processes.sla',
  intervalSeconds: 60,
  async run(job) {
    const due = await job.tx
      .selectFrom('processes.instances')
      .selectAll()
      .where('status', '=', 'active')
      .where('sla_breached_at', 'is', null)
      .where('due_at', '<', new Date())
      .forUpdate()
      .skipLocked()
      .execute()
    for (const i of due) {
      const pending = i.type === 'discount_approval'
        ? await job.tx.selectFrom('processes.approval_steps').select('level').where('process_id', '=', i.id).where('decision', '=', 'pending').executeTakeFirst()
        : undefined
      const version = i.version + 1
      await job.tx.updateTable('processes.instances').set({ sla_breached_at: new Date(), version }).where('id', '=', i.id).execute()
      await job.tx.insertInto('processes.history').values({ process_id: i.id, actor_id: null, change_type: 'sla_breached', from_stage_id: i.stage_id, level: pending?.level ?? null } as never).execute()
      await job.event({
        type: 'process.sla_breached',
        aggregateType: 'process',
        aggregateId: i.id,
        aggregateVersion: version,
        data: { process_id: i.id, process_type: i.type, stage_id: i.stage_id, level: pending?.level ?? null, due_at: new Date(i.due_at!).toISOString() },
      })
    }
    return due.length
  },
}

// Uživatel neaktivní podle Keycloaku nemůže být řešitelem ani schvalovatelem (ADR-138). Jeho přidělené kroky schválení
// a podprocesů se přeřadí eskalací podle ADR-76 s auditem (ADR-150). Běží jako systém v jedné transakci, takže opakované
// doručení po chybě začne znovu a po úspěchu už nic nenajde. Uživatel mezitím znovu povolený se nepřeřazuje.
const inactiveUser: Handler = {
  name: 'processes.inactive_user',
  types: ['user.status_changed'],
  async handle(e, tools) {
    const d = e.data as { user_id: string; active: boolean }
    if (d.active) return
    await tools.db.transaction().execute(async (tx) => {
      const user = await knownUser(tx, tools.holders, d.user_id)
      if (!user || user.active) return
      const ctx: ProcessCtx = {
        db: tx,
        events: tools.events,
        policies: tools.policies,
        correlationId: e.correlation_id,
        causationId: e.event_id,
        principal: { id: null },
        knownUser: (id) => knownUser(tx, tools.holders, id),
        roleHas: (role, permission) => tools.holders.roleHas(role, permission),
      }
      await reassignInactiveApprovals(ctx, user.id, user.roles)
      await reassignInactiveAssignee(ctx, user.id, user.roles)
    })
  },
}

// signatureAvailable je true jen se zapnutým konektorem DocuSign v konfiguraci nasazení (ADR-144). Bez něj nejde uložit
// definici s fází signature a spustit právní kontrolu podle ní. Definice bez fáze signature funguje vždy.
export function createProcessesModule(ports: PortResolver, { signatureAvailable }: SignatureAvailability): ModuleDefinition {
  const definitions = definitionOperations({ signatureAvailable })
  return {
    // Definice podprocesů a pravidla slev v balíčku konfigurace (ADR-211).
    configKinds: processesConfigKinds({ ...definitions, ...ruleOperations }),
    id: 'processes',
    category: 'domain',
    dependsOn: ['platform', 'org', 'settings', 'core', 'leads', 'deals'],
    migrations: 'processes',
    ports: allProcessPorts,
    eventHandlers: [inactiveUser],
    implements: [implement(gateEvaluatorPort, processGates), implement(gateStatusPort, processGateStatus), implement(approvalsPort, dealApprovals), implement(leadProcessesPort, leadProcesses)],
    // Komentáře v historii mohou obsahovat osobní údaje, anonymizují se ve fázi před vlastníkem subjektu (ADR-89, ADR-98).
    personalData: true,
    erasurePhase: 3,
    // Klasifikace sloupců pro anonymizaci kopie databáze v sandboxu (ADR-213).
    anonymization: {
      personal: {
        'processes.approval_steps.comment': 'text',
        'processes.history.comment': 'text',
      },
      safe: [
        'processes.approval_steps.approver_kind',
        'processes.approval_steps.approver_role',
        'processes.approval_steps.assignment_cause',
        'processes.approval_steps.decision',
        'processes.approval_steps.triggered_by',
        'processes.definition_versions.attachable_to',
        'processes.definition_versions.name',
        'processes.definition_versions.resolver_roles',
        'processes.definition_versions.stages',
        'processes.definitions.attachable_to',
        'processes.definitions.name',
        'processes.definitions.name_translations',
        'processes.definitions.resolver_roles',
        'processes.definitions.stages',
        'processes.definitions.type',
        'processes.discount_rules.approver',
        'processes.discount_rules.combine',
        'processes.discount_rules.config_key',
        'processes.discount_rules.min_discount_amounts',
        'processes.history.assignment_cause',
        'processes.history.change_type',
        'processes.history.decision',
        'processes.history.envelope_status',
        'processes.history.from_parent',
        'processes.instances.approval_rules',
        'processes.instances.approval_snapshot',
        'processes.instances.assignee_role',
        'processes.instances.deadline_calendar',
        'processes.instances.parent_type',
        'processes.instances.policy_snapshot',
        'processes.instances.status',
        'processes.instances.type',
      ],
    },
    // Komentáře u procesů zahrnutého leadu, procesů přenesených z něj konverzí a procesů s from_parent zahrnutého leadu (ADR-89, ADR-98).
    // Patří sem i podprocesy obchodů zasažených výmazem: obchodu s hlavním kontaktem z výmazu a obchodu z konverze,
    // včetně podprocesů založených až po konverzi (ADR-98, ADR-128).
    // Aktivní podprocesy zahrnutých leadů se nejdřív zruší s důvodem erased (ADR-171). Podprocesy obchodů běží dál,
    // obchod subjektem výmazu není a výmaz u něj jen vyprázdní volný text.
    async erase(tx, scope) {
      const cancelled = await cancelErased(tx, scope.leadIds, scope.requestId)
      const dealIds = await erasureDealIds(tx, scope)
      if (!scope.leadIds.length && !dealIds.length) return { process_history: 0, approval_steps: 0, processes_cancelled: 0 }
      const leadIds = scope.leadIds
      const ids = (
        await tx
          .selectFrom('processes.instances')
          .select('id')
          .where((eb) =>
            eb.or([
              ...(leadIds.length
                ? [
                    eb.and([eb('parent_type', '=', 'lead'), eb('parent_id', 'in', leadIds)]),
                    eb('transferred_from_lead_id', 'in', leadIds),
                    eb('id', 'in', eb.selectFrom('processes.history').select('process_id').where(sql<string>`from_parent->>'parent_id'`, 'in', leadIds)),
                  ]
                : []),
              ...(dealIds.length ? [eb.and([eb('parent_type', '=', 'deal'), eb('parent_id', 'in', dealIds)])] : []),
            ]),
          )
          .execute()
      ).map((r) => r.id)
      if (!ids.length) return { process_history: 0, approval_steps: 0, processes_cancelled: cancelled.length }
      // Kód erased ze zrušení výmazem osobní údaj není a zůstává, aby opakování fáze dalo stejný výsledek (ADR-107, ADR-171).
      // Pozná se podle systémového aktéra, uživatel ho zapsat nemůže.
      const history = await tx
        .updateTable('processes.history')
        .set({ comment: null })
        .where('process_id', 'in', ids)
        .where('comment', 'is not', null)
        .where((eb) => eb.not(eb.and([eb('change_type', '=', 'cancelled'), eb('actor_id', 'is', null), eb('comment', '=', ERASED_REASON)])))
        .executeTakeFirst()
      const steps = await tx.updateTable('processes.approval_steps').set({ comment: null }).where('process_id', 'in', ids).where('comment', 'is not', null).executeTakeFirst()
      await clearAuditReasons(tx, 'process', ids)
      return { process_history: Number(history.numUpdatedRows), approval_steps: Number(steps.numUpdatedRows), processes_cancelled: cancelled.length }
    },
    // Opakování podle klíče idempotence čte aktuální stav záznamu (ADR-142).
    replays: {
      createProcessDefinition: replayById('getProcessDefinition'),
      startProcess: replayById('getProcess'),
      transitionProcess: replayById('getProcess'),
      cancelProcess: replayById('getProcess'),
      reassignProcess: replayById('getProcess'),
      decideApproval: replayById('getProcess'),
      createDiscountRule: replayById('getDiscountRule'),
    },
    operations: { ...definitions, ...instanceOperations({ ports, signatureAvailable }), ...ruleOperations, ...approvalOperations },
    scopeExceptions,
    jobs: [slaJob],
    // Podprocesy sloučeného leadu přejdou na přeživší. Aktivní podproces stejného typu jako na přeživším se zruší (ADR-82).
    async mergeParticipant(ctx, entity, mergedId, survivorId) {
      if (entity !== 'lead') return
      const tx = ctx.db as Tx
      const survivorActive = new Set(
        (await tx.selectFrom('processes.instances').select('type').where('parent_type', '=', 'lead').where('parent_id', '=', survivorId).where('status', '=', 'active').execute()).map((r) => r.type),
      )
      const all = await tx.selectFrom('processes.instances').selectAll().where('parent_type', '=', 'lead').where('parent_id', '=', mergedId).forUpdate().execute()
      for (const i of all) {
        const current = i.status === 'active' && survivorActive.has(i.type) ? await cancelInstance(ctx, i, 'merged') : i
        await tx.updateTable('processes.instances').set({ parent_id: survivorId, version: current.version + 1 }).where('id', '=', i.id).execute()
        await tx.insertInto('processes.history').values({ process_id: i.id, actor_id: ctx.principal.id, change_type: 'transferred', from_parent: JSON.stringify({ parent_type: 'lead', parent_id: mergedId }) } as never).execute()
      }
    },
  }
}

export { toInstance }

// Používá roli aktivní pravidlo slev nebo definice podprocesu jako schvalovatele či řešitele? (ADR-76)
export async function roleInUse(db: Db | Tx, role: string): Promise<boolean> {
  const rules = await db.selectFrom('processes.discount_rules').select('approver').where('active', '=', true).execute()
  if (rules.some((r) => (r.approver as { role?: string }).role === role)) return true
  const defs = await db.selectFrom('processes.definitions').select('stages').execute()
  return defs.some((d) => (d.stages as { assignee_role?: string | null }[]).some((s) => s.assignee_role === role))
}

// Je příloha posuzovanou smlouvou běžící právní kontroly? Taková se nesmí archivovat (ADR-51, ADR-63).
export async function attachmentInUse(db: Db | Tx, attachmentId: string): Promise<boolean> {
  return !!(await db.selectFrom('processes.instances').select('id').where('subject_attachment_id', '=', attachmentId).where('status', '=', 'active').executeTakeFirst())
}

// Kdo má vyřešit podproces po překročení lhůty: schvalovatel úrovně u schválení slevy, jinak řešitel.
// Prázdný výsledek znamená, že úroveň nebo podproces nemá řešitele (ADR-122).
export async function slaRecipients(db: Db | Tx, processId: string, level: number | null): Promise<string[]> {
  if (level !== null) {
    const step = await db.selectFrom('processes.approval_steps').select('approver_id').where('process_id', '=', processId).where('level', '=', level).executeTakeFirst()
    return step?.approver_id ? [step.approver_id] : []
  }
  const inst = await db.selectFrom('processes.instances').select('assignee_id').where('id', '=', processId).executeTakeFirst()
  return inst?.assignee_id ? [inst.assignee_id] : []
}
