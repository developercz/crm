import { randomUUID } from 'node:crypto'
import type { Selectable } from 'kysely'
import { implement, replayById, type ModuleDefinition, type RequestContext } from '../../platform/modules.js'
import type { Database, Db, Tx } from '../../platform/db.js'
import { etag, requireVersion } from '../../platform/http.js'
import { msg, ProblemError, problems } from '../../platform/problem.js'
import { writeAudit } from '../../platform/audit.js'
import { requireActiveUsers } from '../../platform/users.js'
import { activeUserIds } from '../../platform/custom-fields.js'
import { INTEGRATION_DAILY_KEY, integrationClientsPort, type IntegrationClientRecord, type IntegrationClients } from '../../platform/integration-clients.js'
import type { DataScope } from '../../platform/permissions.js'
import { resolveLegalEntity } from '../core/legal-entities.js'
import { erasureParticipantsPort } from '../privacy/ports.js'
import { erasureNoticeHandler, erasureNoticeOperations, erasureParticipants, erasureWaiverOperations, overdueConfirmationsGauge, overdueConfirmationsJob, PARTICIPATE, waiverReplay } from './erasure.js'
import { currentSuspensions, recordStatusChange, type CurrentSuspension } from './suspensions.js'

// Modul integrations (ADR-214 až ADR-216). Registr integračních klientů: oprávnění, rozsah dat, právní subjekt, stav,
// vlastník a kvóty. Klienta v Keycloaku zakládá Terraform s revizí druhou osobou (docs/provoz/integrace.md), CRM ho
// za běhu nezakládá a tajemství klienta nikdy nevidí. Kill switch modulu odmítne každý požadavek klienta odpovědí 503.

type Row = Selectable<Database['integrations.clients']>

export function toRecord(r: Row): IntegrationClientRecord {
  return {
    id: r.id,
    name: r.name,
    keycloakClientId: r.keycloak_client_id,
    status: r.status as IntegrationClientRecord['status'],
    permissions: r.permissions,
    dataScope: r.data_scope as DataScope,
    legalEntityId: r.legal_entity_id,
    ownerId: r.owner_id,
    quotaPerMinute: r.quota_per_minute,
    quotaBurst: r.quota_burst,
    dailyLimit: r.daily_limit,
    serviceAccountSub: r.service_account_sub,
    erasureParticipant: r.erasure_participant,
  }
}

// suspension je trvající pozastavení klienta z registru období (ADR-257), u aktivního klienta chybí.
function toClient(r: Row, suspension: CurrentSuspension | undefined) {
  const time = (d: Date | null) => (d ? new Date(d).toISOString() : null)
  const suspended = r.status === 'suspended' ? suspension : undefined
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    keycloak_client_id: r.keycloak_client_id,
    status: r.status,
    permissions: [...r.permissions].sort(),
    data_scope: r.data_scope,
    legal_entity_id: r.legal_entity_id,
    owner_id: r.owner_id,
    quota_per_minute: r.quota_per_minute,
    quota_burst: r.quota_burst,
    daily_limit: r.daily_limit,
    erasure_participant: r.erasure_participant,
    service_account_bound: r.service_account_sub !== null,
    last_used_at: time(r.last_used_at),
    suspended_at: suspended ? suspended.suspended_at.toISOString() : null,
    suspended_by: suspended?.suspended_by ?? null,
    created_by: r.created_by,
    created_at: new Date(r.created_at).toISOString(),
    changed_by: r.changed_by,
    changed_at: time(r.changed_at),
    version: r.version,
  }
}

// Klient podle id pro jiné moduly, například pro webhooky (ADR-217). Modul webhooks registr nečte přímo (ADR-37).
export async function integrationClient(db: Db | Tx, id: string): Promise<IntegrationClientRecord | null> {
  const r = await db.selectFrom('integrations.clients').selectAll().where('id', '=', id).executeTakeFirst()
  return r ? toRecord(r) : null
}

// Klienti podle id hromadně, pro doručování webhooků.
export async function integrationClients(db: Db | Tx, ids: string[]): Promise<Map<string, IntegrationClientRecord>> {
  if (!ids.length) return new Map()
  const rows = await db.selectFrom('integrations.clients').selectAll().where('id', 'in', ids).execute()
  return new Map(rows.map((r) => [r.id, toRecord(r)]))
}

// Oprávnění klienta jsou jen necitlivá oprávnění operací pro integrace, jinak 422 (ADR-215). Citlivé oprávnění by vyžadovalo
// schválení druhou osobou (ADR-78), které pro klienty zatím není, proto se nepřiřadí vůbec.
function checkPermissions(ctx: RequestContext, permissions: string[]) {
  const assignable = new Set(assignableOf(ctx))
  const bad = permissions.filter((p) => !assignable.has(p))
  if (bad.length) throw problems.validation([{ field: 'permissions', message: msg('api.integrations.opravneni_neprirazitelna', { permissions: bad }) }])
}

const assignableOf = (ctx: RequestContext) => ctx.integrationPermissions

// Účastník výmazu potřebuje oprávnění crm:privacy:participate, jinak by události výmazu ani potvrzení nedostal (ADR-232).
function checkParticipant(participant: boolean, permissions: string[]) {
  if (participant && !permissions.includes(PARTICIPATE)) {
    throw problems.validation([{ field: 'erasure_participant', message: msg('api.integrations.ucastnik_bez_opravneni', { permission: PARTICIPATE }) }])
  }
}

async function clientBody(db: Db | Tx, r: Row) {
  return toClient(r, (await currentSuspensions(db, [r.id])).get(r.id))
}

async function load(ctx: RequestContext, id: string, forUpdate = false): Promise<Row> {
  let q = ctx.db.selectFrom('integrations.clients').selectAll().where('id', '=', id)
  if (forUpdate) q = q.forUpdate()
  const r = await q.executeTakeFirst()
  if (!r) throw problems.notFound()
  return r
}

// Rozpoznání klienta z tokenu (ADR-214). Registrovaný klient podle azp, token účtu služby s nárokem client_id bez záznamu
// v registru je neznámý klient. Svázaný klient s jiným sub je jiný účet služby, například po znovuzaložení klienta
// v Keycloaku, a odmítne se, dokud správce vazbu nezruší novým záznamem.
export const clientRegistry: IntegrationClients = {
  async resolve(db, user) {
    const ids = [...new Set([user.clientId, user.serviceClientId].filter((x): x is string => !!x))]
    const rows = ids.length ? await db.selectFrom('integrations.clients').selectAll().where('keycloak_client_id', 'in', ids).execute() : []
    const row = rows.find((r) => r.keycloak_client_id === user.clientId) ?? rows[0]
    if (!row) return user.serviceClientId ? { kind: 'unknown', clientId: user.serviceClientId } : { kind: 'user' }
    const client = toRecord(row)
    if (client.serviceAccountSub && client.serviceAccountSub !== user.id) return { kind: 'subject_mismatch', client }
    return { kind: 'client', client }
  },
  async ownerActive(db, client) {
    return (await activeUserIds(db, [client.ownerId])).has(client.ownerId)
  },
  // Čas posledního použití nejvýš jednou za minutu, aby každý požadavek nezapisoval. Vazba na účet služby jen poprvé.
  async get(db, id) {
    return integrationClient(db, id)
  },
  async touch(db, client, sub) {
    await db
      .updateTable('integrations.clients')
      .set((eb) => ({ last_used_at: new Date(), service_account_sub: eb.fn.coalesce('service_account_sub', eb.val(sub)) }))
      .where('id', '=', client.id)
      .where((eb) => eb.or([eb('last_used_at', 'is', null), eb('last_used_at', '<', new Date(Date.now() - 60_000)), eb('service_account_sub', 'is', null)]))
      .execute()
  },
}

export function createIntegrationsModule(): ModuleDefinition {
  return {
    id: 'integrations',
    category: 'extension',
    // Na soukromí závisí jen kvůli implementaci volitelného portu účastníků výmazu (ADR-233).
    dependsOn: ['platform', 'core', 'privacy'],
    migrations: 'integrations',
    personalData: false,
    erasurePhase: null,
    implements: [implement(integrationClientsPort, clientRegistry), implement(erasureParticipantsPort, erasureParticipants)],
    eventHandlers: [erasureNoticeHandler],
    gauges: [overdueConfirmationsGauge],
    jobs: [overdueConfirmationsJob],
    anonymization: {
      personal: {},
      safe: [
        'integrations.clients.name',
        'integrations.clients.description',
        'integrations.clients.keycloak_client_id',
        'integrations.clients.status',
        'integrations.clients.permissions',
        'integrations.clients.data_scope',
        'integrations.erasure_notices.status',
        'integrations.erasure_notices.release_cause',
        'integrations.erasure_notices.records',
        'integrations.erasure_confirmations.status',
        'integrations.erasure_confirmations.counts',
        'integrations.erasure_confirmations.waiver_reason',
        'integrations.client_suspensions.origin',
      ],
    },
    replays: { createIntegrationClient: replayById('getIntegrationClient'), confirmErasureNotice: replayById('getErasureNotice'), waiveErasureConfirmation: waiverReplay },
    operations: {
      ...erasureNoticeOperations,
      ...erasureWaiverOperations,

      async getIntegrationClientSelf(ctx) {
        const c = ctx.principal.integrationClient
        if (ctx.principal.kind !== 'client' || !c) throw problems.notFound()
        const [perMinute, burst, daily] = await Promise.all([
          c.quotaPerMinute ?? ctx.policies.get<number>('integration_quota_per_minute'),
          c.quotaBurst ?? ctx.policies.get<number>('integration_quota_burst'),
          c.dailyLimit ?? ctx.policies.get<number>('integration_daily_limit'),
        ])
        const [today] = await ctx.dailyQuota.history(INTEGRATION_DAILY_KEY, c.id, 1)
        return {
          status: 200,
          body: {
            id: c.id,
            name: c.name,
            status: 'active',
            permissions: [...ctx.principal.permissions].sort(),
            data_scope: c.dataScope,
            legal_entity_id: c.legalEntityId,
            erasure_participant: c.erasureParticipant,
            quota: { per_minute: perMinute, burst, daily_limit: daily },
            used_today: today?.requests ?? 0,
          },
        }
      },

      async listIntegrationClients(ctx) {
        let q = ctx.db.selectFrom('integrations.clients').selectAll()
        if (ctx.query.status) q = q.where('status', '=', ctx.query.status)
        const rows = await q.orderBy('name').orderBy('id').execute()
        const suspensions = await currentSuspensions(ctx.db, rows.filter((r) => r.status === 'suspended').map((r) => r.id))
        return { status: 200, body: { items: rows.map((r) => toClient(r, suspensions.get(r.id))), assignable_permissions: assignableOf(ctx) } }
      },

      async getIntegrationClient(ctx) {
        const r = await load(ctx, ctx.params.id)
        return { status: 200, body: await clientBody(ctx.db, r), headers: { ETag: etag(r.version) } }
      },

      async createIntegrationClient(ctx) {
        const b = ctx.body
        const tx = ctx.db as Tx
        checkPermissions(ctx, b.permissions)
        checkParticipant(b.erasure_participant ?? false, b.permissions)
        await requireActiveUsers(tx, [{ field: 'owner_id', id: b.owner_id }])
        const legalEntityId = await resolveLegalEntity(tx, b.legal_entity_id, null)
        const taken = await tx.selectFrom('integrations.clients').select('id').where('keycloak_client_id', '=', b.keycloak_client_id).executeTakeFirst()
        if (taken) throw new ProblemError(409, 'conflict', msg('api.integrations.klient_existuje'))
        const row = await tx
          .insertInto('integrations.clients')
          .values({
            id: randomUUID(),
            name: b.name,
            description: b.description ?? null,
            keycloak_client_id: b.keycloak_client_id,
            status: 'active',
            permissions: [...new Set<string>(b.permissions)].sort(),
            data_scope: b.data_scope,
            legal_entity_id: legalEntityId,
            owner_id: b.owner_id,
            quota_per_minute: b.quota_per_minute ?? null,
            quota_burst: b.quota_burst ?? null,
            daily_limit: b.daily_limit ?? null,
            erasure_participant: b.erasure_participant ?? false,
            service_account_sub: null,
            last_used_at: null,
            created_by: ctx.principal.id,
            changed_by: null,
            changed_at: null,
          })
          .returningAll()
          .executeTakeFirstOrThrow()
        await writeAudit(tx, { actorType: 'user', actorId: ctx.principal.id, action: 'integration.client_created', entityType: 'integration_client', entityId: row.id, changedFields: ['permissions', 'data_scope', 'owner_id', 'status', ...(b.erasure_participant ? ['erasure_participant'] : [])], correlationId: ctx.correlationId })
        return { status: 201, body: toClient(row, undefined), headers: { ETag: etag(row.version) } }
      },

      async updateIntegrationClient(ctx) {
        const tx = ctx.db as Tx
        const r = await load(ctx, ctx.params.id, true)
        requireVersion(ctx.ifMatch, r.version)
        const b = ctx.body
        const changes: Record<string, unknown> = {}
        for (const k of ['name', 'description', 'status', 'data_scope', 'legal_entity_id', 'owner_id', 'quota_per_minute', 'quota_burst', 'daily_limit', 'erasure_participant'] as const) {
          if (b[k] !== undefined && b[k] !== r[k]) changes[k] = b[k]
        }
        if (b.permissions !== undefined) {
          checkPermissions(ctx, b.permissions)
          const next = [...new Set<string>(b.permissions)].sort()
          if (next.join() !== [...r.permissions].sort().join()) changes.permissions = next
        }
        checkParticipant((changes.erasure_participant as boolean | undefined) ?? r.erasure_participant, (changes.permissions as string[] | undefined) ?? r.permissions)
        if (changes.owner_id) await requireActiveUsers(tx, [{ field: 'owner_id', id: changes.owner_id as string }])
        if (changes.legal_entity_id) await resolveLegalEntity(tx, changes.legal_entity_id as string, null)
        if (!Object.keys(changes).length) return { status: 200, body: await clientBody(tx, r), headers: { ETag: etag(r.version) } }
        const at = new Date()
        const row = await tx
          .updateTable('integrations.clients')
          .set({ ...changes, changed_by: ctx.principal.id, changed_at: at, version: r.version + 1 })
          .where('id', '=', r.id)
          .returningAll()
          .executeTakeFirstOrThrow()
        // Kdo klienta pozastavil, potvrzení výmazu neprominí (ADR-257). Období se zapíše ve stejné transakci jako stav.
        if (changes.status) await recordStatusChange(tx, r.id, changes.status as 'active' | 'suspended', ctx.principal.id, at)
        const action = changes.status === 'suspended' ? 'integration.client_suspended' : changes.status === 'active' ? 'integration.client_activated' : 'integration.client_updated'
        await writeAudit(tx, { actorType: 'user', actorId: ctx.principal.id, action, entityType: 'integration_client', entityId: r.id, changedFields: Object.keys(changes).sort(), reason: b.reason ?? null, correlationId: ctx.correlationId })
        return { status: 200, body: await clientBody(tx, row), headers: { ETag: etag(row.version) } }
      },

      async getIntegrationClientUsage(ctx) {
        const r = await load(ctx, ctx.params.id)
        const c = toRecord(r)
        const [perMinute, burst, daily] = await Promise.all([
          c.quotaPerMinute ?? ctx.policies.get<number>('integration_quota_per_minute'),
          c.quotaBurst ?? ctx.policies.get<number>('integration_quota_burst'),
          c.dailyLimit ?? ctx.policies.get<number>('integration_daily_limit'),
        ])
        const days = await ctx.dailyQuota.history(INTEGRATION_DAILY_KEY, c.id, ctx.query.days)
        return { status: 200, body: { client_id: c.id, quota: { per_minute: perMinute, burst, daily_limit: daily }, days } }
      },
    },
  }
}

