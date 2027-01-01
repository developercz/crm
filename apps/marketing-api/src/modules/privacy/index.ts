import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { writeAudit } from '../../platform/audit.js'
import { json, type Db, type TenantTx } from '../../platform/db.js'
import { acrossTenants } from '../../platform/observability.js'
import { etag, requireVersion } from '../../platform/http.js'
import { JournalRejected, type Journals } from '../../platform/journal.js'
import type { Metrics } from '../../platform/metrics.js'
import { msg, problems } from '../../platform/problem.js'
import type { ApiContext, ModuleDefinition } from '../../platform/modules.js'
import type { PolicyReader } from '../../platform/policies.js'
import { decodeCursor, encodeCursor } from '../cursor.js'
import type { AudiencePort } from '../audience/index.js'
import type { ConsentPort } from '../consent/index.js'
import type { DeliveryPort } from '../delivery/index.js'
import type { TrackingPort } from '../tracking/index.js'

// Výmaz v Marketingu (ADR-225, ADR-244, ADR-269). Modul vlastní průběh výmazu, žádosti o výmaz odběratele bez vazby
// na CRM a deník výmazů, data maže přes porty modulů, které je vlastní. Adresa zůstane jen jako klíčovaný otisk
// v potlačovacím seznamu (stanovisko P7). Důkazy souhlasu bez adresy zůstávají do stanoviska P6.

export type ErasureCounts = { subscribers: number; consent_states: number; doi_requests: number; crm_records: number }
export type LocalErasureCounts = { subscribers: number; consent_states: number; doi_requests: number; attributes: number }

export type ErasureEntry = {
  schema_version: 1
  entry_id: string
  tenant_id: string
  occurred_at: string
  // crm výmaz podle oznámení z CRM (ADR-244), marketing schválená žádost v Marketingu (ADR-269).
  origin: 'crm' | 'marketing'
  request_id: string
  subscriber_ids: string[]
  suppression_hashes: string[]
  crm_records: { record_type: 'contact' | 'lead'; record_id: string }[]
  counts: ErasureCounts
}

export type PrivacyPort = {
  // Vymaže odběratele žádosti z CRM v transakci volajícího a zapíše položku deníku výmazů před potvrzením.
  // extraHashes jsou otisky adres zahrnutých záznamů CRM, které Marketing zná jen z kopie (adresa bez odběratele).
  erase(tx: TenantTx, input: { requestId: string; subscriberIds: string[]; extraHashes: Buffer[]; crmRecords: ErasureEntry['crm_records']; crmRecordsDeleted: number }): Promise<ErasureCounts>
  // Přehraje položku deníku po obnově ze zálohy. Idempotentní podle id položky (ADR-243).
  replay(tx: TenantTx, entry: ErasureEntry): Promise<'applied' | 'already_applied'>
  // Počet čekajících žádostí po lhůtě pro metriku s alertem (ADR-270).
  overdueRequests(tx: TenantTx): Promise<number>
}

export const REASON_CODES = ['subject_request', 'objection', 'unlawful_processing', 'retention_expired'] as const
export const REJECTION_CODES = ['identity_not_verified', 'legal_retention', 'duplicate_request'] as const

type RequestRow = {
  id: string
  subscriber_id: string
  state: string
  reason_code: string
  requested_by: string
  requested_at: Date
  due_at: Date
  decided_by: string | null
  decided_at: Date | null
  rejection_code: string | null
  counts: unknown
  version: number
}

const REQUEST_COLUMNS = ['id', 'subscriber_id', 'state', 'reason_code', 'requested_by', 'requested_at', 'due_at', 'decided_by', 'decided_at', 'rejection_code', 'counts', 'version'] as const

export function privacyModule(deps: { db: Db; journals: Journals; policies: PolicyReader; metrics: Metrics | null; audience: AudiencePort; consent: ConsentPort; delivery: DeliveryPort; tracking: TrackingPort }): { module: ModuleDefinition; port: PrivacyPort } {
  const wipe = async (tx: TenantTx, subscriberIds: string[], hashes: Buffer[]) => {
    const subs = await deps.audience.getMany(tx, subscriberIds)
    const all = new Map<string, Buffer>()
    for (const h of [...hashes, ...subs.flatMap((s) => (s.emailHash ? [s.emailHash] : []))]) all.set(h.toString('hex'), h)
    // Odběratel s adresou ze zahrnutého záznamu CRM, i když nemá odkaz na CRM (přihlásil se formulářem).
    for (const s of await deps.audience.findByHashes(tx, [...all.values()])) if (!subscriberIds.includes(s.id)) subscriberIds = [...subscriberIds, s.id]
    const consent = await deps.consent.eraseFor(tx, subscriberIds)
    // Události měření se smažou a zprávy odpojí, tokeny v doručených zprávách už nic nezapíšou (ADR-295).
    await deps.tracking.eraseFor(tx, subscriberIds)
    for (const h of all.values()) {
      await deps.delivery.suppress(tx, h, 'erasure', null)
      await deps.delivery.forgetHash(tx, h)
    }
    const erased = await deps.audience.erase(tx, subscriberIds)
    return { subscriberIds, hashes: [...all.keys()], erased, consent }
  }

  // Položka deníku výmazů se zapíše před potvrzením transakce. Selhání úložiště transakci zruší (503), aby výmaz
  // nezůstal bez položky, kterou obnova ze zálohy přehraje (ADR-148, ADR-244 bod 3).
  const journal = async (entry: ErasureEntry) => {
    try {
      await deps.journals.write('erasure', entry)
    } catch (e) {
      if (e instanceof JournalRejected) throw problems.journalUnavailable()
      throw e
    }
  }

  const port: PrivacyPort = {
    async erase(tx, input) {
      const r = await wipe(tx, input.subscriberIds, input.extraHashes)
      const counts: ErasureCounts = { subscribers: r.erased.subscribers, consent_states: r.consent.consentStates, doi_requests: r.consent.doiRequests, crm_records: input.crmRecordsDeleted }
      const entry: ErasureEntry = {
        schema_version: 1,
        entry_id: randomUUID(),
        tenant_id: tx.tenantId,
        occurred_at: new Date().toISOString(),
        origin: 'crm',
        request_id: input.requestId,
        subscriber_ids: r.subscriberIds,
        suppression_hashes: r.hashes,
        crm_records: input.crmRecords,
        counts,
      }
      await tx.insertInto('privacy.erasures').values({ tenant_id: tx.tenantId, request_id: input.requestId, origin: 'crm', subscriber_ids: r.subscriberIds, counts: json(counts), journal_entry_id: entry.entry_id }).execute()
      await journal(entry)
      return counts
    },
    async replay(tx, entry) {
      const done = await tx.selectFrom('privacy.erasures').select('id').where('journal_entry_id', '=', entry.entry_id).executeTakeFirst()
      const local = await tx.selectFrom('privacy.erasure_requests').select('id').where('journal_entry_id', '=', entry.entry_id).executeTakeFirst()
      if (done || local) return 'already_applied'
      const r = await wipe(tx, entry.subscriber_ids, entry.suppression_hashes.map((h) => Buffer.from(h, 'hex')))
      await tx
        .insertInto('privacy.erasures')
        .values({ tenant_id: tx.tenantId, request_id: entry.request_id, origin: 'journal_replay', subscriber_ids: r.subscriberIds, counts: json({ subscribers: r.erased.subscribers, consent_states: r.consent.consentStates, doi_requests: r.consent.doiRequests, crm_records: 0 }), journal_entry_id: entry.entry_id })
        .execute()
      // Obnova vrátila žádost z Marketingu do stavu před schválením. Výmaz proběhl, žádost se uzavře jako dokončená
      // s údaji z deníku, aby ji nikdo neschvaloval znovu.
      if (entry.origin === 'marketing') {
        await tx
          .updateTable('privacy.erasure_requests')
          .set((eb) => ({ state: 'completed', decided_at: new Date(entry.occurred_at), decided_by: sql<string>`coalesce(decided_by, 'journal_replay')`, journal_entry_id: entry.entry_id, counts: json({ subscribers: r.erased.subscribers, consent_states: r.consent.consentStates, doi_requests: r.consent.doiRequests, attributes: r.erased.attributes }), version: eb('version', '+', 1) }))
          .where('id', '=', entry.request_id)
          .where('state', '=', 'pending')
          .execute()
        await deps.audience.unlock(tx, entry.request_id)
      }
      return 'applied'
    },
    async overdueRequests(tx) {
      const r = await tx.selectFrom('privacy.erasure_requests').select((eb) => eb.fn.countAll<string>().as('n')).where('state', '=', 'pending').where('due_at', '<', new Date()).executeTakeFirstOrThrow()
      return Number(r.n)
    },
  }

  const body = async (tx: TenantTx, rows: RequestRow[]) => {
    const subs = new Map((await deps.audience.getMany(tx, rows.map((r) => r.subscriber_id))).map((s) => [s.id, s]))
    const now = Date.now()
    return rows.map((r) => ({
      id: r.id,
      subscriber_id: r.subscriber_id,
      email: subs.get(r.subscriber_id)?.email ?? null,
      state: r.state,
      reason_code: r.reason_code,
      requested_by: r.requested_by,
      requested_at: r.requested_at.toISOString(),
      due_at: r.due_at.toISOString(),
      overdue: r.state === 'pending' && r.due_at.getTime() < now,
      decided_by: r.decided_by,
      decided_at: r.decided_at?.toISOString() ?? null,
      rejection_code: r.rejection_code,
      counts: r.counts ?? null,
      version: r.version,
    }))
  }
  const one = async (tx: TenantTx, row: RequestRow) => (await body(tx, [row]))[0]!

  const load = async (ctx: ApiContext, forUpdate = false) => {
    let q = ctx.tx.selectFrom('privacy.erasure_requests').select([...REQUEST_COLUMNS]).where('id', '=', String(ctx.params.id))
    if (forUpdate) q = q.forUpdate()
    const row = (await q.executeTakeFirst()) as RequestRow | undefined
    if (!row) throw problems.notFound()
    return row
  }

  // Odmítnutí podle pravidla o druhé osobě je 403 s auditem u žádosti (ADR-149). Audit zapíše aplikace mimo transakci
  // operace, protože ta se odmítnutím zruší.
  const denied = (row: RequestRow, key: string) => problems.forbiddenRule(msg(key), { type: 'erasure_request', id: row.id })

  const decide = async (ctx: ApiContext, row: RequestRow, set: Record<string, unknown>, action: string, changedFields: string[] = []) => {
    const updated = (await ctx.tx
      .updateTable('privacy.erasure_requests')
      .set((eb) => ({ ...set, decided_by: ctx.principal.id, decided_at: new Date(), version: eb('version', '+', 1) }))
      .where('id', '=', row.id)
      .returning([...REQUEST_COLUMNS])
      .executeTakeFirstOrThrow()) as RequestRow
    await writeAudit(ctx.tx, { actorType: 'user', actorId: ctx.principal.id, action, entityType: 'erasure_request', entityId: row.id, changedFields, correlationId: ctx.correlationId })
    deps.metrics?.erasureRequests.inc({ outcome: String(set.state) })
    return { status: 200, body: await one(ctx.tx, updated), headers: { ETag: etag(updated.version) } }
  }

  const pendingOnly = (row: RequestRow) => {
    if (row.state !== 'pending') throw problems.conflict(msg('api.privacy.zadost_vyrizena'))
  }

  // Odběratel propojený s CRM se maže jen žádostí v CRM (ADR-225 bod 1). Zámek výmazem z CRM má přednost.
  const assertLocalSubscriber = async (tx: TenantTx, subscriberId: string, ownRequestId: string | null) => {
    const sub = await deps.audience.get(tx, subscriberId)
    if (!sub) throw problems.notFound()
    if (sub.status === 'erased') throw problems.conflict(msg('api.consent.odberatel_vymazan'))
    if (sub.crmContactId || sub.crmLeadId) throw problems.conflict(msg('api.privacy.spravuje_crm'))
    const locks = await deps.audience.locksOf(tx, sub.id)
    if (locks.some((l) => l.origin === 'crm')) throw problems.conflict(msg('api.privacy.zamceno_crm'))
    if (locks.some((l) => l.origin === 'marketing' && l.requestId !== ownRequestId)) throw problems.conflict(msg('api.privacy.zadost_existuje'))
    return sub
  }

  return {
    port,
    module: {
      id: 'privacy',
      category: 'domain',
      dependsOn: ['tenants', 'audience', 'consent', 'delivery', 'tracking'],
      schema: 'privacy',
      operations: {
        async listErasureRequests(ctx) {
          const limit = Number(ctx.query.limit ?? 50)
          const cursor = decodeCursor(ctx.query.cursor)
          let q = ctx.tx.selectFrom('privacy.erasure_requests').select([...REQUEST_COLUMNS])
          if (typeof ctx.query.state === 'string') q = q.where('state', '=', ctx.query.state)
          if (cursor) q = q.where(sql<boolean>`(requested_at, id) < (${cursor.t}::timestamptz, ${cursor.id}::uuid)`)
          const rows = (await q.orderBy('requested_at', 'desc').orderBy('id', 'desc').limit(limit + 1).execute()) as RequestRow[]
          const page = rows.slice(0, limit)
          const last = page[page.length - 1]
          return { status: 200, body: { items: await body(ctx.tx, page), next_cursor: rows.length > limit && last ? encodeCursor(last.requested_at, last.id) : null } }
        },
        async getErasureRequest(ctx) {
          const row = await load(ctx)
          return { status: 200, body: await one(ctx.tx, row), headers: { ETag: etag(row.version) } }
        },
        async createErasureRequest(ctx) {
          const input = ctx.body as { subscriber_id: string; reason_code: string }
          const sub = await assertLocalSubscriber(ctx.tx, input.subscriber_id, null)
          // Lhůta se čte při podání a uloží do žádosti, změna politiky nepůsobí na podané žádosti (ADR-270).
          const days = await deps.policies.get<number>(ctx.tx, 'erasure_request_due_days')
          const now = new Date()
          // Souběžná druhá žádost o téhož odběratele narazí na unikátní index čekajících žádostí, je to stejný konflikt.
          const row = (await ctx.tx
            .insertInto('privacy.erasure_requests')
            .values({ tenant_id: ctx.tenantId, subscriber_id: sub.id, reason_code: input.reason_code, requested_by: ctx.principal.id, requested_at: now, due_at: new Date(now.getTime() + days * 86_400_000), decided_by: null, decided_at: null, rejection_code: null, counts: null, journal_entry_id: null })
            .returning([...REQUEST_COLUMNS])
            .executeTakeFirstOrThrow()
            .catch((e: { code?: string; constraint?: string }) => {
              if (e.code === '23505' && e.constraint === 'erasure_requests_open') throw problems.conflict(msg('api.privacy.zadost_existuje'))
              throw e
            })) as RequestRow
          // Zámek je okamžitý, ne až po schválení: odběrateli se od podání nic neodešle (ADR-225 bod 3).
          await deps.audience.lock(ctx.tx, [sub.id], row.id, 'marketing')
          await writeAudit(ctx.tx, { actorType: 'user', actorId: ctx.principal.id, action: 'privacy.erasure_requested', entityType: 'erasure_request', entityId: row.id, changedFields: [input.reason_code], correlationId: ctx.correlationId })
          deps.metrics?.erasureRequests.inc({ outcome: 'requested' })
          return { status: 201, body: await one(ctx.tx, row), headers: { ETag: etag(row.version) } }
        },
        async approveErasureRequest(ctx) {
          const row = await load(ctx, true)
          requireVersion(ctx.ifMatch, row.version)
          pendingOnly(row)
          if (row.requested_by === ctx.principal.id) throw denied(row, 'api.privacy.schvaluje_jina_osoba')
          const sub = await assertLocalSubscriber(ctx.tx, row.subscriber_id, row.id)
          const r = await wipe(ctx.tx, [sub.id], [])
          const counts: LocalErasureCounts = { subscribers: r.erased.subscribers, consent_states: r.consent.consentStates, doi_requests: r.consent.doiRequests, attributes: r.erased.attributes }
          const entry: ErasureEntry = {
            schema_version: 1,
            entry_id: randomUUID(),
            tenant_id: ctx.tenantId,
            occurred_at: new Date().toISOString(),
            origin: 'marketing',
            request_id: row.id,
            subscriber_ids: r.subscriberIds,
            suppression_hashes: r.hashes,
            crm_records: [],
            counts: { subscribers: counts.subscribers, consent_states: counts.consent_states, doi_requests: counts.doi_requests, crm_records: 0 },
          }
          await journal(entry)
          return decide(ctx, row, { state: 'completed', counts: json(counts), journal_entry_id: entry.entry_id }, 'privacy.erasure_approved')
        },
        async rejectErasureRequest(ctx) {
          const row = await load(ctx, true)
          requireVersion(ctx.ifMatch, row.version)
          pendingOnly(row)
          if (row.requested_by === ctx.principal.id) throw denied(row, 'api.privacy.schvaluje_jina_osoba')
          const { rejection_code } = ctx.body as { rejection_code: string }
          await deps.audience.unlock(ctx.tx, row.id)
          return decide(ctx, row, { state: 'rejected', rejection_code }, 'privacy.erasure_rejected', [rejection_code])
        },
        async withdrawErasureRequest(ctx) {
          const row = await load(ctx, true)
          requireVersion(ctx.ifMatch, row.version)
          pendingOnly(row)
          if (row.requested_by !== ctx.principal.id && !ctx.principal.permissions.includes('mk:privacy:approve')) throw denied(row, 'api.privacy.stahuje_zadatel')
          await deps.audience.unlock(ctx.tx, row.id)
          return decide(ctx, row, { state: 'withdrawn' }, 'privacy.erasure_withdrawn')
        },
      },
      gauges: [
        {
          name: 'marketing_erasure_requests_overdue',
          help: 'Čekající žádosti o výmaz v Marketingu po lhůtě erasure_request_due_days (ADR-270)',
          labels: [],
          read: async () => [{ labels: {}, value: (await acrossTenants(deps.db, (tx) => port.overdueRequests(tx))).reduce((a, b) => a + b, 0) }],
        },
      ],
    },
  }
}
