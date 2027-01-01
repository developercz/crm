import { randomUUID } from 'node:crypto'
import type { Selectable } from 'kysely'
import { replayById, type ModuleDefinition, type RequestContext } from '../../platform/modules.js'
import type { Database, Tx } from '../../platform/db.js'
import type { Job } from '../../platform/scheduler.js'
import { ownerInScope } from '../../platform/permissions.js'
import { msg, problems } from '../../platform/problem.js'
import { cursorTime, decodeCursor, encodeCursor, etag, requireVersion, timeText } from '../../platform/http.js'
import { writeAudit } from '../../platform/audit.js'
import { requireActiveUsers } from '../../platform/users.js'
import { auditImported, originColumns, originOf, type ImportWriter, type RecordOrigin } from '../../platform/origin.js'
import { accountForWrite, contactForWrite } from '../core/index.js'
import { dealInfo, heldDealsDue } from '../deals/index.js'
import { erasureDealIds, leadForWrite } from '../leads/index.js'
import { ANONYMIZED } from '../core/index.js'
import { clearAuditReasons } from '../../platform/audit.js'
import { taskReport } from './report.js'

type Row = Selectable<Database['tasks.tasks']>

function toTask(t: Row) {
  const related = t.deal_id ? { deal_id: t.deal_id } : t.account_id ? { account_id: t.account_id } : t.lead_id ? { lead_id: t.lead_id } : t.contact_id ? { contact_id: t.contact_id } : {}
  return {
    id: t.id,
    title: t.title,
    due_at: new Date(t.due_at).toISOString(),
    status: t.status,
    assignee_id: t.assignee_id,
    related,
    anonymized_at: t.anonymized_at ? new Date(t.anonymized_at).toISOString() : null,
    origin: originOf(t),
    version: t.version,
  }
}

// Úkol vidí řešitel, autor a uživatelé, v jejichž rozsahu dat je řešitel (ADR-28, ADR-104).
async function visible(ctx: RequestContext, t: Row) {
  if (t.assignee_id === ctx.principal.id || t.created_by === ctx.principal.id) return true
  const owners = await ctx.visibleOwners()
  return owners === null || owners.includes(t.assignee_id)
}

async function load(ctx: RequestContext, id: string, forUpdate: boolean) {
  let q = ctx.db.selectFrom('tasks.tasks').selectAll().where('id', '=', id)
  if (forUpdate) q = q.forUpdate()
  const t = await q.executeTakeFirst()
  if (!t || !(await visible(ctx, t))) throw problems.notFound()
  return t
}

// Navázaný záznam musí existovat, být v rozsahu dat uživatele a nesmí být zamčený výmazem, anonymizovaný ani sloučený
// (ADR-89, ADR-98, ADR-127, ADR-170, ADR-172). Firma, lead a kontakt se čtou se sdíleným zámkem řádku kvůli souběhu se
// sloučením, výmazem a anonymizací. Záznam mimo rozsah dat se chová jako neexistující. Kontakt přidává ADR-316.
type Related = { deal_id?: string; account_id?: string; lead_id?: string; contact_id?: string }
async function checkRelated(ctx: RequestContext, related: Related | undefined) {
  if (!related) return
  if (related.deal_id) {
    const deal = await dealInfo(ctx.db, related.deal_id)
    if (!deal || !(await ownerInScope(ctx, deal.ownerId))) throw problems.validation([{ field: 'related.deal_id', message: msg('api.tasks.obchod_neexistuje') }])
  }
  if (related.account_id) {
    const account = await accountForWrite(ctx.db as Tx, related.account_id)
    if (!account.exists || !(await ownerInScope(ctx, account.ownerId))) throw problems.validation([{ field: 'related.account_id', message: msg('api.tasks.firma_neexistuje') }])
    if (account.mergedIntoId) throw problems.conflict(msg('api.tasks.zaznam_je_slouceny'))
  }
  if (related.lead_id) {
    const lead = await leadForWrite(ctx.db as Tx, related.lead_id)
    if (!lead || !(await ownerInScope(ctx, lead.ownerId))) throw problems.validation([{ field: 'related.lead_id', message: msg('api.tasks.lead_neexistuje') }])
    if (lead.anonymized) throw problems.subjectAnonymized(msg('api.tasks.lead_je_anonymizovany'))
    if (lead.locked) throw problems.conflict(msg('api.tasks.lead_je_zamceny_zadosti'))
    if (lead.mergedIntoId) throw problems.conflict(msg('api.tasks.zaznam_je_slouceny'))
  }
  if (related.contact_id) {
    const contact = await contactForWrite(ctx.db as Tx, related.contact_id)
    if (!contact.exists || !(await ownerInScope(ctx, contact.ownerId))) throw problems.validation([{ field: 'related.contact_id', message: msg('api.tasks.kontakt_neexistuje') }])
    if (contact.anonymized) throw problems.subjectAnonymized(msg('api.tasks.kontakt_je_anonymizovany'))
    if (contact.locked) throw problems.conflict(msg('api.tasks.kontakt_je_zamceny_zadosti'))
    if (contact.mergedIntoId) throw problems.conflict(msg('api.tasks.zaznam_je_slouceny'))
  }
}

async function audit(ctx: RequestContext, action: string, id: string, fields: string[]) {
  await writeAudit(ctx.db, { actorType: 'user', actorId: ctx.principal.id, action, entityType: 'task', entityId: id, changedFields: fields, correlationId: ctx.correlationId })
}

// Upomínka konce pozastavení s politikou reminder_task. Jeden úkol vlastníkovi, který se neopakuje (ADR-69, ADR-84).
const holdReminderJob: Job = {
  name: 'tasks.hold_reminders',
  intervalSeconds: 300,
  async run(job) {
    if ((await job.policies.get<string>('deal_hold_expiry_action')) !== 'reminder_task') return 0
    let created = 0
    for (const d of await heldDealsDue(job.tx, await job.policies.today())) {
      const id = randomUUID()
      const row = await job.tx
        .insertInto('tasks.tasks')
        .values({
          id,
          title: `Skončilo pozastavení obchodu ${d.name}`,
          due_at: new Date(),
          status: 'open',
          assignee_id: d.owner_id,
          deal_id: d.id,
          account_id: null,
          lead_id: null,
          contact_id: null,
          created_by: null,
          source_ref: `deal_hold:${d.id}:${d.on_hold_until}`,
          version: 1,
        })
        .onConflict((oc) => oc.column('source_ref').doNothing())
        .returning('id')
        .executeTakeFirst()
      if (row) {
        created++
        await job.audit('task.hold_reminder_created', 'task', id, [], `deal ${d.id}`)
      }
    }
    return created
  },
}

// Otevřený úkol z běhu importu (ADR-143, ADR-146). Řešitel je známý aktivní uživatel (ADR-138), navázaný záznam existuje
// a lead není zamčený výmazem (ADR-98). Úkol se stejným původem se nezakládá znovu.
export async function importTask(
  w: ImportWriter,
  b: { title: string; due_at: Date; assignee_id: string; related: { deal_id?: string; account_id?: string; lead_id?: string } },
  origin: RecordOrigin,
): Promise<{ result: 'created' | 'existing'; id: string }> {
  const existing = await w.tx.selectFrom('tasks.tasks').select('id').where('origin_system', '=', origin.system).where('origin_object', '=', origin.object).where('origin_id', '=', origin.id).executeTakeFirst()
  if (existing) return { result: 'existing', id: existing.id }
  await requireActiveUsers(w.tx, [{ field: 'assignee_id', id: b.assignee_id }])
  if (b.related.deal_id && !(await dealInfo(w.tx, b.related.deal_id))) throw problems.validation([{ field: 'related.deal_id', message: msg('api.tasks.obchod_neexistuje') }])
  if (b.related.account_id) {
    const account = await accountForWrite(w.tx, b.related.account_id)
    if (!account.exists) throw problems.validation([{ field: 'related.account_id', message: msg('api.tasks.firma_neexistuje') }])
    if (account.mergedIntoId) throw problems.conflict(msg('api.tasks.zaznam_je_slouceny'))
  }
  if (b.related.lead_id) {
    const lead = await leadForWrite(w.tx, b.related.lead_id)
    if (!lead) throw problems.validation([{ field: 'related.lead_id', message: msg('api.tasks.lead_neexistuje') }])
    if (lead.anonymized) throw problems.subjectAnonymized(msg('api.tasks.lead_je_anonymizovany'))
    if (lead.locked) throw problems.conflict(msg('api.tasks.lead_je_zamceny_zadosti'))
    if (lead.mergedIntoId) throw problems.conflict(msg('api.tasks.zaznam_je_slouceny'))
  }
  const id = randomUUID()
  await w.tx
    .insertInto('tasks.tasks')
    .values({
      id,
      title: b.title,
      due_at: b.due_at,
      status: 'open',
      assignee_id: b.assignee_id,
      deal_id: b.related.deal_id ?? null,
      account_id: b.related.account_id ?? null,
      lead_id: b.related.lead_id ?? null,
      contact_id: null,
      created_by: null,
      source_ref: null,
      version: 1,
      ...originColumns(origin),
    })
    .execute()
  await auditImported(w, 'task.imported', 'task', id, ['title', 'due_at', 'assignee_id', ...Object.keys(b.related).map((k) => `related.${k}`)])
  return { result: 'created', id }
}

// Úkoly podle původu ve zdroji, pro započtení už převedených úkolů v opakovaném běhu importu (ADR-143).
export async function tasksByOrigin(tx: Tx, system: string, object: string, ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map()
  const rows = await tx.selectFrom('tasks.tasks').select(['id', 'origin_id']).where('origin_system', '=', system).where('origin_object', '=', object).where('origin_id', 'in', ids).execute()
  return new Map(rows.map((r) => [r.origin_id!, r.id]))
}

export const tasksModule: ModuleDefinition = {
  id: 'tasks',
  category: 'domain',
  dependsOn: ['platform', 'core', 'deals', 'leads'],
  migrations: 'tasks',
  reportSources: [taskReport],
  // Název úkolu je volný text a může nést osobní údaje subjektu. Anonymizuje se ve fázi před vlastníkem subjektu (ADR-89, ADR-128).
  personalData: true,
  erasurePhase: 2,
  // Klasifikace sloupců pro anonymizaci kopie databáze v sandboxu (ADR-213).
  anonymization: {
    personal: {
      'tasks.tasks.title': 'text',
    },
    safe: [
      'tasks.tasks.origin_id',
      'tasks.tasks.origin_object',
      'tasks.tasks.origin_system',
      'tasks.tasks.source_ref',
      'tasks.tasks.status',
    ],
  },
  // Úkoly zahrnutého leadu, kontaktu (ADR-316) a obchodů zasažených výmazem. Úkol zůstává kvůli průběhu, název nahradí značka.
  async erase(tx, scope) {
    const dealIds = await erasureDealIds(tx, scope)
    if (!scope.leadIds.length && !scope.contactIds.length && !dealIds.length) return { tasks: 0 }
    const rows = await tx
      .updateTable('tasks.tasks')
      .set((eb) => ({ title: ANONYMIZED, anonymized_at: new Date(), version: eb('version', '+', 1), updated_at: new Date() }))
      .where((eb) =>
        eb.or([
          ...(scope.leadIds.length ? [eb('lead_id', 'in', scope.leadIds)] : []),
          ...(scope.contactIds.length ? [eb('contact_id', 'in', scope.contactIds)] : []),
          ...(dealIds.length ? [eb('deal_id', 'in', dealIds)] : []),
        ]),
      )
      .where('anonymized_at', 'is', null)
      .returning('id')
      .execute()
    await clearAuditReasons(tx, 'task', rows.map((r) => r.id))
    return { tasks: rows.length }
  },
  jobs: [holdReminderJob],
  // Sloučení přesune úkoly na přeživší firmu, lead nebo kontakt (ADR-68, ADR-316).
  async mergeParticipant(ctx, entity, mergedId, survivorId) {
    const column = entity === 'account' ? 'account_id' : entity === 'lead' ? 'lead_id' : 'contact_id'
    await (ctx.db as Tx).updateTable('tasks.tasks').set({ [column]: survivorId }).where(column, '=', mergedId).execute()
  },
  // Opakování podle klíče idempotence čte aktuální stav záznamu (ADR-142).
  replays: {
    createTask: replayById('getTask'),
  },
  operations: {
    async listTasks(ctx) {
      const limit: number = ctx.query.limit
      const cursor = decodeCursor(ctx.query.cursor)
      const owners = await ctx.visibleOwners()
      let q = ctx.db.selectFrom('tasks.tasks').selectAll().select(timeText('due_at'))
      if (owners) q = q.where((eb) => eb.or([eb('assignee_id', 'in', owners), eb('created_by', '=', ctx.principal.id)]))
      if (ctx.query.assignee_id) q = q.where('assignee_id', '=', ctx.query.assignee_id)
      // Úkoly záznamu pro jeho stránku (ADR-118).
      for (const k of ['deal_id', 'account_id', 'lead_id', 'contact_id'] as const) if (ctx.query[k]) q = q.where(k, '=', ctx.query[k])
      if (ctx.query.status) q = q.where('status', '=', ctx.query.status)
      if (cursor) {
        const t = cursorTime(cursor.t)
        q = q.where((eb) => eb.or([eb('due_at', '>', t), eb.and([eb('due_at', '=', t), eb('id', '>', cursor.id)])]))
      }
      const rows = await q.orderBy('due_at').orderBy('id').limit(limit + 1).execute()
      const page = rows.slice(0, limit)
      const last = page.at(-1)
      return { status: 200, body: { items: page.map(toTask), next_cursor: rows.length > limit && last ? encodeCursor({ t: last.cursor_t, id: last.id }) : null } }
    },

    async createTask(ctx) {
      const b = ctx.body
      await checkRelated(ctx, b.related)
      // Zadaný řešitel musí být známý aktivní uživatel. Bez assignee_id je řešitelem autor (ADR-138).
      if (b.assignee_id) await requireActiveUsers(ctx.db, [{ field: 'assignee_id', id: b.assignee_id }])
      const id = randomUUID()
      const row = await (ctx.db as Tx)
        .insertInto('tasks.tasks')
        .values({
          id,
          title: b.title,
          due_at: new Date(b.due_at),
          status: 'open',
          assignee_id: b.assignee_id ?? ctx.principal.id,
          deal_id: b.related?.deal_id ?? null,
          account_id: b.related?.account_id ?? null,
          lead_id: b.related?.lead_id ?? null,
          contact_id: b.related?.contact_id ?? null,
          created_by: ctx.principal.id,
          source_ref: null,
          version: 1,
        })
        .returningAll()
        .executeTakeFirstOrThrow()
      await audit(ctx, 'task.created', id, Object.keys(b))
      return { status: 201, body: toTask(row), headers: { ETag: etag(1) } }
    },

    async getTask(ctx) {
      const t = await load(ctx, ctx.params.id, false)
      return { status: 200, body: toTask(t), headers: { ETag: etag(t.version) } }
    },

    async updateTask(ctx) {
      const t = await load(ctx, ctx.params.id, true)
      requireVersion(ctx.ifMatch, t.version)
      const b = ctx.body
      const changes: Record<string, unknown> = {}
      if (b.title !== undefined && b.title !== t.title) {
        // Anonymizovaný úkol by novým názvem znovu nesl údaje subjektu výmazu. Termín, řešitel a stav se měnit smí (ADR-128, ADR-170).
        if (t.anonymized_at) throw problems.subjectAnonymized(msg('api.tasks.ukol_je_anonymizovany'))
        changes.title = b.title
      }
      if (b.due_at !== undefined && new Date(b.due_at).getTime() !== new Date(t.due_at).getTime()) changes.due_at = new Date(b.due_at)
      if (b.assignee_id !== undefined && b.assignee_id !== t.assignee_id) changes.assignee_id = b.assignee_id
      // Ověřuje se jen nový řešitel (ADR-138).
      if (changes.assignee_id) await requireActiveUsers(ctx.db, [{ field: 'assignee_id', id: b.assignee_id }])
      if (b.status !== undefined && b.status !== t.status) changes.status = b.status
      const changed = Object.keys(changes)
      if (!changed.length) return { status: 200, body: toTask(t), headers: { ETag: etag(t.version) } }
      const updated = await (ctx.db as Tx)
        .updateTable('tasks.tasks')
        .set({ ...changes, version: t.version + 1, updated_at: new Date() })
        .where('id', '=', t.id)
        .returningAll()
        .executeTakeFirstOrThrow()
      await audit(ctx, 'task.updated', t.id, changed)
      return { status: 200, body: toTask(updated), headers: { ETag: etag(updated.version) } }
    },
  },
}
