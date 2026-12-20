import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import type { Db } from './db.js'
import { writeAudit } from './audit.js'
import { INBOX_ERROR_PATTERN } from './errors.js'

// Dead letter fronta a její přehrání nástrojem replay-cli (ADR-135). Replay není operace API. Spouští ho admin
// s přístupem k nasazení jako Job v image API, každé přehrání se audituje s uživatelem CRM a důvodem.

export const REPLAY_AUDIT_ACTION = 'platform.dead_letter_replayed'
export const CLOSE_AUDIT_ACTION = 'platform.dead_letter_closed'
// Oprávnění operátora replay a close z katalogu rolí, ne pevná role (ADR-158). Drží ho role admin a nejde jí odebrat,
// jiné roli ho přidá jen schválení druhou osobou (ADR-78).
export const REPLAY_PERMISSION = 'crm:settings:admin'

export type DeadLetter = {
  handler: string
  event_id: string
  // Typ, verze a čas události. Null, když řádek outboxu chybí, protože ho smazal úklid před opravou podle ADR-135.
  type: string | null
  version: number | null
  occurred_at: string | null
  attempts: number
  error_code: string | null
  event_retained: boolean
}

// Kód chyby z last_error bez textu výjimky (ADR-142). Relay ukládá jen typ, kód a id pokusu. Řádek zapsaný starým
// podem před vydáním 1 úkolu B6 může nést text výjimky, ten se vypíše jako unclassified. Vydání 2 takové hodnoty
// vyprázdní a omezení CHECK je pak nepustí (docs/provoz/technicka-uloziste.md).
export function safeErrorCode(lastError: string | null): string | null {
  if (lastError === null) return null
  return INBOX_ERROR_PATTERN.test(lastError) ? lastError : 'unclassified'
}

// Položky dead letter fronty bez dat události, nejstarší napřed.
export async function listDeadLetters(db: Db, filter: { handler?: string; limit?: number } = {}): Promise<DeadLetter[]> {
  let q = db
    .selectFrom('platform.inbox as i')
    .leftJoin('platform.outbox as o', 'o.event_id', 'i.event_id')
    .select(['i.handler', 'i.event_id', 'i.attempts', 'i.last_error', 'o.type', 'o.version', 'o.occurred_at'])
    .select(sql<boolean>`o.event_id IS NOT NULL`.as('event_retained'))
    .where('i.status', '=', 'dead')
  if (filter.handler) q = q.where('i.handler', '=', filter.handler)
  const rows = await q.orderBy('o.occurred_at', 'asc').orderBy('i.handler').orderBy('i.event_id').limit(filter.limit ?? 1000).execute()
  return rows.map((r) => ({
    handler: r.handler,
    event_id: r.event_id,
    type: r.type,
    version: r.version,
    occurred_at: r.occurred_at ? new Date(r.occurred_at).toISOString() : null,
    attempts: r.attempts,
    error_code: safeErrorCode(r.last_error),
    event_retained: r.event_retained,
  }))
}

// Počet položek dead podle odběratele pro metriku crm_inbox_dead (ADR-135).
export async function countDeadLetters(db: Db): Promise<{ handler: string; count: number }[]> {
  const rows = await sql<{ handler: string; n: string }>`
    SELECT handler, count(*) AS n FROM platform.inbox WHERE status = 'dead' GROUP BY handler ORDER BY handler`.execute(db)
  return rows.rows.map((r) => ({ handler: r.handler, count: Number(r.n) }))
}

export type OperatorCheck = 'ok' | 'invalid_id' | 'unknown_user' | 'inactive_user' | 'not_permitted'

// Operátor replay je aktivní uživatel CRM (stav z Keycloaku, ADR-138), jehož role mají oprávnění REPLAY_PERMISSION.
export async function checkOperator(db: Db, userId: string, roleHas: (role: string, permission: string) => Promise<boolean>): Promise<OperatorCheck> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId)) return 'invalid_id'
  const user = await db.selectFrom('platform.users').select(['roles', 'active']).where('id', '=', userId).executeTakeFirst()
  if (!user) return 'unknown_user'
  if (!user.active) return 'inactive_user'
  for (const role of user.roles) if (await roleHas(role, REPLAY_PERMISSION)) return 'ok'
  return 'not_permitted'
}

// Odmítnutí operátora se audituje stejně jako každé odmítnutí 403 (ADR-149). Neplatné id do auditu nepatří.
export async function auditDeniedOperator(db: Db, userId: string, check: OperatorCheck, correlationId: string, action = REPLAY_AUDIT_ACTION) {
  if (check === 'ok' || check === 'invalid_id') return
  await writeAudit(db, { actorType: 'user', actorId: userId, action, outcome: 'denied', entityType: 'inbox', entityId: null, changedFields: [], reason: check, correlationId })
}

export type ReplaySelection = { handler: string; eventIds: string[] } | { handler: string; all: true }
export type ReplayItem = { handler: string; event_id: string }
export type ReplayResult = {
  correlation_id: string
  replayed: ReplayItem[]
  orphaned: ReplayItem[]
  rejected: (ReplayItem & { reason: 'unknown_handler' | 'not_dead' })[]
}

export type ReplayOptions = {
  // Názvy odběratelů v aktuálním registru (eventHandlersOf). Neznámý odběratel by zůstal ve stavu failed navždy.
  knownHandlers: ReadonlySet<string>
  actorId: string
  reason: string
  correlationId?: string
}

// Vrátí zvolené položky ze stavu dead do failed, každou událost v jedné transakci. Zámek řádku outboxu drží i relay
// při zápisu výsledku doručení, takže se replay a doručení nepřekryjí. U už doručené události se nové doručení omezí
// na zvolené odběratele přes redelivery_handlers. Položka, která už není dead, se nezmění, takže opakovaný běh je bezpečný.
// Události výběru: zvolené, nebo všechny položky dead odběratele v okamžiku spuštění.
async function selectedEvents(db: Db, selection: ReplaySelection): Promise<string[]> {
  if (!('all' in selection)) return [...new Set(selection.eventIds)]
  const rows = await db.selectFrom('platform.inbox').select('event_id').where('handler', '=', selection.handler).where('status', '=', 'dead').orderBy('event_id').execute()
  return rows.map((r) => r.event_id)
}

export async function replayDeadLetters(db: Db, selection: ReplaySelection, opts: ReplayOptions): Promise<ReplayResult> {
  const correlationId = opts.correlationId ?? `replay:${randomUUID()}`
  const result: ReplayResult = { correlation_id: correlationId, replayed: [], orphaned: [], rejected: [] }
  const { handler } = selection
  const eventIds = await selectedEvents(db, selection)
  if (!opts.knownHandlers.has(handler)) {
    for (const event_id of eventIds) result.rejected.push({ handler, event_id, reason: 'unknown_handler' })
    return result
  }
  for (const eventId of eventIds) {
    const item = { handler, event_id: eventId }
    const outcome = await db.transaction().execute(async (tx) => {
      const outbox = await sql<{ published: boolean; redelivery_handlers: string[] | null }>`
        SELECT published_at IS NOT NULL AS published, redelivery_handlers FROM platform.outbox WHERE event_id = ${eventId} FOR UPDATE`.execute(tx)
      const inbox = await sql<{ status: string }>`
        SELECT status FROM platform.inbox WHERE handler = ${handler} AND event_id = ${eventId} FOR UPDATE`.execute(tx)
      if (inbox.rows[0]?.status !== 'dead') return 'not_dead' as const
      const event = outbox.rows[0]
      if (!event) return 'orphaned' as const
      await tx.updateTable('platform.inbox').set({ status: 'failed', attempts: 0, last_error: null, processed_at: null }).where('handler', '=', handler).where('event_id', '=', eventId).execute()
      const targets = (list: string[] | null) => [...new Set([...(list ?? []), handler])]
      if (event.published) {
        // Doručená událost: znovu ji dostanou jen zvolení odběratelé a odstup pokusů začne od nuly.
        await tx
          .updateTable('platform.outbox')
          .set({ published_at: null, lease_until: null, attempts: 0, redelivery_handlers: targets(event.redelivery_handlers) })
          .where('event_id', '=', eventId)
          .execute()
      } else if (event.redelivery_handlers) {
        // Událost se ještě doručuje po dřívějším replay: přidá se další zvolený odběratel.
        await tx.updateTable('platform.outbox').set({ redelivery_handlers: targets(event.redelivery_handlers) }).where('event_id', '=', eventId).execute()
      }
      // Nedoručenou událost bez omezení relay doručí všem odběratelům, kteří ji ještě nezpracovali, tedy i přehranému.
      await writeAudit(tx, {
        actorType: 'user',
        actorId: opts.actorId,
        action: REPLAY_AUDIT_ACTION,
        entityType: 'inbox',
        entityId: `${handler}:${eventId}`,
        changedFields: ['status', 'attempts', 'last_error'],
        reason: opts.reason,
        correlationId,
      })
      return 'replayed' as const
    })
    if (outcome === 'replayed') result.replayed.push(item)
    else if (outcome === 'orphaned') result.orphaned.push(item)
    else result.rejected.push({ ...item, reason: 'not_dead' })
  }
  return result
}

export type CloseCause = 'orphaned' | 'unknown_handler'
export type CloseResult = {
  correlation_id: string
  closed: (ReplayItem & { cause: CloseCause })[]
  rejected: (ReplayItem & { reason: 'replayable' | 'not_dead' })[]
}

// Uzavře položky dead, které nejde přehrát (ADR-158): událost v outboxu už neexistuje, nebo odběratel není v registru.
// Přehratelnou položku odmítne, ta se má přehrát. Řádek zůstává ve stavu closed s časem a kódem příčiny, last_error
// se vynuluje, protože může nést text výjimky (ADR-142). Audit nese kód příčiny a text důvodu operátora.
// Uzavřená položka se nepočítá do crm_inbox_dead a nedrží událost před úklidem. Opakovaný běh nic nezmění.
export async function closeDeadLetters(db: Db, selection: ReplaySelection, opts: ReplayOptions): Promise<CloseResult> {
  const correlationId = opts.correlationId ?? `close:${randomUUID()}`
  const result: CloseResult = { correlation_id: correlationId, closed: [], rejected: [] }
  const { handler } = selection
  const known = opts.knownHandlers.has(handler)
  for (const eventId of await selectedEvents(db, selection)) {
    const item = { handler, event_id: eventId }
    const outcome = await db.transaction().execute(async (tx) => {
      const outbox = await sql`SELECT 1 FROM platform.outbox WHERE event_id = ${eventId} FOR UPDATE`.execute(tx)
      const inbox = await sql<{ status: string }>`
        SELECT status FROM platform.inbox WHERE handler = ${handler} AND event_id = ${eventId} FOR UPDATE`.execute(tx)
      if (inbox.rows[0]?.status !== 'dead') return 'not_dead' as const
      const cause: CloseCause | null = !known ? 'unknown_handler' : outbox.rows.length ? null : 'orphaned'
      if (!cause) return 'replayable' as const
      await tx
        .updateTable('platform.inbox')
        .set({ status: 'closed', closed_at: new Date(), close_cause: cause, last_error: null })
        .where('handler', '=', handler)
        .where('event_id', '=', eventId)
        .execute()
      await writeAudit(tx, {
        actorType: 'user',
        actorId: opts.actorId,
        action: CLOSE_AUDIT_ACTION,
        entityType: 'inbox',
        entityId: `${handler}:${eventId}`,
        changedFields: ['status', 'closed_at', 'close_cause', 'last_error'],
        // Kód příčiny napřed, za ním text operátora. Audit jiné pole pro kód nemá.
        reason: `${cause}: ${opts.reason}`,
        correlationId,
      })
      return cause
    })
    if (outcome === 'not_dead' || outcome === 'replayable') result.rejected.push({ ...item, reason: outcome })
    else result.closed.push({ ...item, cause: outcome })
  }
  return result
}
