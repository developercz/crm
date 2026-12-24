import { randomUUID } from 'node:crypto'
import type { Selectable } from 'kysely'
import type { OperationHandler, PortResolver, RequestContext } from '../../platform/modules.js'
import type { Database, Db, Tx } from '../../platform/db.js'
import { msg, problems } from '../../platform/problem.js'
import { cursorTime, decodeCursor, encodeCursor, etag, requireVersion, timeText } from '../../platform/http.js'
import { writeAudit } from '../../platform/audit.js'
import { usersWithRole } from '../../platform/users.js'
import { leadForWrite, leadInfo } from '../leads/index.js'
import { dealInfo } from '../deals/index.js'
import { currentDefinition, definitionVersion, hasSignatureStage, QUEUE_PERMISSIONS, resolverRolesFor, type DefinitionVersion, type ProcessType, type SignatureAvailability, type StageDef } from './definitions.js'
import { subjectAttachmentsPort } from './ports.js'
import { approvalView, reassignApprover, startApproval } from './discounts.js'
import { deadlineCalendarFor, stageDue } from './deadlines.js'

export type Instance = Selectable<Database['processes.instances']>

// Kontext změn podprocesu. Je to požadavek uživatele, nebo odběratel události, který jedná jako systém s principal.id null,
// například přeřazení kroků neaktivního uživatele (ADR-150). Historie, audit a události pak nesou aktéra systém.
export type ProcessCtx = Pick<RequestContext, 'db' | 'events' | 'policies' | 'correlationId' | 'knownUser' | 'roleHas'> & {
  principal: { id: string | null }
  causationId?: string
}
type HistoryRow = Selectable<Database['processes.history']>
// anonymized má jen lead, obchod se neanonymizuje (ADR-59, ADR-170).
type Parent = { ownerId: string | null; locked: boolean; anonymized?: boolean; closed: boolean; name: string | null; legalEntityId: string }

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null)

// parent_owner_id volajícímu nic nového neodhalí: kdo podproces vidí, vidí rodiče v rozsahu dat nebo výjimkou řešitele
// za stejných podmínek (scopeExceptions, ADR-92, ADR-99). Klient podle něj vlastníka nenabízí v přeřazení (ADR-97).
type Labels = { parent_name: string | null; parent_owner_id: string | null; stage_name: string; stage_name_translations: Record<string, string>; access: Access }

// Proč volající podproces vidí (ADR-175): rodič v rozsahu dat, výjimka řešitele, nebo už vůbec, po zápisu, kterým přístup ztratil.
export type Access = 'scope' | 'resolver' | 'none'
type Viewer = Pick<RequestContext, 'principal' | 'visibleOwners'>

export type DefinitionCache = Map<string, Promise<DefinitionVersion>>

// Člen fronty role: má roli fronty a obě oprávnění práce z fronty (ADR-76, ADR-175).
export function queueMember(principal: Pick<RequestContext['principal'], 'roles' | 'has'>, role: string | null): boolean {
  return !!role && principal.roles.includes(role as never) && QUEUE_PERMISSIONS.every((p) => principal.has(p))
}

// Výjimka rozsahu dat pro podproces po dobu přidělení (ADR-92, ADR-99): aktivní, s řešitelem, kterým je volající, nebo
// ve frontě role, jejímž je členem. Stejné pravidlo pro rodiče a přílohu vyhodnocuje scopeExceptions v SQL.
export function resolverAccess(principal: Pick<RequestContext['principal'], 'id' | 'roles' | 'has'>, i: Pick<Instance, 'status' | 'unassigned' | 'assignee_id' | 'assignee_role'>): boolean {
  if (i.status !== 'active' || i.unassigned) return false
  if (i.assignee_id) return i.assignee_id === principal.id
  return queueMember(principal, i.assignee_role)
}

async function accessOf(ctx: Viewer, i: Instance, parent: Parent | null): Promise<Access> {
  if (parent && (await parentVisible(ctx, parent))) return 'scope'
  return resolverAccess(ctx.principal, i) ? 'resolver' : 'none'
}

// Podproces s názvem rodiče a aktuální fáze pro zobrazení (ADR-115). Seznam předá cache, aby se každá verze definice
// načetla jen jednou za stránku. access se vyhodnotí pro volajícího po provedení operace (ADR-175).
export async function presentInstance(ctx: Viewer & Pick<RequestContext, 'db'>, i: Instance, parent?: Parent | null, cache?: DefinitionCache) {
  const db = ctx.db
  const p = parent === undefined ? await parentInfo(db, i.parent_type, i.parent_id) : parent
  const key = `${i.definition_id}:${i.definition_version}`
  let loading = cache?.get(key)
  if (!loading) {
    loading = definitionVersion(db, i.definition_id, i.definition_version, i.type as ProcessType)
    cache?.set(key, loading)
  }
  const def = await loading
  const stage = def.stages.find((s) => s.id === i.stage_id)
  return toInstance(i, { parent_name: p?.name ?? null, parent_owner_id: p?.ownerId ?? null, stage_name: stage?.name ?? '', stage_name_translations: stage?.name_translations ?? {}, access: await accessOf(ctx, i, p) })
}

export function toInstance(i: Instance, labels: Labels) {
  return {
    ...labels,
    id: i.id,
    definition_id: i.definition_id,
    definition_version: i.definition_version,
    type: i.type,
    parent_type: i.parent_type,
    parent_id: i.parent_id,
    subject_attachment_id: i.subject_attachment_id,
    policy_snapshot: i.policy_snapshot ?? {},
    stage_id: i.stage_id,
    status: i.status,
    assignee_id: i.assignee_id,
    assignee_role: i.assignee_role,
    unassigned: i.unassigned,
    requested_by: i.requested_by,
    due_at: iso(i.due_at),
    started_at: iso(i.started_at),
    finished_at: iso(i.finished_at),
    version: i.version,
  }
}

function toHistory(h: HistoryRow) {
  return {
    id: Number(h.id),
    occurred_at: iso(h.occurred_at),
    actor_id: h.actor_id,
    change_type: h.change_type,
    from_stage_id: h.from_stage_id,
    to_stage_id: h.to_stage_id,
    assignee_id: h.assignee_id,
    assignment_cause: h.assignment_cause,
    attachment_id: h.attachment_id,
    level: h.level,
    decision: h.decision,
    envelope_status: h.envelope_status,
    from_parent: h.from_parent ?? null,
    comment: h.comment,
  }
}

export async function parentInfo(db: Db | Tx, type: string, id: string): Promise<Parent | null> {
  return type === 'lead' ? leadInfo(db, id) : dealInfo(db, id)
}

// Rodič pro zápis. Lead se čte portem leadů se sdíleným zámkem řádku do konce transakce, aby zápis nepřeskočil
// souběžnou anonymizaci (ADR-170). Obchod se neanonymizuje, výmaz jen vyprázdní jeho volný text.
async function parentForWrite(tx: Tx, type: string, id: string): Promise<Parent | null> {
  return type === 'lead' ? leadForWrite(tx, id) : dealInfo(tx, id)
}

// Podproces anonymizovaného leadu ani leadu zamčeného žádostí o výmaz se neposouvá, nepřeřazuje ani neruší, protože každá
// z akcí zapisuje komentář nebo důvod, který by nesl nové údaje o osobě (ADR-170, ADR-171). Zamčený lead vrací 409 conflict
// jako ostatní zápisy během žádosti (ADR-83), anonymizovaný 409 subject-anonymized. Lead se čte se sdíleným zámkem řádku,
// takže akce nepřeskočí souběžné zamčení ani anonymizaci. Čtení podprocesu a jeho historie zůstává.
async function assertParentWritable(ctx: RequestContext, inst: Instance) {
  if (inst.parent_type !== 'lead') return
  const parent = await parentForWrite(ctx.db as Tx, inst.parent_type, inst.parent_id)
  if (parent?.anonymized) throw problems.subjectAnonymized(msg('api.processes.zaznam_je_anonymizovany'))
  if (parent?.locked) throw problems.conflict(msg('api.processes.zaznam_je_zamceny_zadosti'))
}

// Rodič je v rozsahu dat, lead bez vlastníka vidí všichni (ADR-28, ADR-104).
export async function parentVisible(ctx: Pick<RequestContext, 'visibleOwners'>, parent: Pick<Parent, 'ownerId'>): Promise<boolean> {
  if (parent.ownerId === null) return true
  const owners = await ctx.visibleOwners()
  return owners === null || owners.includes(parent.ownerId)
}

// Přidělený řešitel nebo člen fronty role, který není vlastníkem rodiče (ADR-76, ADR-97, ADR-175).
function isActor(ctx: RequestContext, i: Instance, ownerId: string | null): boolean {
  if (!resolverAccess(ctx.principal, i)) return false
  return !!i.assignee_id || ctx.principal.id !== ownerId
}

// Smí být uživatel řešitelem fáze? Aktivní držitel crm:processes:write, nikdy vlastník rodiče (ADR-97), a s omezením rolí
// fáze nebo definice držitel některé z nich (ADR-175).
export async function eligible(ctx: ProcessCtx, userId: string, ownerId: string | null, roles: string[] | null): Promise<boolean> {
  if (userId === ownerId) return false
  const u = await ctx.knownUser(userId)
  if (!u?.active || !u.permissions.has('crm:processes:write')) return false
  return !roles || u.roles.some((r) => roles.includes(r))
}

type Assignment = { assignee_id: string | null; assignee_role: string | null; unassigned: boolean }

// Řešitel fáze: pevný uživatel z definice, fronta role, nebo dosavadní řešitel. Vlastník rodiče jím nikdy není (ADR-97)
// a pevný i přenesený řešitel musí splnit role řešitelů fáze (ADR-175).
export async function assignmentFor(ctx: ProcessCtx, def: Pick<DefinitionVersion, 'resolverRoles'>, stage: StageDef, ownerId: string | null, carry: string | null): Promise<Assignment> {
  const roles = resolverRolesFor(def, stage)
  if (stage.assignee_user_id) {
    return (await eligible(ctx, stage.assignee_user_id, ownerId, roles))
      ? { assignee_id: stage.assignee_user_id, assignee_role: null, unassigned: false }
      : { assignee_id: null, assignee_role: null, unassigned: true }
  }
  if (stage.assignee_role) return { assignee_id: null, assignee_role: stage.assignee_role, unassigned: !(await roleQueueAvailable(ctx, stage.assignee_role, ownerId)) }
  if (carry && (await eligible(ctx, carry, ownerId, roles))) return { assignee_id: carry, assignee_role: null, unassigned: false }
  return { assignee_id: null, assignee_role: null, unassigned: true }
}

// Fronta role má aktivního držitele mimo vlastníka rodiče a role má obě oprávnění práce z fronty (ADR-76, ADR-97, ADR-175).
async function roleQueueAvailable(ctx: ProcessCtx, role: string, ownerId: string | null): Promise<boolean> {
  const holders = (await usersWithRole(ctx.db as Db, role)).filter((id) => id !== ownerId)
  if (!holders.length) return false
  for (const p of QUEUE_PERMISSIONS) if (!(await ctx.roleHas(role, p))) return false
  return true
}

export async function history(ctx: ProcessCtx, processId: string, e: Partial<Database['processes.history']> & { change_type: string }) {
  await (ctx.db as Tx)
    .insertInto('processes.history')
    .values({
      process_id: processId,
      actor_id: ctx.principal.id,
      from_stage_id: null,
      to_stage_id: null,
      assignee_id: null,
      assignment_cause: null,
      attachment_id: null,
      level: null,
      decision: null,
      envelope_status: null,
      from_parent: null,
      comment: null,
      ...e,
    } as never)
    .execute()
}

export async function event(ctx: ProcessCtx, i: Instance, type: string, data: Record<string, unknown>) {
  await ctx.events.write(ctx.db as Tx, {
    type,
    aggregateType: 'process',
    aggregateId: i.id,
    aggregateVersion: i.version,
    actor: ctx.principal.id ? { type: 'user', id: ctx.principal.id } : { type: 'system', id: null },
    correlationId: ctx.correlationId,
    causationId: ctx.causationId ?? null,
    data,
  })
}

export async function audit(ctx: ProcessCtx, action: string, id: string, reason: string | null = null) {
  await writeAudit(ctx.db, { actorType: ctx.principal.id ? 'user' : 'system', actorId: ctx.principal.id, action, entityType: 'process', entityId: id, changedFields: [], reason, correlationId: ctx.correlationId })
}

export async function save(ctx: ProcessCtx, i: Instance, changes: Partial<Instance>): Promise<Instance> {
  return (ctx.db as Tx)
    .updateTable('processes.instances')
    // Nový termín znamená novou lhůtu, upozornění na uplynutí se pošle znovu (ADR-93).
    .set({ ...(changes as object), ...('due_at' in changes ? { sla_breached_at: null } : {}), version: i.version + 1 })
    .where('id', '=', i.id)
    .returningAll()
    .executeTakeFirstOrThrow()
}

export const finished = (ctx: RequestContext, i: Instance, outcome: string) =>
  event(ctx, i, 'process.finished', { process_id: i.id, process_type: i.type, parent_type: i.parent_type, parent_id: i.parent_id, outcome })

// Čtení vyžaduje rodiče v rozsahu dat, nebo výjimku ADR-99. Akce nad podprocesem (posun, zamítnutí, zrušení)
// smí přidělený řešitel i mimo svůj rozsah dat, protože oprávnění plyne z přidělení (ADR-76).
// Při změně se lead rodiče zamyká sdíleným zámkem před podprocesem, ve stejném pořadí jako sloučení a výmaz leadu, které
// zamknou lead a pak mění jeho podprocesy. Opačné pořadí by se s nimi mohlo zablokovat (ADR-171, ADR-172).
export async function loadVisible(ctx: RequestContext, id: string, forUpdate: boolean, actorMayAct = false): Promise<{ inst: Instance; parent: Parent; def: DefinitionVersion }> {
  const q = ctx.db.selectFrom('processes.instances').selectAll().where('id', '=', id)
  if (forUpdate) {
    const seen = await q.executeTakeFirst()
    if (seen?.parent_type === 'lead') await leadForWrite(ctx.db as Tx, seen.parent_id)
  }
  const inst = await (forUpdate ? q.forUpdate() : q).executeTakeFirst()
  if (!inst) throw problems.notFound()
  const parent = await parentInfo(ctx.db, inst.parent_type, inst.parent_id)
  if (!parent) throw problems.notFound()
  const allowed = (await parentVisible(ctx, parent)) || (actorMayAct && isActor(ctx, inst, parent.ownerId)) || (await ctx.scopeAllowed('process', inst.id))
  if (!allowed) throw problems.notFound()
  return { inst, parent, def: await definitionVersion(ctx.db, inst.definition_id, inst.definition_version, inst.type as ProcessType) }
}

// Zrušení aktivního podprocesu s důvodem. Používá ho /cancel, konverze bez obchodu i sloučení (ADR-63, ADR-66, ADR-82).
// Výmaz ruší podprocesy vlastní cestou cancelErased, protože běží jako systém bez kontextu požadavku (ADR-171).
export async function cancelInstance(ctx: RequestContext, inst: Instance, reason: string): Promise<Instance> {
  const updated = await save(ctx, inst, { status: 'cancelled', finished_at: new Date(), due_at: null })
  await history(ctx, inst.id, { change_type: 'cancelled', comment: reason })
  await finished(ctx, updated, 'cancelled')
  return updated
}

// Posuzovaná verze smlouvy právní kontroly: dostupná příloha téhož záznamu jako podproces (ADR-63). Archivovaná,
// zamítnutá nebo nepotvrzená verze ani příloha jiného záznamu posuzovanou smlouvou být nemůže.
async function subjectAttachment(ctx: RequestContext, ports: PortResolver, b: { attachment_id?: string; parent_type: string; parent_id: string }): Promise<string> {
  if (!b.attachment_id) throw problems.validation([{ field: 'attachment_id', message: msg('api.processes.pravni_kontrola_vyzaduje_prilohu') }])
  if (!(await ctx.features.moduleEnabled(ports.implementer(subjectAttachmentsPort)))) throw problems.conflict(msg('api.processes.prilohy_jsou_vypnute'))
  const a = await ports.get(subjectAttachmentsPort)(ctx.db, b.attachment_id)
  if (!a || a.parentType !== b.parent_type || a.parentId !== b.parent_id) throw problems.validation([{ field: 'attachment_id', message: msg('api.processes.priloha_nepatri_k_zaznamu') }])
  if (a.status !== 'available') throw problems.validation([{ field: 'attachment_id', message: msg('api.processes.priloha_neni_dostupna') }])
  return a.id
}

export type InstanceDeps = SignatureAvailability & { ports: PortResolver }

export function instanceOperations({ ports, signatureAvailable }: InstanceDeps): Record<string, OperationHandler> {
  return {
    async listProcesses(ctx) {
      const limit: number = ctx.query.limit
      const cursor = decodeCursor(ctx.query.cursor)
      let q = ctx.db.selectFrom('processes.instances').selectAll().select(timeText('started_at'))
      if (ctx.query.parent_type) q = q.where('parent_type', '=', ctx.query.parent_type)
      if (ctx.query.parent_id) q = q.where('parent_id', '=', ctx.query.parent_id)
      if (ctx.query.status) q = q.where('status', '=', ctx.query.status)
      // Fronta Ke zpracování (ADR-115). Fronta řešitele platí i pro rodiče mimo rozsah dat, stejně jako výjimka pro detail (ADR-99).
      const queue: string | undefined = ctx.query.queue
      if (queue === 'role') {
        const missing = QUEUE_PERMISSIONS.filter((p) => !ctx.principal.has(p))
        if (missing.length) throw problems.forbidden(missing)
      }
      if (queue === 'unassigned' && !ctx.principal.has('crm:processes:manage')) throw problems.forbidden(['crm:processes:manage'])
      if (queue) q = q.where('status', '=', 'active')
      if (queue === 'mine') q = q.where('assignee_id', '=', ctx.principal.id)
      if (queue === 'role') q = q.where('assignee_id', 'is', null).where('unassigned', '=', false).where('assignee_role', 'in', ctx.principal.roles.length ? ctx.principal.roles : ['-'])
      if (queue === 'unassigned') q = q.where('unassigned', '=', true)
      const resolverQueue = queue === 'mine' || queue === 'role'
      if (ctx.query.assignee) {
        // Fronta řešitele: přidělené mně a fronty mých rolí (ADR-76).
        const me = ctx.query.assignee === 'me' ? ctx.principal.id : String(ctx.query.assignee)
        q = q.where((eb) =>
          ctx.query.assignee === 'me' && ctx.principal.roles.length && QUEUE_PERMISSIONS.every((p) => ctx.principal.has(p))
            ? eb.or([eb('assignee_id', '=', me), eb.and([eb('assignee_id', 'is', null), eb('assignee_role', 'in', ctx.principal.roles)])])
            : eb('assignee_id', '=', me),
        )
      }
      if (cursor) {
        const t = cursorTime(cursor.t)
        q = q.where((eb) => eb.or([eb('started_at', '<', t), eb.and([eb('started_at', '=', t), eb('id', '<', cursor.id)])]))
      }
      const rows = await q.orderBy('started_at', 'desc').orderBy('id', 'desc').limit(limit + 1).execute()
      const page = rows.slice(0, limit)
      // Seznam nemá výjimku rozsahu dat (ADR-99), vrací jen podprocesy s rodičem v rozsahu.
      const owners = await ctx.visibleOwners()
      const items = []
      const definitions: DefinitionCache = new Map()
      for (const i of page) {
        const p = await parentInfo(ctx.db, i.parent_type, i.parent_id)
        if (!p) continue
        // Vlastník rodiče není nikdy řešitelem z fronty role, úkol k vlastnímu záznamu mu fronta neukáže (ADR-97).
        if (queue === 'role' && p.ownerId === ctx.principal.id) continue
        if (resolverQueue || owners === null || p.ownerId === null || owners.includes(p.ownerId)) items.push(await presentInstance(ctx, i, p, definitions))
      }
      const last = page.at(-1)
      return { status: 200, body: { items, next_cursor: rows.length > limit && last ? encodeCursor({ t: last.cursor_t, id: last.id }) : null } }
    },

    async startProcess(ctx) {
      const tx = ctx.db as Tx
      const b = ctx.body
      const type = b.type as ProcessType
      if (type === 'discount_approval') return startApproval(ctx, b)
      const parent = await parentForWrite(tx, b.parent_type, b.parent_id)
      if (!parent || !(await parentVisible(ctx, parent))) throw problems.validation([{ field: 'parent_id', message: msg('api.processes.zaznam_neexistuje') }])
      if (parent.anonymized) throw problems.subjectAnonymized(msg('api.processes.zaznam_je_anonymizovany'))
      if (parent.locked) throw problems.conflict(msg('api.processes.zaznam_je_zamceny_zadosti'))
      if (parent.closed) throw problems.conflict(msg('api.processes.zaznam_je_uzavreny_konvertovany'))
      const def = await currentDefinition(tx, type)
      if (!def) throw problems.validation([{ field: 'type', message: msg('api.processes.definice_podprocesu_neexistuje') }])
      if (!def.attachableTo.includes(b.parent_type)) throw problems.validation([{ field: 'parent_type', message: msg('api.processes.nelze_pripojit_k', { type, parent_type: b.parent_type }) }])
      // Fázi signature posune jen obálka DocuSign. Bez konektoru by proces v ní uvízl, proto se nespustí (ADR-144).
    // Modul podprocesů nejde vypnout a 503 nemá (ADR-155), nesoulad definice s nasazením je proto 409.
      // Definice bez fáze signature na konektoru nezávisí a spustí se vždy.
      if (type === 'legal_review' && hasSignatureStage(def.stages) && !signatureAvailable) {
        throw problems.conflict(msg('api.processes.pravni_kontrola_s_podpisem_bez_docusign'))
      }
      const subject = type === 'legal_review' ? await subjectAttachment(ctx, ports, b) : null
      const first = def.stages[0]!
      let assignment: Assignment
      if (b.assignee_id) {
        if (!(await eligible(ctx, b.assignee_id, parent.ownerId, resolverRolesFor(def, first)))) {
          throw problems.validation([{ field: 'assignee_id', message: msg('api.processes.resitel_neni_znam_nema') }])
        }
        assignment = { assignee_id: b.assignee_id, assignee_role: null, unassigned: false }
      } else {
        assignment = await assignmentFor(ctx, def, first, parent.ownerId, ctx.principal.id)
      }
      // Politiky zachycené při spuštění, podle kterých podproces dobíhá (ADR-62, ADR-74).
      const snapshot: Record<string, unknown> = {}
      for (const key of ctx.snapshotPolicies(type)) snapshot[key] = await ctx.policies.get(key)
      // Kalendář lhůt subjektu rodiče, podle kterého podproces počítá lhůty všech fází (ADR-178).
      const deadlineCalendar = await deadlineCalendarFor(tx, snapshot, parent.legalEntityId)
      const id = randomUUID()
      const inst = await tx
        .insertInto('processes.instances')
        .values({
          id,
          definition_id: def.definitionId,
          definition_version: def.version,
          type,
          parent_type: b.parent_type,
          parent_id: b.parent_id,
          transferred_from_lead_id: null,
          subject_attachment_id: subject,
          policy_snapshot: JSON.stringify(snapshot),
          deadline_calendar: deadlineCalendar ? JSON.stringify(deadlineCalendar) : null,
          stage_id: first.id,
          status: 'active',
          ...assignment,
          requested_by: ctx.principal.id,
          due_at: await stageDue(tx, { policy_snapshot: snapshot, deadline_calendar: deadlineCalendar }, first.sla_hours, assignment.assignee_id),
          finished_at: null,
          version: 1,
        })
        .returningAll()
        .executeTakeFirstOrThrow()
        .catch((e) => {
          if (e?.code === '23505') throw problems.conflict(msg('api.processes.podproces_stejneho_typu_uz'))
          throw e
        })
      await history(ctx, id, { change_type: 'started', to_stage_id: first.id })
      await history(ctx, id, { change_type: 'assigned', assignee_id: inst.assignee_id, assignment_cause: 'rule' })
      await event(ctx, inst, 'process.started', {
        process_id: id,
        process_type: type,
        parent_type: inst.parent_type,
        parent_id: inst.parent_id,
        definition_id: def.definitionId,
        definition_version: def.version,
      })
      await audit(ctx, 'process.started', id)
      return { status: 201, body: await presentInstance(ctx, inst), headers: { ETag: etag(1) } }
    },

    async getProcess(ctx) {
      const { inst } = await loadVisible(ctx, ctx.params.id, false)
      const body = inst.type === 'discount_approval' ? { ...await presentInstance(ctx, inst), approval: await approvalView(ctx, inst) } : await presentInstance(ctx, inst)
      return { status: 200, body, headers: { ETag: etag(inst.version) } }
    },

    async listProcessHistory(ctx) {
      const { inst } = await loadVisible(ctx, ctx.params.id, false)
      const limit: number = ctx.query.limit
      const cursor = decodeCursor(ctx.query.cursor, 'bigint')
      let q = ctx.db.selectFrom('processes.history').selectAll().where('process_id', '=', inst.id)
      if (cursor) q = q.where('id', '>', cursor.id)
      const rows = await q.orderBy('id', 'asc').limit(limit + 1).execute()
      const page = rows.slice(0, limit)
      const last = page.at(-1)
      return { status: 200, body: { items: page.map(toHistory), next_cursor: rows.length > limit && last ? encodeCursor({ t: '', id: String(last.id) }) : null } }
    },

    async transitionProcess(ctx) {
      const { inst, parent, def } = await loadVisible(ctx, ctx.params.id, true, true)
      requireVersion(ctx.ifMatch, inst.version)
      if (inst.status !== 'active') throw problems.invalidTransition(msg('api.processes.podproces_je_ukonceny'))
      await assertParentWritable(ctx, inst)
      if (inst.type === 'discount_approval') throw problems.invalidTransition(msg('api.processes.schvaleni_slevy_se_rozhoduje'))
      if (!isActor(ctx, inst, parent.ownerId)) throw problems.notAllowed(msg('api.processes.only_assignee'))
      const stages = def.stages
      const idx = stages.findIndex((s) => s.id === inst.stage_id)
      const current = stages[idx]!
      const b = ctx.body
      if (b.outcome === 'rejected') {
        if (!current.can_reject) throw problems.invalidTransition(msg('api.processes.v_teto_fazi_nelze'))
        const updated = await save(ctx, inst, { status: 'rejected', finished_at: new Date(), due_at: null })
        await history(ctx, inst.id, { change_type: 'rejected', from_stage_id: current.id, comment: b.comment })
        await finished(ctx, updated, 'rejected')
        await audit(ctx, 'process.rejected', inst.id)
        return { status: 200, body: await presentInstance(ctx, updated), headers: { ETag: etag(updated.version) } }
      }
      if (current.completion === 'signature') throw problems.invalidTransition(msg('api.processes.fazi_podpisu_posune_jen'))
      const next = stages[idx + 1]
      if (!next || next.id !== b.stage_id) throw problems.invalidTransition(msg('api.processes.podproces_se_posouva_jen'))
      const terminal = next.terminal_outcome !== 'none'
      const assignment = terminal ? { assignee_id: inst.assignee_id, assignee_role: inst.assignee_role, unassigned: false } : await assignmentFor(ctx, def, next, parent.ownerId, inst.assignee_id)
      const updated = await save(ctx, inst, {
        stage_id: next.id,
        ...assignment,
        due_at: terminal ? null : await stageDue(ctx.db, inst, next.sla_hours, assignment.assignee_id),
        ...(terminal ? { status: next.terminal_outcome, finished_at: new Date() } : {}),
      })
      await history(ctx, inst.id, { change_type: 'stage_changed', from_stage_id: current.id, to_stage_id: next.id, assignee_id: updated.assignee_id })
      await event(ctx, updated, 'process.stage_changed', { process_id: inst.id, process_type: inst.type, from_stage_id: current.id, to_stage_id: next.id, assignee_id: updated.assignee_id })
      if (terminal) {
        await history(ctx, inst.id, { change_type: 'completed', to_stage_id: next.id })
        await finished(ctx, updated, next.terminal_outcome)
      }
      await audit(ctx, 'process.transitioned', inst.id)
      return { status: 200, body: await presentInstance(ctx, updated), headers: { ETag: etag(updated.version) } }
    },

    async cancelProcess(ctx) {
      const { inst, parent } = await loadVisible(ctx, ctx.params.id, true, true)
      requireVersion(ctx.ifMatch, inst.version)
      if (inst.status !== 'active') throw problems.invalidTransition(msg('api.processes.podproces_je_ukonceny'))
      await assertParentWritable(ctx, inst)
      // Řešitel nebo vlastník rodiče, jinak crm:processes:manage (ADR-76).
      const own = inst.assignee_id === ctx.principal.id || parent.ownerId === ctx.principal.id
      if (!own && !ctx.principal.has('crm:processes:manage')) throw problems.forbidden(['crm:processes:manage'])
      const updated = await cancelInstance(ctx, inst, ctx.body.reason)
      await audit(ctx, 'process.cancelled', inst.id, ctx.body.reason)
      return { status: 200, body: await presentInstance(ctx, updated), headers: { ETag: etag(updated.version) } }
    },

    async reassignProcess(ctx) {
      const { inst, parent, def } = await loadVisible(ctx, ctx.params.id, true)
      requireVersion(ctx.ifMatch, inst.version)
      if (inst.status !== 'active') throw problems.invalidTransition(msg('api.processes.podproces_je_ukonceny'))
      await assertParentWritable(ctx, inst)
      const b = ctx.body
      if (inst.type === 'discount_approval') return reassignApprover(ctx, inst, b.assignee_id, b.reason)
      const stage = def.stages.find((s) => s.id === inst.stage_id)!
      if (!(await eligible(ctx, b.assignee_id, parent.ownerId, resolverRolesFor(def, stage)))) {
        throw problems.validation([{ field: 'assignee_id', message: msg('api.processes.resitel_neni_znam_nema') }])
      }
      const from = inst.assignee_id
      const updated = await save(ctx, inst, { assignee_id: b.assignee_id, assignee_role: null, unassigned: false })
      await history(ctx, inst.id, { change_type: 'assigned', assignee_id: b.assignee_id, assignment_cause: 'reassigned', comment: b.reason })
      await event(ctx, updated, 'process.assignee_changed', {
        process_id: inst.id,
        process_type: inst.type,
        from_assignee_id: from,
        to_assignee_id: b.assignee_id,
        unassigned: false,
        cause: 'reassigned',
      })
      await audit(ctx, 'process.reassigned', inst.id, b.reason)
      return { status: 200, body: await presentInstance(ctx, updated), headers: { ETag: etag(updated.version) } }
    },
  }
}

// Aktivní předprodej a právní kontrola neaktivního řešitele (ADR-138, ADR-150). Řešitel se určí znovu podle fáze definice:
// pevný řešitel, fronta role, jinak unassigned. Hierarchickou eskalaci ADR-76 definuje jen pro schvalovatele slev,
// takže fáze bez dostupného řešitele zůstane unassigned a přeřadí ji držitel crm:processes:manage přes /assignee.
// Fronta role se mění, jen když v ní po deaktivaci nezbude oprávněný držitel mimo vlastníka rodiče (ADR-97).
export async function reassignInactiveAssignee(ctx: ProcessCtx, userId: string, roles: string[]): Promise<number> {
  const tx = ctx.db as Tx
  const candidates = await tx
    .selectFrom('processes.instances')
    .select('id')
    .where('type', '!=', 'discount_approval')
    .where('status', '=', 'active')
    .where('unassigned', '=', false)
    .where((eb) => eb.or([eb('assignee_id', '=', userId), ...(roles.length ? [eb.and([eb('assignee_id', 'is', null), eb('assignee_role', 'in', roles)])] : [])]))
    .orderBy('id')
    .execute()
  let changed = 0
  for (const { id } of candidates) {
    const inst = await tx.selectFrom('processes.instances').selectAll().where('id', '=', id).forUpdate().executeTakeFirstOrThrow()
    if (inst.status !== 'active' || inst.unassigned) continue
    const parent = await parentInfo(tx, inst.parent_type, inst.parent_id)
    const def = await definitionVersion(tx, inst.definition_id, inst.definition_version, inst.type as ProcessType)
    const stage = def.stages.find((s) => s.id === inst.stage_id)!
    const ownerId = parent?.ownerId ?? null
    // Fronta role, ve které zůstal oprávněný držitel, se nemění.
    if (!inst.assignee_id && inst.assignee_role && (await roleQueueAvailable(ctx, inst.assignee_role, ownerId))) continue
    const next = await assignmentFor(ctx, def, stage, ownerId, null)
    const updated = await save(ctx, inst, next)
    await history(ctx, inst.id, { change_type: 'assigned', assignee_id: next.assignee_id, assignment_cause: 'assignee_inactive' })
    await event(ctx, updated, 'process.assignee_changed', {
      process_id: inst.id,
      process_type: inst.type,
      from_assignee_id: inst.assignee_id,
      to_assignee_id: next.assignee_id,
      unassigned: next.unassigned,
      cause: 'assignee_inactive',
    })
    await audit(ctx, 'process.reassigned', inst.id, `assignee_inactive ${next.unassigned ? 'unassigned' : next.assignee_role ? 'role' : 'user'}`)
    changed++
  }
  return changed
}

// Důvod zrušení podprocesu výmazem v historii (ADR-171). Je to kód, ne volný text, takže nenese osobní údaje.
export const ERASED_REASON = 'erased'

// Zrušení aktivních podprocesů zahrnutých leadů ve fázi výmazu modulu (ADR-67, ADR-107, ADR-171). Podproces by jinak
// zůstal ve frontách řešitelů a v hlídání lhůt, ačkoli lead už nejde měnit. Běží jako systém v transakci fáze: stav
// cancelled, záznam historie cancelled s důvodem erased bez aktéra a audit bez důvodu. Ukončený podproces se přeskočí,
// takže opakování fáze i opětovné uplatnění výmazu po obnově ze zálohy nic dalšího nezmění. Událost process.finished
// se nepublikuje, výmaz oznamují jen události soukromí s počty (ADR-67). Vrací id zrušených podprocesů.
export async function cancelErased(tx: Tx, leadIds: string[], correlationId: string): Promise<string[]> {
  if (!leadIds.length) return []
  const active = await tx.selectFrom('processes.instances').selectAll().where('parent_type', '=', 'lead').where('parent_id', 'in', leadIds).where('status', '=', 'active').orderBy('id').forUpdate().execute()
  for (const i of active) {
    await tx.updateTable('processes.instances').set({ status: 'cancelled', finished_at: new Date(), due_at: null, sla_breached_at: null, version: i.version + 1 }).where('id', '=', i.id).execute()
    await tx.insertInto('processes.history').values({ process_id: i.id, actor_id: null, change_type: 'cancelled', comment: ERASED_REASON } as never).execute()
    await writeAudit(tx, { actorType: 'system', actorId: null, action: 'process.cancelled', entityType: 'process', entityId: i.id, changedFields: [], reason: null, correlationId })
  }
  return active.map((i) => i.id)
}
