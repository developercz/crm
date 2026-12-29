import { verify } from '@crm/standard-webhooks'
import { normalizeEmail, type TenantKeys } from '../../platform/crypto.js'
import { withTenant, type Db, type TenantTx } from '../../platform/db.js'
import type { Metrics } from '../../platform/metrics.js'
import type { InboundVerifier, ModuleDefinition, QueueItem } from '../../platform/modules.js'
import type { PolicyReader } from '../../platform/policies.js'
import { PermanentError, RetryableError } from '../../platform/problem.js'
import { enqueue } from '../../platform/queue.js'
import type { AudiencePort, CrmType } from '../audience/index.js'
import type { PrivacyPort } from '../privacy/index.js'
import type { TenantsPort } from '../tenants/index.js'
import type { CrmClient, CrmRecord, ErasureConfirmation, ErasureNotice } from './client.js'

// Konektor CRM (ADR-224, ADR-225, ADR-245). Tenké webhooky CRM přijímá host inbound s podpisem Standard Webhooks,
// záznam se dočte přes veřejné API v rozsahu klienta, pořadí rozhoduje record_version a duplicitu inbox. Denní rekonciliace
// čte změny od posledního úspěšného běhu. Zápisy do CRM čekají v outboxu s odstupem a dead letter.

export type CrmConnectorDeps = {
  db: Db
  keys: TenantKeys
  policies: PolicyReader
  metrics: Metrics | null
  // Klient a tajemství webhooků podle tenanta. Tenant bez připojení CRM nemá konektor (Marketing se prodává i bez CRM).
  connections: Map<string, { client: CrmClient; webhookSecrets: string[] }>
  audience: AudiencePort
  privacy: PrivacyPort
  tenants: TenantsPort
}

// Události záznamů, které konektor zpracuje dočtením záznamu. Lead událost úpravy nemá (ADR-234), změny jeho údajů
// zachytí rekonciliace podle updated_since. Že CRM všechny tyto typy nabízí k odběru, hlídá test/crm-contract.test.ts (ADR-256).
export const RECORD_EVENTS = new Set(['contact.created', 'contact.updated', 'contact.archived', 'contact.merged', 'lead.created', 'lead.status_changed', 'lead.converted', 'lead.merged'])
export const ERASURE_EVENTS = ['privacy.erasure_lock_acquired', 'privacy.erasure_lock_released', 'privacy.erasure_completed'] as const
// Další běh rekonciliace začíná od začátku předchozího úspěšného běhu minus 15 minut, protože updated_at je čas zápisu
// v transakci CRM a transakce potvrzená později může mít dřívější čas (docs/integrace/synchronizace.md, ADR-234).
const RECONCILE_OVERLAP_MS = 15 * 60_000

export function crmConnectorModule(deps: CrmConnectorDeps): ModuleDefinition {
  const { audience } = deps
  const clientOf = (tenantId: string) => {
    const c = deps.connections.get(tenantId)
    if (!c) throw new PermanentError('crm_not_connected')
    return c.client
  }

  // Uplatní záznam z CRM na kopii a odkazy odběratelů. Starší verzi zahodí (ADR-224 bod 3).
  const apply = async (tx: TenantTx, type: CrmType, id: string, record: CrmRecord | null): Promise<'applied' | 'stale' | 'removed'> => {
    const existing = await tx.selectFrom('crm_connector.records').select(['record_version']).where('crm_type', '=', type).where('crm_id', '=', id).executeTakeFirst()
    if (!record) {
      // Záznam mimo rozsah klienta nebo neexistující: kopie se smaže a odběratelé ztratí odkaz, souhlasy zůstávají na adresách.
      await tx.deleteFrom('crm_connector.records').where('crm_type', '=', type).where('crm_id', '=', id).execute()
      await audience.unlinkCrm(tx, type, id, null)
      return 'removed'
    }
    if (existing && existing.record_version >= record.version) return 'stale'
    if (record.mergedIntoId) {
      // Sloučení: odběratelé přejdou na přeživší záznam, kopie sloučeného se smaže.
      await audience.moveCrmRef(tx, type, id, record.mergedIntoId)
      await tx.deleteFrom('crm_connector.records').where('crm_type', '=', type).where('crm_id', '=', id).execute()
      return 'applied'
    }
    const email = record.anonymized || !record.email ? null : normalizeEmail(record.email)
    const values = { record_version: record.version, email, first_name: record.anonymized ? null : record.firstName, last_name: record.anonymized ? null : record.lastName, owner_id: record.ownerId, legal_entity_id: record.legalEntityId, crm_status: record.status, merged_into_id: null, anonymized: record.anonymized, synced_at: new Date() }
    await tx
      .insertInto('crm_connector.records')
      .values({ tenant_id: tx.tenantId, crm_type: type, crm_id: id, ...values })
      .onConflict((oc) => oc.columns(['tenant_id', 'crm_type', 'crm_id']).doUpdateSet(values))
      .execute()
    if (!email) {
      await audience.unlinkCrm(tx, type, id, null)
      return 'applied'
    }
    const hash = deps.keys.emailHash(tx.tenantId, email)
    // Nová adresa je nový odběratel bez souhlasu, starý zůstane se souhlasy jen bez odkazu (ADR-224 bod 2).
    let sub = await audience.findByHash(tx, hash)
    if (!sub) {
      const locale = record.preferredLocale ?? (await deps.tenants.info(tx)).defaultLocale
      sub = (await audience.createOrGet(tx, { email, hash, locale, source: 'crm' })).subscriber
    }
    await audience.linkCrm(tx, sub.id, type, id)
    // Jazyk komunikace vlastní CRM (ADR-238), u propojeného odběratele se převezme.
    if (record.preferredLocale && record.preferredLocale !== sub.locale) await audience.setLocale(tx, sub.id, record.preferredLocale)
    await audience.unlinkCrm(tx, type, id, sub.id)
    return 'applied'
  }

  const syncOne = async (tenantId: string, type: CrmType, id: string) => {
    const record = await clientOf(tenantId).get(type, id)
    const outcome = await withTenant(deps.db, tenantId, (tx) => apply(tx, type, id, record))
    deps.metrics?.crmSync.inc({ kind: 'webhook', outcome })
    if (record?.mergedIntoId && outcome === 'applied') await syncOne(tenantId, type, record.mergedIntoId)
  }

  // Zámek výmazu (ADR-225 bod 3, ADR-244). Zahrnuté záznamy nese jen oznámení výmazu z CRM. Odběratelé se najdou podle
  // odkazu na záznam a podle adresy z kopie, a pokud záznam CRM ještě není anonymizovaný a je v rozsahu klienta, i podle
  // adresy dočtené z CRM.
  const lockLocal = async (tenantId: string, notice: ErasureNotice, fresh: CrmRecord[]) =>
    withTenant(deps.db, tenantId, async (tx) => {
      const ids = new Set<string>()
      for (const r of notice.records) {
        for (const s of await audience.findByCrmRef(tx, r.record_type, r.record_id)) ids.add(s.id)
        const copy = await tx.selectFrom('crm_connector.records').select('email').where('crm_type', '=', r.record_type).where('crm_id', '=', r.record_id).executeTakeFirst()
        const emails = [copy?.email, ...fresh.filter((f) => f.id === r.record_id).map((f) => (f.email ? normalizeEmail(f.email) : null))]
        for (const e of emails) {
          if (!e) continue
          const s = await audience.findByHash(tx, deps.keys.emailHash(tenantId, e))
          if (s) ids.add(s.id)
        }
      }
      const existing = await tx.selectFrom('crm_connector.erasure_requests').select(['state', 'subscriber_ids']).where('request_id', '=', notice.id).executeTakeFirst()
      if (existing && existing.state !== 'locked') return
      await audience.lock(tx, [...ids], notice.id)
      const all = [...new Set([...(existing?.subscriber_ids ?? []), ...ids])]
      if (!existing) await tx.insertInto('crm_connector.erasure_requests').values({ tenant_id: tenantId, request_id: notice.id, state: 'locked', records: JSON.stringify(notice.records), subscriber_ids: all, counts: null, completed_at: null, confirmed_at: null }).execute()
      else await tx.updateTable('crm_connector.erasure_requests').set({ subscriber_ids: all, records: JSON.stringify(notice.records) }).where('request_id', '=', notice.id).execute()
    })

  async function onLocked(tenantId: string, notice: ErasureNotice) {
    await lockLocal(tenantId, notice, [])
    const fresh: CrmRecord[] = []
    for (const r of notice.records) {
      const rec = await clientOf(tenantId).get(r.record_type, r.record_id)
      if (rec && !rec.anonymized) fresh.push(rec)
    }
    if (fresh.length) await lockLocal(tenantId, notice, fresh)
  }

  async function onReleased(tenantId: string, notice: ErasureNotice) {
    await withTenant(deps.db, tenantId, async (tx) => {
      const req = await tx.selectFrom('crm_connector.erasure_requests').select('state').where('request_id', '=', notice.id).executeTakeFirst()
      if (req && req.state !== 'locked') return
      await audience.unlock(tx, notice.id)
      if (req) await tx.updateTable('crm_connector.erasure_requests').set({ state: 'released' }).where('request_id', '=', notice.id).execute()
    })
  }

  // Dokončení výmazu v CRM spustí výmaz v Marketingu a potvrzení do CRM přes outbox (ADR-225 bod 3 a 4, ADR-233).
  async function onCompleted(tenantId: string, notice: ErasureNotice) {
    await withTenant(deps.db, tenantId, async (tx) => {
      const req = await tx.selectFrom('crm_connector.erasure_requests').selectAll().where('request_id', '=', notice.id).forUpdate().executeTakeFirst()
      if (req && (req.state === 'completed' || req.state === 'confirmed')) return
      const subscriberIds = new Set(req?.subscriber_ids ?? [])
      const hashes: Buffer[] = []
      for (const r of notice.records) {
        for (const s of await audience.findByCrmRef(tx, r.record_type, r.record_id)) subscriberIds.add(s.id)
        const copy = await tx.selectFrom('crm_connector.records').select('email').where('crm_type', '=', r.record_type).where('crm_id', '=', r.record_id).executeTakeFirst()
        if (copy?.email) hashes.push(deps.keys.emailHash(tenantId, copy.email))
      }
      const deleted = await forgetCrmRecords(tx, notice.records)
      const counts = await deps.privacy.erase(tx, { requestId: notice.id, subscriberIds: [...subscriberIds], extraHashes: hashes, crmRecords: notice.records, crmRecordsDeleted: deleted })
      // Potvrzení není potřeba, když ho CRM pro tohoto účastníka nevyžaduje nebo už ho má.
      const done = notice.confirmationStatus === 'confirmed' || notice.confirmationStatus === 'not_required'
      const values = { state: done ? 'confirmed' : 'completed', counts: JSON.stringify(counts), completed_at: new Date(), subscriber_ids: [...subscriberIds], records: JSON.stringify(notice.records), ...(done ? { confirmed_at: new Date() } : {}) }
      if (req) await tx.updateTable('crm_connector.erasure_requests').set(values).where('request_id', '=', notice.id).execute()
      else await tx.insertInto('crm_connector.erasure_requests').values({ tenant_id: tenantId, request_id: notice.id, confirmed_at: null, ...values }).execute()
      if (!done) await enqueue(tx, 'crm_connector.confirm_erasure', { request_id: notice.id, counts })
    })
  }

  // Rozhoduje stav oznámení z API, ne typ nebo pořadí události (docs/integrace/vymaz.md).
  async function applyNotice(tenantId: string, notice: ErasureNotice) {
    if (notice.status === 'locked') await onLocked(tenantId, notice)
    else if (notice.status === 'released') await onReleased(tenantId, notice)
    else await onCompleted(tenantId, notice)
  }

  async function onErasureEvent(item: QueueItem): Promise<'done' | 'ignored'> {
    const notice = await clientOf(item.tenantId).getErasureNotice(String(item.payload.record_id))
    if (!notice) return 'ignored'
    await applyNotice(item.tenantId, notice)
    return 'done'
  }

  async function confirmErasure(item: QueueItem) {
    const requestId = String(item.payload.request_id)
    await clientOf(item.tenantId).confirmErasure(requestId, item.payload.counts as ErasureConfirmation)
    await withTenant(deps.db, item.tenantId, (tx) => tx.updateTable('crm_connector.erasure_requests').set({ state: 'confirmed', confirmed_at: new Date() }).where('request_id', '=', requestId).execute())
    return 'done' as const
  }

  async function inbox(item: QueueItem): Promise<'done' | 'ignored'> {
    if (RECORD_EVENTS.has(item.type)) {
      const type = item.type.split('.')[0] as CrmType
      await syncOne(item.tenantId, type, String(item.payload.record_id))
      return 'done'
    }
    if ((ERASURE_EVENTS as readonly string[]).includes(item.type) && item.payload.record_type === 'erasure_notice') return onErasureEvent(item)
    // Ostatní typy (webhook.ping, activity.created pro zastavení řad v M10) se vědomě nezpracovávají.
    return 'ignored'
  }

  // Rekonciliace změn od posledního úspěšného běhu (ADR-224 bod 3, ADR-234). Výpadek CRM běh přeruší, další pokus naváže.
  // Oznámení výmazu se dohledají stejně, aby se neztratil zámek ani výmaz, jehož událost webhook nedoručil (ADR-232).
  async function reconcile(tenantId: string) {
    if (!deps.connections.has(tenantId)) return
    const client = clientOf(tenantId)
    for (const type of ['contact', 'lead', 'erasure_notice'] as const) {
      const startedAt = new Date()
      const state = await withTenant(deps.db, tenantId, async (tx) => ({
        since: (await tx.selectFrom('crm_connector.sync_state').select('updated_since').where('crm_type', '=', type).executeTakeFirst())?.updated_since ?? null,
        limit: await deps.policies.get<number>(tx, 'crm_sync_page_size'),
      }))
      let cursor: string | null = null
      try {
        do {
          if (type === 'erasure_notice') {
            const page = await client.listErasureNotices({ updatedSince: state.since, cursor, limit: state.limit })
            for (const n of page.items) await applyNotice(tenantId, n)
            cursor = page.nextCursor
            continue
          }
          const page: { items: CrmRecord[]; nextCursor: string | null } = await client.listChanged(type, { updatedSince: state.since, cursor, limit: state.limit })
          await withTenant(deps.db, tenantId, async (tx) => {
            for (const r of page.items) deps.metrics?.crmSync.inc({ kind: 'reconcile', outcome: await apply(tx, type, r.id, r) })
          })
          cursor = page.nextCursor
        } while (cursor)
      } catch (e) {
        const code = e instanceof RetryableError || e instanceof PermanentError ? e.code : 'internal'
        await withTenant(deps.db, tenantId, (tx) =>
          tx.insertInto('crm_connector.sync_state').values({ tenant_id: tenantId, crm_type: type, updated_since: state.since, last_success_at: null, last_error_code: code }).onConflict((oc) => oc.columns(['tenant_id', 'crm_type']).doUpdateSet({ last_error_code: code })).execute(),
        )
        deps.metrics?.crmSync.inc({ kind: 'reconcile', outcome: 'error' })
        throw e
      }
      const since = new Date(startedAt.getTime() - RECONCILE_OVERLAP_MS)
      await withTenant(deps.db, tenantId, (tx) =>
        tx.insertInto('crm_connector.sync_state').values({ tenant_id: tenantId, crm_type: type, updated_since: since, last_success_at: startedAt, last_error_code: null }).onConflict((oc) => oc.columns(['tenant_id', 'crm_type']).doUpdateSet({ updated_since: since, last_success_at: startedAt, last_error_code: null })).execute(),
      )
    }
  }

  const verifyCrm: InboundVerifier = ({ tenantId, rawBody, headers, now }) => {
    const conn = deps.connections.get(tenantId)
    if (!conn) return { ok: false, reason: 'unknown_tenant' }
    if (!verify({ secrets: conn.webhookSecrets, headers, body: rawBody, now }).ok) return { ok: false, reason: 'bad_signature' }
    let body: { type?: unknown; data?: unknown; timestamp?: unknown }
    try {
      body = JSON.parse(rawBody.toString('utf8'))
    } catch {
      return { ok: false, reason: 'invalid_body' }
    }
    if (typeof body.type !== 'string' || !body.data || typeof body.data !== 'object') return { ok: false, reason: 'invalid_body' }
    // Doručení je tenké a bez osobních údajů (ADR-219), do inboxu jde jen typ a data s id.
    return { ok: true, events: [{ senderEventId: headers['webhook-id']!, type: body.type, payload: { ...(body.data as Record<string, unknown>), occurred_at: body.timestamp ?? null } }] }
  }

  return {
    id: 'crm_connector',
    category: 'connector',
    dependsOn: ['tenants', 'audience', 'privacy'],
    schema: 'crm_connector',
    inboundVerifiers: { crm: verifyCrm },
    inboxHandlers: { crm: inbox },
    outboxHandlers: { 'crm_connector.confirm_erasure': confirmErasure },
    jobs: [{ name: 'crm_connector.reconcile', intervalSeconds: async (tx) => 3600 * (await deps.policies.get<number>(tx, 'crm_reconciliation_interval_hours')), run: reconcile }],
  }
}

// Zámky pro restore-cli: kopie záznamů CRM z položky deníku výmazů se po obnově smažou znovu.
export async function forgetCrmRecords(tx: TenantTx, records: { record_type: string; record_id: string }[]): Promise<number> {
  let n = 0
  for (const r of records) n += Number((await tx.deleteFrom('crm_connector.records').where('crm_type', '=', r.record_type).where('crm_id', '=', r.record_id).executeTakeFirst()).numDeletedRows)
  return n
}
