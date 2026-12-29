import { randomUUID } from 'node:crypto'
import type { Selectable } from 'kysely'
import { refById, type ModuleDefinition, type ReplayRef, type RequestContext } from '../../platform/modules.js'
import type { Database, Db } from '../../platform/db.js'
import type { EventEnvelope, Handler, HandlerTools } from '../../platform/events.js'
import type { Job } from '../../platform/scheduler.js'
import { problems } from '../../platform/problem.js'
import { cursorTime, decodeCursor, encodeCursor, timeText } from '../../platform/http.js'
import { dealInfo } from '../deals/index.js'
import { slaRecipients } from '../processes/index.js'

type Row = Selectable<Database['notifications.notifications']>
type Kind = 'process_assigned' | 'approval_assigned' | 'sla_breached' | 'approval_invalidated' | 'erasure_decision_overdue' | 'role_change_requested' | 'sensitive_access_granted' | 'webhook_subscription_suspended' | 'erasure_confirmation_overdue'
type Draft = { kind: Kind; entityType: 'process' | 'deal' | 'erasure_request' | 'role_change' | 'user' | 'webhook_subscription'; entityId: string; details: Record<string, unknown>; recipients: string[] }

function toNotification(r: Row) {
  return {
    id: r.id,
    kind: r.kind,
    entity_type: r.entity_type,
    entity_id: r.entity_id,
    details: (r.details ?? {}) as Record<string, unknown>,
    created_at: new Date(r.created_at).toISOString(),
    read_at: r.read_at ? new Date(r.read_at).toISOString() : null,
  }
}

const pick = (data: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.filter((k) => data[k] !== undefined && data[k] !== null).map((k) => [k, data[k]]))

// Příjemci podle události (ADR-122). Modul jen odebírá existující události, producenti se nemění.
async function draft(e: EventEnvelope, tools: HandlerTools): Promise<Draft | null> {
  const d = e.data
  switch (e.type) {
    case 'process.assignee_changed':
      return d.to_assignee_id
        ? { kind: 'process_assigned', entityType: 'process', entityId: String(d.process_id), details: pick(d, ['process_type', 'cause']), recipients: [String(d.to_assignee_id)] }
        : null
    case 'discount_approval.step_assigned':
      return d.approver_id
        ? { kind: 'approval_assigned', entityType: 'process', entityId: String(d.process_id), details: { process_type: 'discount_approval', ...pick(d, ['level', 'cause', 'due_at']) }, recipients: [String(d.approver_id)] }
        : null
    case 'process.sla_breached': {
      const level = typeof d.level === 'number' ? d.level : null
      const assigned = await slaRecipients(tools.db, String(d.process_id), level)
      // Bez řešitele se lhůta týká správců podprocesů, kteří úkol přeřazují (ADR-76).
      const recipients = assigned.length ? assigned : await tools.holders.usersWith('crm:processes:manage')
      return { kind: 'sla_breached', entityType: 'process', entityId: String(d.process_id), details: pick(d, ['process_type', 'level', 'due_at']), recipients }
    }
    case 'discount_approval.invalidated': {
      const deal = await dealInfo(tools.db, String(d.deal_id))
      return deal ? { kind: 'approval_invalidated', entityType: 'deal', entityId: String(d.deal_id), details: pick(d, ['cause']), recipients: [deal.ownerId] } : null
    }
    case 'privacy.erasure_decision_overdue':
      return { kind: 'erasure_decision_overdue', entityType: 'erasure_request', entityId: String(d.erasure_request_id), details: pick(d, ['due_at']), recipients: await tools.holders.usersWith('crm:privacy:approve') }
    case 'settings.role_change_requested':
      return {
        kind: 'role_change_requested',
        entityType: 'role_change',
        entityId: String(d.change_id),
        details: pick(d, ['role']),
        // Žadatel o vlastní žádosti ví a schválit ji nesmí (ADR-78).
        recipients: (await tools.holders.usersWith('crm:settings:admin')).filter((id) => id !== e.actor.id),
      }
    case 'user.sensitive_access_changed': {
      // Jen získání. Ztráta oprávnění není riziko a alert ani upozornění nevyvolá (ADR-165).
      if (!Array.isArray(d.gained) || !d.gained.length) return null
      const userId = String(d.user_id)
      return {
        kind: 'sensitive_access_granted',
        entityType: 'user',
        entityId: userId,
        // Jen id uživatele a druh změny. Která oprávnění získal, ukáže audit podle oprávnění čtenáře (ADR-165).
        details: {},
        // Admin se v katalogu pozná podle crm:settings:admin, stejně jako schvalovatelé citlivých oprávnění (ADR-78).
        // Nový držitel upozornění nedostane, ani když je sám adminem.
        recipients: (await tools.holders.usersWith('crm:settings:admin')).filter((id) => id !== userId),
      }
    }
    // Automaticky pozastavený odběr webhooků oznámí vlastníkovi integračního klienta a správcům integrací (ADR-218). Jen id a kód důvodu.
    case 'webhook.subscription_suspended':
      return { kind: 'webhook_subscription_suspended', entityType: 'webhook_subscription', entityId: String(d.subscription_id), details: { cause: String(d.reason) }, recipients: [String(d.owner_id), ...(await tools.holders.usersWith('crm:integrations:manage'))] }
    // Chybějící potvrzení výmazu externím účastníkem po lhůtě upozorní adminy stejně jako nový držitel citlivého oprávnění
    // (ADR-165, ADR-251). Admin se pozná podle crm:settings:admin. Jen id žádosti, id klienta a lhůta.
    case 'erasure_notice.confirmation_overdue':
      return { kind: 'erasure_confirmation_overdue', entityType: 'erasure_request', entityId: String(d.erasure_request_id), details: pick(d, ['client_id', 'due_at']), recipients: await tools.holders.usersWith('crm:settings:admin') }
    default:
      return null
  }
}

const notify: Handler = {
  name: 'notifications.notify',
  types: ['process.assignee_changed', 'discount_approval.step_assigned', 'process.sla_breached', 'discount_approval.invalidated', 'privacy.erasure_decision_overdue', 'settings.role_change_requested', 'user.sensitive_access_changed', 'webhook.subscription_suspended', 'erasure_notice.confirmation_overdue'],
  async handle(e, tools) {
    const n = await draft(e, tools)
    if (!n) return
    const recipients = [...new Set(n.recipients)]
    if (!recipients.length) return
    await tools.db
      .insertInto('notifications.notifications')
      .values(recipients.map((r) => ({ id: randomUUID(), recipient_id: r, kind: n.kind, entity_type: n.entityType, entity_id: n.entityId, details: JSON.stringify(n.details), source_event_id: e.event_id, read_at: null })))
      .onConflict((oc) => oc.columns(['source_event_id', 'recipient_id']).doNothing())
      .execute()
  },
}

// Úklid podle politiky notification_retention_days (ADR-122).
const retentionJob: Job = {
  name: 'notifications.retention',
  intervalSeconds: 3600,
  async run(job) {
    const days = await job.policies.get<number>('notification_retention_days')
    const r = await job.tx.deleteFrom('notifications.notifications').where('created_at', '<', new Date(Date.now() - days * 86_400_000)).executeTakeFirst()
    return Number(r.numDeletedRows)
  },
}

const unreadCount = async (db: Db, userId: string) =>
  Number((await db.selectFrom('notifications.notifications').select((eb) => eb.fn.countAll().as('n')).where('recipient_id', '=', userId).where('read_at', 'is', null).executeTakeFirstOrThrow()).n)

// Oznámení pro opakování markNotificationRead (ADR-142). Kontrakt nemá čtení jednoho oznámení, vidí ho jen příjemce.
async function readNotification(ctx: RequestContext, ref: ReplayRef) {
  const row = await ctx.db.selectFrom('notifications.notifications').selectAll().where('id', '=', ref.resourceId!).where('recipient_id', '=', ctx.principal.id).executeTakeFirst()
  if (!row) throw problems.notFound()
  return { status: 200, body: toNotification(row) }
}

export const notificationsModule: ModuleDefinition = {
  id: 'notifications',
  category: 'domain',
  dependsOn: ['platform', 'deals', 'processes'],
  migrations: 'notifications',
  personalData: false,
  erasurePhase: null,
  // Klasifikace sloupců pro anonymizaci kopie databáze v sandboxu (ADR-213).
  anonymization: {
    personal: {},
    safe: [
      'notifications.notifications.details',
      'notifications.notifications.entity_type',
      'notifications.notifications.kind',
    ],
  },
  eventHandlers: [notify],
  jobs: [retentionJob],
  replays: {
    markNotificationRead: { ref: refById, read: readNotification },
    // Počet označených je jediný údaj odpovědi, opakování ho vrátí z result_ids bez čtení.
    markAllNotificationsRead: {
      ref: (body) => ({ resourceId: null, resultIds: { updated: body.updated } }),
      read: async (_ctx, ref) => ({ status: 200, body: { updated: ref.resultIds!.updated } }),
    },
  },
  operations: {
    async listNotifications(ctx) {
      const limit: number = ctx.query.limit
      const cursor = decodeCursor(ctx.query.cursor)
      let q = ctx.db.selectFrom('notifications.notifications').selectAll().select(timeText('created_at')).where('recipient_id', '=', ctx.principal.id)
      if (ctx.query.unread === true) q = q.where('read_at', 'is', null)
      if (cursor) {
        const t = cursorTime(cursor.t)
        q = q.where((eb) => eb.or([eb('created_at', '<', t), eb.and([eb('created_at', '=', t), eb('id', '<', cursor.id)])]))
      }
      const rows = await q.orderBy('created_at', 'desc').orderBy('id', 'desc').limit(limit + 1).execute()
      const page = rows.slice(0, limit)
      const last = page.at(-1)
      return {
        status: 200,
        body: {
          items: page.map(toNotification),
          next_cursor: rows.length > limit && last ? encodeCursor({ t: last.cursor_t, id: last.id }) : null,
          unread_count: await unreadCount(ctx.db as Db, ctx.principal.id),
        },
      }
    },

    async markNotificationRead(ctx) {
      const row = await ctx.db
        .updateTable('notifications.notifications')
        .set((eb) => ({ read_at: eb.fn.coalesce('read_at', eb.val(new Date())) }))
        .where('id', '=', ctx.params.id)
        .where('recipient_id', '=', ctx.principal.id)
        .returningAll()
        .executeTakeFirst()
      if (!row) throw problems.notFound()
      return { status: 200, body: toNotification(row) }
    },

    async markAllNotificationsRead(ctx) {
      const r = await ctx.db.updateTable('notifications.notifications').set({ read_at: new Date() }).where('recipient_id', '=', ctx.principal.id).where('read_at', 'is', null).executeTakeFirst()
      return { status: 200, body: { updated: Number(r.numUpdatedRows) } }
    },
  },
}
