import { verify } from '@crm/standard-webhooks'
import { sql } from 'kysely'
import { writeAudit } from '../../platform/audit.js'
import { normalizeEmail, type TenantKeys } from '../../platform/crypto.js'
import { json, withTenant, type Db, type TenantTx } from '../../platform/db.js'
import { etag, requireVersion } from '../../platform/http.js'
import type { Metrics } from '../../platform/metrics.js'
import type { ApiContext, InboundVerifier, ModuleDefinition, QueueItem } from '../../platform/modules.js'
import type { PolicyReader } from '../../platform/policies.js'
import { msg, PermanentError, problems, RetryableError } from '../../platform/problem.js'
import { enqueue } from '../../platform/queue.js'
import type { AttributePurpose, AttributeType, AttributeUse, AttributeWrite, AudiencePort, CrmType } from '../audience/index.js'
import type { PrivacyPort } from '../privacy/index.js'
import type { FieldKeys, FieldStatus, ScoringCrmSignal, ScoringPort } from '../scoring/index.js'
import type { CrmSignal, SequencesPort } from '../sequences/index.js'
import type { TenantsPort } from '../tenants/index.js'
import type { ConditionFieldType, CrmClient, CrmRecord, ErasureConfirmation, ErasureNotice } from './client.js'
import { buildCatalog, convert, fieldValue, type CatalogField, type WarningCode } from './mapping.js'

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
  sequences: SequencesPort
  scoring: ScoringPort
}

// Události záznamů, které konektor zpracuje dočtením záznamu. Lead událost úpravy nemá (ADR-234), změny jeho údajů
// zachytí rekonciliace podle updated_since. Že CRM všechny tyto typy nabízí k odběru, hlídá test/crm-contract.test.ts (ADR-256).
export const RECORD_EVENTS = new Set(['contact.created', 'contact.updated', 'contact.archived', 'contact.merged', 'lead.created', 'lead.status_changed', 'lead.converted', 'lead.merged'])
type AttrStats = { records: number; subscribers: number; accepted: number; rejected: number; removed: number }

// Aktivita pro zastavení a spouštěče řad (ADR-236, ADR-302). Dočte se jen vazba a směr přes GET /v1/activities/{id}.
export const ACTIVITY_EVENTS = ['activity.created'] as const

// Obchody pro signály skóre (ADR-314). Stav a hlavní kontakt se dočtou přes GET /v1/deals/{id}.
export const DEAL_EVENTS = ['deal.created', 'deal.stage_changed'] as const

export const ERASURE_EVENTS = ['privacy.erasure_lock_acquired', 'privacy.erasure_lock_released', 'privacy.erasure_completed'] as const
// Další běh rekonciliace začíná od začátku předchozího úspěšného běhu minus 15 minut, protože updated_at je čas zápisu
// v transakci CRM a transakce potvrzená později může mít dřívější čas (docs/integrace/synchronizace.md, ADR-234).
const RECONCILE_OVERLAP_MS = 15 * 60_000

export function crmConnectorModule(deps: CrmConnectorDeps): ModuleDefinition {
  const { audience } = deps
  // Účel, popisek a příznak osobního údaje atributu podle aktivních mapování kontaktu i leadu (ADR-266 bod 3, ADR-282).
  // Segmenty a šablony čtou účel přes port modulu audience, protože doménový modul na konektoru nezávisí.
  audience.registerAttributeUse(async (tx) => {
    const rows = await tx.selectFrom('crm_connector.field_mappings').select(['attribute_key', 'purposes', 'label', 'personal']).where('status', '=', 'active').orderBy('crm_type').execute()
    const out = new Map<string, AttributeUse>()
    for (const r of rows) {
      const prev = out.get(r.attribute_key)
      const purposes = [...new Set([...(prev?.purposes ?? []), ...(r.purposes as AttributePurpose[])])].sort() as AttributePurpose[]
      out.set(r.attribute_key, { purposes, label: prev?.label ?? r.label, personal: (prev?.personal ?? false) || r.personal })
    }
    return out
  })

  // Vazba odběratele na CRM pro kroky řad (ADR-306): propojený kontakt a lead, vlastník (u leadu vlastník leadu, jinak
  // kontaktu) a jeho pracovní adresa z načtených aktivních uživatelů CRM. Čte se jen kopie v databázi, v transakci
  // se nevolá síť.
  deps.sequences.registerCrm({
    connected: (tenantId) => deps.connections.has(tenantId),
    async target(tx, subscriberId) {
      const sub = await audience.get(tx, subscriberId)
      if (!sub || sub.status === 'erased') return null
      const owner = async (type: CrmType, id: string | null) => (id ? ((await tx.selectFrom('crm_connector.records').select('owner_id').where('crm_type', '=', type).where('crm_id', '=', id).executeTakeFirst())?.owner_id ?? null) : null)
      const ownerId = (await owner('lead', sub.crmLeadId)) ?? (await owner('contact', sub.crmContactId))
      const user = ownerId ? await tx.selectFrom('crm_connector.users').select('email').where('id', '=', ownerId).executeTakeFirst() : undefined
      return { contactId: sub.crmContactId, leadId: sub.crmLeadId, ownerId, ownerEmail: user?.email ?? null }
    },
    createTask: (tenantId, input, key) => clientOf(tenantId).createTask(input, key),
    createNote: (tenantId, input, key) => clientOf(tenantId).createNote(input, key),
  })

  // Akce v CRM pro skórování a předání (ADR-313). Stav polí skóre se čte z katalogu polí, který konektor načítá
  // workerem, v transakci se síť nevolá. Pole musí spravovat Marketing (vlastník zápisu je jeho klient).
  const EXPECTED: Record<keyof FieldKeys, string> = { score: 'number', status: 'picklist' }
  deps.scoring.registerCrm({
    connected: (tenantId) => deps.connections.has(tenantId),
    async target(tx, subscriberId) {
      const sub = await audience.get(tx, subscriberId)
      if (!sub || sub.status === 'erased') return null
      const lead = sub.crmLeadId ? await tx.selectFrom('crm_connector.records').select('crm_status').where('crm_type', '=', 'lead').where('crm_id', '=', sub.crmLeadId).executeTakeFirst() : undefined
      return { contactId: sub.crmContactId, leadId: sub.crmLeadId, leadStatus: lead?.crm_status ?? null }
    },
    async fieldStatus(tx, type, keys) {
      const row = await catalogOf(tx, type)
      const fields = row?.fetched_at ? ((row.fields as CatalogField[] | undefined) ?? []) : null
      const one = (which: keyof FieldKeys): FieldStatus => {
        if (!fields) return 'unknown'
        const f = fields.find((x) => x.key === `custom.${keys[which]}`)
        if (!f || f.archived) return 'missing'
        if (f.not_mappable_reason !== 'managed_by_marketing') return 'not_owned'
        return f.custom_type === EXPECTED[which] ? 'ok' : 'wrong_type'
      }
      return { score: one('score'), status: one('status') }
    },
    createLead: (tenantId, input, key) => clientOf(tenantId).createLead(input, key),
    writeCustom: (tenantId, type, id, custom) => clientOf(tenantId).writeCustom(type, id, custom),
  })

  const scoreSignal = async (tx: TenantTx, refs: { type: CrmType; id: string | null }[], s: ScoringCrmSignal) => {
    const ids = new Set<string>()
    for (const r of refs) if (r.id) for (const sub of await audience.findByCrmRef(tx, r.type, r.id)) ids.add(sub.id)
    if (ids.size) await deps.scoring.crmSignal(tx, [...ids], s)
  }

  // Obchod pro signály skóre: vznik, výhra a prohra u odběratelů propojených s hlavním kontaktem obchodu (ADR-314).
  async function syncDeal(tenantId: string, id: string, event: string) {
    const deal = await clientOf(tenantId).getDeal(id)
    if (!deal || !deal.primaryContactId) return 'ignored' as const
    const kind = event === 'deal.created' ? 'deal_created' : deal.status === 'won' ? 'deal_won' : deal.status === 'lost' ? 'deal_lost' : null
    if (!kind) return 'ignored' as const
    await withTenant(deps.db, tenantId, (tx) => scoreSignal(tx, [{ type: 'contact', id: deal.primaryContactId }], { kind, ref: `deal:${deal.id}:${deal.version}:${kind}` }))
    return 'done' as const
  }

  // Signál pro řady odběratelům propojeným se záznamem (zastavení, spouštěče, čekání na událost a cíl, ADR-302 až ADR-304).
  const signal = async (tx: TenantTx, refs: { type: CrmType; id: string | null }[], s: CrmSignal) => {
    const ids = new Set<string>()
    for (const r of refs) if (r.id) for (const sub of await audience.findByCrmRef(tx, r.type, r.id)) ids.add(sub.id)
    if (ids.size) await deps.sequences.crmSignal(tx, [...ids], s)
  }

  async function syncActivity(tenantId: string, id: string) {
    const activity = await clientOf(tenantId).getActivity(id)
    if (!activity) return 'ignored' as const
    await withTenant(deps.db, tenantId, async (tx) => {
      const refs = [{ type: 'contact' as const, id: activity.contactId }, { type: 'lead' as const, id: activity.leadId }]
      await signal(tx, refs, { kind: 'activity', direction: activity.direction })
      await scoreSignal(tx, refs, { kind: 'activity', direction: activity.direction, ref: `activity:${activity.id}` })
    })
    return 'done' as const
  }

  // Aktivní uživatelé CRM pro Reply-To na vlastníka (ADR-306). Neaktivní uživatel z tabulky zmizí.
  async function refreshUsers(tenantId: string) {
    if (!deps.connections.has(tenantId)) return
    const users = (await clientOf(tenantId).listUsers()).filter((u) => u.email)
    await withTenant(deps.db, tenantId, async (tx) => {
      const now = new Date()
      for (const u of users) {
        const email = normalizeEmail(u.email!)
        if (!email) continue
        await tx.insertInto('crm_connector.users').values({ tenant_id: tenantId, id: u.id, email, synced_at: now }).onConflict((oc) => oc.columns(['tenant_id', 'id']).doUpdateSet({ email, synced_at: now })).execute()
      }
      await tx.deleteFrom('crm_connector.users').where('synced_at', '<', now).execute()
    })
  }

  const clientOf = (tenantId: string) => {
    const c = deps.connections.get(tenantId)
    if (!c) throw new PermanentError('crm_not_connected')
    return c.client
  }

  type ActiveMapping = { id: string; crmField: string; crmFieldType: ConditionFieldType; attributeKey: string; attributeType: AttributeType; currency: string | null }
  const activeMappings = async (tx: TenantTx, type: CrmType): Promise<ActiveMapping[]> =>
    (await tx.selectFrom('crm_connector.field_mappings').select(['id', 'crm_field', 'crm_field_type', 'attribute_key', 'attribute_type', 'currency']).where('crm_type', '=', type).where('status', '=', 'active').orderBy('created_at').execute()).map((m) => ({
      id: m.id,
      crmField: m.crm_field,
      crmFieldType: m.crm_field_type as ConditionFieldType,
      attributeKey: m.attribute_key,
      attributeType: m.attribute_type as AttributeType,
      currency: m.currency,
    }))

  // Atributy odběratele z polí záznamu podle aktivních mapování (ADR-266, ADR-267). Nepřevedená hodnota se vynechá
  // a zapíše se varování jen s kódem a id záznamu, hodnota se nikde neukládá ani neloguje. Atribut pak hodnotu nemá,
  // aby nezůstala hodnota, která už neodpovídá CRM. Při synchronizaci se mění jen atributy aktivních mapování, hodnoty
  // archivovaného mapování odebere až přepočet (replaceAll), protože změna mapování nepůsobí zpětně (ADR-268).
  const applyAttributes = async (tx: TenantTx, subscriberId: string, type: CrmType, record: CrmRecord, replaceAll: boolean, stats: AttrStats | null) => {
    const mappings = await activeMappings(tx, type)
    if (!mappings.length && !replaceAll) return
    const defs = await audience.attributesByKey(tx, mappings.map((m) => m.attributeKey))
    const writes: AttributeWrite[] = []
    for (const m of mappings) {
      const def = defs.get(m.attributeKey)
      if (!def) continue
      const r = convert(fieldValue(record.raw, m.crmField), m.crmFieldType, m.attributeType, m.currency)
      deps.metrics?.crmAttributeValues.inc({ outcome: r.kind === 'rejected' ? 'rejected' : r.kind === 'value' ? 'accepted' : 'empty', code: r.kind === 'rejected' ? r.code : 'none' })
      if (r.kind === 'rejected') {
        await tx
          .insertInto('crm_connector.mapping_warnings')
          .values({ tenant_id: tx.tenantId, mapping_id: m.id, crm_type: type, crm_id: record.id, code: r.code, occurred_at: new Date() })
          .onConflict((oc) => oc.columns(['tenant_id', 'mapping_id', 'crm_type', 'crm_id']).doUpdateSet({ code: r.code, occurred_at: new Date() }))
          .execute()
        if (stats) stats.rejected++
      } else await tx.deleteFrom('crm_connector.mapping_warnings').where('mapping_id', '=', m.id).where('crm_type', '=', type).where('crm_id', '=', record.id).execute()
      if (r.kind === 'value' && stats) stats.accepted++
      writes.push({ attributeId: def.id, value: r.kind === 'value' ? r.value : null })
    }
    const res = await audience.setCrmAttributes(tx, subscriberId, type, record.id, writes, { replaceAll })
    if (stats) {
      stats.removed += res.removed
      stats.subscribers++
    }
  }

  // Uplatní záznam z CRM na kopii a odkazy odběratelů. Starší verzi zahodí (ADR-224 bod 3). Přepočet (ADR-268) uplatní
  // i záznam se stejnou verzí, protože nové mapování potřebuje hodnoty, které kopie nedrží.
  const apply = async (tx: TenantTx, type: CrmType, id: string, record: CrmRecord | null, opts: { recalculate?: boolean; stats?: AttrStats } = {}): Promise<'applied' | 'stale' | 'removed'> => {
    const existing = await tx.selectFrom('crm_connector.records').select(['record_version']).where('crm_type', '=', type).where('crm_id', '=', id).executeTakeFirst()
    if (!record) {
      // Záznam mimo rozsah klienta nebo neexistující: kopie se smaže a odběratelé ztratí odkaz, souhlasy zůstávají na adresách.
      await tx.deleteFrom('crm_connector.records').where('crm_type', '=', type).where('crm_id', '=', id).execute()
      await audience.unlinkCrm(tx, type, id, null)
      return 'removed'
    }
    if (existing && (opts.recalculate ? existing.record_version > record.version : existing.record_version >= record.version)) return 'stale'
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
    await applyAttributes(tx, sub.id, type, record, opts.recalculate === true, opts.stats ?? null)
    return 'applied'
  }

  const syncOne = async (tenantId: string, type: CrmType, id: string, event: string | null = null) => {
    const record = await clientOf(tenantId).get(type, id)
    const outcome = await withTenant(deps.db, tenantId, async (tx) => {
      const out = await apply(tx, type, id, record)
      // Změna stavu leadu je signál řad, každá jiná změna záznamu jen přepočet cíle (ADR-302, ADR-304).
      if (out === 'applied' && record && !record.mergedIntoId) {
        await signal(tx, [{ type, id }], type === 'lead' && (event === 'lead.status_changed' || event === 'lead.converted') && record.status ? { kind: 'lead_status', status: record.status } : { kind: 'record_changed' })
        // Signály skóre ze stavu leadu a konverze, klíč idempotence je verze záznamu (ADR-314).
        if (type === 'lead' && event === 'lead.converted') await scoreSignal(tx, [{ type, id }], { kind: 'lead_converted', ref: `lead:${id}:${record.version}:converted` })
        else if (type === 'lead' && event === 'lead.status_changed' && record.status) await scoreSignal(tx, [{ type, id }], { kind: 'lead_status', status: record.status, ref: `lead:${id}:${record.version}:${record.status}` })
      }
      return out
    })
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
      await syncOne(item.tenantId, type, String(item.payload.record_id), item.type)
      return 'done'
    }
    if ((ACTIVITY_EVENTS as readonly string[]).includes(item.type)) return syncActivity(item.tenantId, String(item.payload.record_id))
    if ((DEAL_EVENTS as readonly string[]).includes(item.type)) return syncDeal(item.tenantId, String(item.payload.record_id), item.type)
    if ((ERASURE_EVENTS as readonly string[]).includes(item.type) && item.payload.record_type === 'erasure_notice') return onErasureEvent(item)
    // Ostatní typy (webhook.ping) se vědomě nezpracovávají.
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

  // Katalog polí kontaktu a leadu z CRM pro mapování (ADR-265). Čte ho worker a ukládá jen metadata polí, operace API
  // do CRM nevolají (síť mimo transakci). Selhání se zapíše jako kód a zobrazí se v katalogu.
  async function refreshCatalog(tenantId: string, type: CrmType): Promise<string | null> {
    let fields: CatalogField[] | null = null
    let code: string | null = null
    try {
      const client = clientOf(tenantId)
      fields = buildCatalog(type, await client.getRecordFields(type), await client.getCustomFieldSchema(type))
    } catch (e) {
      code = e instanceof RetryableError || e instanceof PermanentError ? e.code : 'internal'
    }
    await withTenant(deps.db, tenantId, (tx) =>
      tx
        .insertInto('crm_connector.field_catalog')
        .values({ tenant_id: tenantId, crm_type: type, fields: json(fields ?? []), fetched_at: fields ? new Date() : null, error_code: code, refresh_requested_at: null })
        .onConflict((oc) => oc.columns(['tenant_id', 'crm_type']).doUpdateSet(fields ? { fields: json(fields), fetched_at: new Date(), error_code: null, refresh_requested_at: null } : { error_code: code, refresh_requested_at: null }))
        .execute(),
    )
    return code
  }

  const catalogOf = async (tx: TenantTx, type: CrmType) => tx.selectFrom('crm_connector.field_catalog').selectAll().where('crm_type', '=', type).executeTakeFirst()
  const catalogBody = (type: CrmType, row: Awaited<ReturnType<typeof catalogOf>>) => ({
    entity: type,
    fields: (row?.fields as CatalogField[] | undefined) ?? [],
    fetched_at: row?.fetched_at?.toISOString() ?? null,
    error_code: row?.error_code ?? null,
    refresh_pending: !!row?.refresh_requested_at,
  })

  // Náhled dopadu mapování nad vzorkem záznamů z CRM (ADR-267). Ukládá jen počty. Selhání CRM se zapíše jako kód
  // a náhled skončí stavem failed, uživatel ho spustí znovu.
  async function runPreview(item: QueueItem) {
    const id = String(item.payload.id)
    const row = await withTenant(deps.db, item.tenantId, async (tx) => ({
      preview: await tx.selectFrom('crm_connector.mapping_previews').selectAll().where('id', '=', id).where('state', '=', 'pending').executeTakeFirst(),
      sample: await deps.policies.get<number>(tx, 'crm_mapping_preview_sample_size'),
    }))
    if (!row.preview) return 'done' as const
    const p = row.preview
    const type = p.crm_type as CrmType
    try {
      const page = await clientOf(item.tenantId).listChanged(type, { updatedSince: null, cursor: null, limit: row.sample })
      let accepted = 0
      let empty = 0
      const rejected: Partial<Record<WarningCode, number>> = {}
      for (const r of page.items) {
        const c = convert(fieldValue(r.raw, p.crm_field), item.payload.crm_field_type as ConditionFieldType, p.attribute_type as AttributeType, p.currency)
        if (c.kind === 'value') accepted++
        else if (c.kind === 'empty') empty++
        else rejected[c.code] = (rejected[c.code] ?? 0) + 1
      }
      await withTenant(deps.db, item.tenantId, async (tx) => {
        const linked = await audience.countLinked(tx, type)
        await tx.updateTable('crm_connector.mapping_previews').set({ state: 'done', sampled: page.items.length, accepted, empty, rejected: json(rejected), linked_subscribers: linked, finished_at: new Date() }).where('id', '=', id).execute()
      })
    } catch (e) {
      const code = e instanceof RetryableError || e instanceof PermanentError ? e.code : 'internal'
      await withTenant(deps.db, item.tenantId, (tx) => tx.updateTable('crm_connector.mapping_previews').set({ state: 'failed', error_code: code, finished_at: new Date() }).where('id', '=', id).execute())
    }
    return 'done' as const
  }

  // Přepočet atributů stávajících odběratelů (ADR-268). Jedna zpráva outboxu zpracuje jednu stránku kontaktů nebo leadů
  // a další stránku naplánuje novou zprávou, takže dlouhý přepočet nedrží lease ani transakci. Výpadek CRM stránku
  // zopakuje s odstupem, po vyčerpání pokusů přepočet skončí stavem failed s kódem chyby.
  async function recalculateStep(item: QueueItem) {
    const id = String(item.payload.id)
    const phase = item.payload.phase as CrmType
    const cursor = (item.payload.cursor as string | null) ?? null
    const state = await withTenant(deps.db, item.tenantId, async (tx) => ({
      row: await tx.selectFrom('crm_connector.attribute_recalculations').select(['state']).where('id', '=', id).executeTakeFirst(),
      limit: await deps.policies.get<number>(tx, 'crm_sync_page_size'),
      maxAttempts: await deps.policies.get<number>(tx, 'outbox_max_attempts'),
    }))
    if (!state.row || (state.row.state !== 'queued' && state.row.state !== 'running')) return 'done' as const
    let page: { items: CrmRecord[]; nextCursor: string | null }
    try {
      page = await clientOf(item.tenantId).listChanged(phase, { updatedSince: null, cursor, limit: state.limit })
    } catch (e) {
      const code = e instanceof RetryableError || e instanceof PermanentError ? e.code : 'internal'
      if (!(e instanceof RetryableError) || item.attempts >= state.maxAttempts) {
        await withTenant(deps.db, item.tenantId, async (tx) => {
          await tx.updateTable('crm_connector.attribute_recalculations').set({ state: 'failed', error_code: code, finished_at: new Date() }).where('id', '=', id).execute()
          await writeAudit(tx, { actorType: 'system', actorId: null, action: 'crm.attributes_recalculation_failed', entityType: 'attribute_recalculation', entityId: id, changedFields: [code], correlationId: null })
        })
      }
      throw e
    }
    await withTenant(deps.db, item.tenantId, async (tx) => {
      const stats: AttrStats = { records: 0, subscribers: 0, accepted: 0, rejected: 0, removed: 0 }
      for (const r of page.items) {
        stats.records++
        deps.metrics?.crmSync.inc({ kind: 'recalculate', outcome: await apply(tx, phase, r.id, r, { recalculate: true, stats }) })
      }
      const last = !page.nextCursor && phase === 'lead'
      await tx
        .updateTable('crm_connector.attribute_recalculations')
        .set((eb) => ({
          state: last ? 'done' : 'running',
          started_at: sql<Date>`coalesce(started_at, now())`,
          records: eb('records', '+', stats.records),
          subscribers: eb('subscribers', '+', stats.subscribers),
          accepted: eb('accepted', '+', stats.accepted),
          rejected: eb('rejected', '+', stats.rejected),
          removed: eb('removed', '+', stats.removed),
          ...(last ? { finished_at: new Date() } : {}),
        }))
        .where('id', '=', id)
        .execute()
      if (page.nextCursor) await enqueue(tx, 'crm_connector.recalculate', { id, phase, cursor: page.nextCursor })
      else if (phase === 'contact') await enqueue(tx, 'crm_connector.recalculate', { id, phase: 'lead', cursor: null })
      else await writeAudit(tx, { actorType: 'system', actorId: null, action: 'crm.attributes_recalculated', entityType: 'attribute_recalculation', entityId: id, correlationId: null })
    })
    return 'done' as const
  }

  const connected = (ctx: ApiContext) => {
    if (!deps.connections.has(ctx.tenantId)) throw problems.conflict(msg('api.crm.nepripojeno'))
  }

  // Den v pásmu tenanta pro denní stropy a sekundy do jeho konce pro Retry-After.
  const dailyCount = async (tx: TenantTx, table: 'crm_connector.mapping_previews' | 'crm_connector.attribute_recalculations') => {
    const tz = (await deps.tenants.info(tx)).timeZone
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${table}:${tx.tenantId}`}, 0))`.execute(tx)
    const r = await sql<{ n: string; retry: string }>`
      SELECT (SELECT count(*) FROM ${sql.table(table)} WHERE (created_at AT TIME ZONE ${tz})::date = (now() AT TIME ZONE ${tz})::date) AS n,
             ceil(extract(epoch FROM ((date_trunc('day', now() AT TIME ZONE ${tz}) + interval '1 day') AT TIME ZONE ${tz}) - now())) AS retry`.execute(tx)
    return { count: Number(r.rows[0]!.n), retryAfter: Math.max(1, Number(r.rows[0]!.retry)) }
  }

  type MappingRow = { id: string; crm_type: string; crm_field: string; attribute_key: string; attribute_type: string; currency: string | null; label: string; purposes: string[]; personal: boolean; status: string; created_by: string | null; created_at: Date; updated_at: Date; version: number }
  const MAPPING_COLUMNS = ['id', 'crm_type', 'crm_field', 'attribute_key', 'attribute_type', 'currency', 'label', 'purposes', 'personal', 'status', 'created_by', 'created_at', 'updated_at', 'version'] as const

  const mappingBodies = async (tx: TenantTx, rows: MappingRow[]) => {
    const ids = rows.map((r) => r.id)
    const warnings = ids.length ? await tx.selectFrom('crm_connector.mapping_warnings').select(['mapping_id', 'code', (eb) => eb.fn.countAll<string>().as('n')]).where('mapping_id', 'in', ids).groupBy(['mapping_id', 'code']).execute() : []
    return rows.map((r) => {
      const mine = warnings.filter((w) => w.mapping_id === r.id)
      return {
        id: r.id,
        crm_entity: r.crm_type,
        crm_field: r.crm_field,
        attribute_key: r.attribute_key,
        attribute_type: r.attribute_type,
        currency: r.currency,
        label: r.label,
        purposes: r.purposes,
        personal: r.personal,
        status: r.status,
        warnings: { records: mine.reduce((a, w) => a + Number(w.n), 0), by_code: Object.fromEntries(mine.map((w) => [w.code, Number(w.n)])) },
        created_by: r.created_by,
        created_at: r.created_at.toISOString(),
        updated_at: r.updated_at.toISOString(),
        version: r.version,
      }
    })
  }
  const mappingOr404 = async (ctx: ApiContext, forUpdate = false) => {
    let q = ctx.tx.selectFrom('crm_connector.field_mappings').select([...MAPPING_COLUMNS]).where('id', '=', String(ctx.params.id))
    if (forUpdate) q = q.forUpdate()
    const r = (await q.executeTakeFirst()) as MappingRow | undefined
    if (!r) throw problems.notFound()
    return r
  }

  // Pole z uloženého katalogu, které jde mapovat na zvolený typ (ADR-266). Katalog nese posouzení osobních údajů.
  const catalogField = async (tx: TenantTx, type: CrmType, key: string, target: AttributeType, currency: string | undefined, fieldPath = 'crm_field') => {
    const row = await catalogOf(tx, type)
    if (!row?.fetched_at) throw problems.conflict(msg('api.crm.katalog_nenacteny'))
    const field = (row.fields as CatalogField[]).find((f) => f.key === key)
    if (!field) throw problems.validation([{ field: fieldPath, message: msg('api.crm.pole_neexistuje', { field: key }) }])
    if (!field.mappable) throw problems.validation([{ field: fieldPath, message: msg('api.crm.pole_nejde_mapovat', { field: key }) }])
    if (!field.target_types.includes(target)) throw problems.validation([{ field: 'attribute_type', message: msg('api.crm.typ_nejde_prevest', { source: field.crm_type, target }) }])
    if (field.crm_type === 'money' && !currency) throw problems.validation([{ field: 'currency', message: msg('api.crm.mena_povinna') }])
    if (field.crm_type !== 'money' && currency) throw problems.validation([{ field: 'currency', message: msg('api.crm.mena_jen_u_castky') }])
    return field
  }

  const assertUnique = async (tx: TenantTx, type: string, field: string, key: string, exceptId: string | null) => {
    let q = tx.selectFrom('crm_connector.field_mappings').select(['crm_field', 'attribute_key']).where('crm_type', '=', type).where('status', '=', 'active').where((eb) => eb.or([eb('crm_field', '=', field), eb('attribute_key', '=', key)]))
    if (exceptId) q = q.where('id', '!=', exceptId)
    const clash = await q.executeTakeFirst()
    if (clash?.crm_field === field) throw problems.conflict(msg('api.crm.pole_uz_mapovano', { field }))
    if (clash) throw problems.conflict(msg('api.crm.atribut_uz_mapovan', { key }))
    const max = await deps.policies.get<number>(tx, 'crm_field_mappings_max_active')
    const active = Number((await tx.selectFrom('crm_connector.field_mappings').select((eb) => eb.fn.countAll<string>().as('n')).where('status', '=', 'active').executeTakeFirstOrThrow()).n)
    if (active >= max) throw problems.conflict(msg('api.crm.limit_mapovani', { limit: max }))
  }

  const previewBody = (p: { id: string; crm_type: string; crm_field: string; attribute_type: string; currency: string | null; state: string; sampled: number; accepted: number; empty: number; rejected: unknown; linked_subscribers: number; error_code: string | null; requested_by: string | null; created_at: Date; finished_at: Date | null }) => {
    const byCode = (p.rejected ?? {}) as Record<string, number>
    return {
      id: p.id,
      crm_entity: p.crm_type,
      crm_field: p.crm_field,
      attribute_type: p.attribute_type,
      currency: p.currency,
      state: p.state,
      sampled: p.sampled,
      accepted: p.accepted,
      empty: p.empty,
      rejected: { records: Object.values(byCode).reduce((a, n) => a + n, 0), by_code: byCode },
      linked_subscribers: p.linked_subscribers,
      error_code: p.error_code,
      requested_by: p.requested_by,
      created_at: p.created_at.toISOString(),
      finished_at: p.finished_at?.toISOString() ?? null,
    }
  }
  const recalcBody = (r: { id: string; state: string; records: number; subscribers: number; accepted: number; rejected: number; removed: number; error_code: string | null; requested_by: string | null; created_at: Date; started_at: Date | null; finished_at: Date | null }) => ({
    ...r,
    created_at: r.created_at.toISOString(),
    started_at: r.started_at?.toISOString() ?? null,
    finished_at: r.finished_at?.toISOString() ?? null,
  })

  const operations: ModuleDefinition['operations'] = {
    async getCrmFieldCatalog(ctx) {
      connected(ctx)
      const type = ctx.params.entity as CrmType
      return { status: 200, body: catalogBody(type, await catalogOf(ctx.tx, type)) }
    },
    async refreshCrmFieldCatalog(ctx) {
      connected(ctx)
      const type = ctx.params.entity as CrmType
      const row = await catalogOf(ctx.tx, type)
      if (!row?.refresh_requested_at) {
        await ctx.tx
          .insertInto('crm_connector.field_catalog')
          .values({ tenant_id: ctx.tenantId, crm_type: type, fields: json([]), fetched_at: null, error_code: null, refresh_requested_at: new Date() })
          .onConflict((oc) => oc.columns(['tenant_id', 'crm_type']).doUpdateSet({ refresh_requested_at: new Date() }))
          .execute()
        await enqueue(ctx.tx, 'crm_connector.refresh_field_catalog', { entity: type }, { correlationId: ctx.correlationId })
      }
      return { status: 202, body: catalogBody(type, await catalogOf(ctx.tx, type)) }
    },
    async listCrmFieldMappings(ctx) {
      const rows = (await ctx.tx.selectFrom('crm_connector.field_mappings').select([...MAPPING_COLUMNS]).orderBy('status').orderBy('crm_type').orderBy('created_at').execute()) as MappingRow[]
      return { status: 200, body: { items: await mappingBodies(ctx.tx, rows) } }
    },
    async getCrmFieldMapping(ctx) {
      const r = await mappingOr404(ctx)
      return { status: 200, body: (await mappingBodies(ctx.tx, [r]))[0], headers: { ETag: etag(r.version) } }
    },
    async createCrmFieldMapping(ctx) {
      connected(ctx)
      const input = ctx.body as { crm_entity: CrmType; crm_field: string; attribute_key: string; attribute_type: AttributeType; currency?: string; label: string; purposes: string[]; personal_data_acknowledged?: boolean }
      const field = await catalogField(ctx.tx, input.crm_entity, input.crm_field, input.attribute_type, input.currency)
      // Osobní údaj jde do Marketingu jen výslovně zvolený a jen s účelem (minimalizace, ADR-224 bod 3, ADR-266).
      if (field.personal && input.personal_data_acknowledged !== true) throw problems.validation([{ field: 'personal_data_acknowledged', message: msg('api.crm.osobni_udaj_potvrzeni') }])
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`crm_connector.field_mappings:${ctx.tenantId}`}, 0))`.execute(ctx.tx)
      await assertUnique(ctx.tx, input.crm_entity, input.crm_field, input.attribute_key, null)
      const def = await audience.defineCrmAttribute(ctx.tx, input.attribute_key, input.attribute_type)
      if ('conflict' in def) throw problems.conflict(msg('api.crm.atribut_jiny_typ', { key: input.attribute_key, type: def.conflict.type }))
      const row = (await ctx.tx
        .insertInto('crm_connector.field_mappings')
        .values({ tenant_id: ctx.tenantId, crm_type: input.crm_entity, crm_field: input.crm_field, crm_field_type: field.crm_type, attribute_key: input.attribute_key, attribute_type: input.attribute_type, currency: input.currency ?? null, label: input.label, purposes: input.purposes, personal: field.personal, created_by: ctx.principal.id, updated_by: ctx.principal.id })
        .returning([...MAPPING_COLUMNS])
        .executeTakeFirstOrThrow()) as MappingRow
      // Audit nese pole a účely, ne hodnoty (ADR-149).
      await writeAudit(ctx.tx, { actorType: 'user', actorId: ctx.principal.id, action: 'crm.field_mapping_created', entityType: 'crm_field_mapping', entityId: row.id, changedFields: [`${input.crm_entity}.${input.crm_field}`, ...input.purposes, ...(field.personal ? ['personal'] : [])], correlationId: ctx.correlationId })
      return { status: 201, body: (await mappingBodies(ctx.tx, [row]))[0], headers: { ETag: etag(row.version) } }
    },
    async updateCrmFieldMapping(ctx) {
      const current = await mappingOr404(ctx, true)
      requireVersion(ctx.ifMatch, current.version)
      const input = ctx.body as { label?: string; purposes?: string[]; status?: 'active' | 'archived' }
      if (input.status === 'active' && current.status === 'archived') {
        connected(ctx)
        // Obnovené mapování musí pole stále jít mapovat podle aktuálního katalogu.
        await catalogField(ctx.tx, current.crm_type as CrmType, current.crm_field, current.attribute_type as AttributeType, current.currency ?? undefined)
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`crm_connector.field_mappings:${ctx.tenantId}`}, 0))`.execute(ctx.tx)
        await assertUnique(ctx.tx, current.crm_type, current.crm_field, current.attribute_key, current.id)
      }
      if (input.status === 'archived' && current.status === 'active') await ctx.tx.deleteFrom('crm_connector.mapping_warnings').where('mapping_id', '=', current.id).execute()
      const row = (await ctx.tx
        .updateTable('crm_connector.field_mappings')
        .set((eb) => ({ ...(input.label !== undefined ? { label: input.label } : {}), ...(input.purposes ? { purposes: input.purposes } : {}), ...(input.status ? { status: input.status } : {}), updated_by: ctx.principal.id, updated_at: new Date(), version: eb('version', '+', 1) }))
        .where('id', '=', current.id)
        .returning([...MAPPING_COLUMNS])
        .executeTakeFirstOrThrow()) as MappingRow
      await writeAudit(ctx.tx, { actorType: 'user', actorId: ctx.principal.id, action: 'crm.field_mapping_changed', entityType: 'crm_field_mapping', entityId: row.id, changedFields: Object.keys(input), correlationId: ctx.correlationId })
      return { status: 200, body: (await mappingBodies(ctx.tx, [row]))[0], headers: { ETag: etag(row.version) } }
    },
    async createMappingPreview(ctx) {
      connected(ctx)
      const input = ctx.body as { crm_entity: CrmType; crm_field: string; attribute_type: AttributeType; currency?: string }
      const field = await catalogField(ctx.tx, input.crm_entity, input.crm_field, input.attribute_type, input.currency)
      const limit = await deps.policies.get<number>(ctx.tx, 'crm_mapping_previews_per_day')
      const day = await dailyCount(ctx.tx, 'crm_connector.mapping_previews')
      if (day.count >= limit) throw problems.rateLimited(day.retryAfter)
      const row = await ctx.tx
        .insertInto('crm_connector.mapping_previews')
        .values({ tenant_id: ctx.tenantId, crm_type: input.crm_entity, crm_field: input.crm_field, attribute_type: input.attribute_type, currency: input.currency ?? null, rejected: json({}), error_code: null, requested_by: ctx.principal.id, finished_at: null })
        .returningAll()
        .executeTakeFirstOrThrow()
      await enqueue(ctx.tx, 'crm_connector.preview_mapping', { id: row.id, crm_field_type: field.crm_type }, { correlationId: ctx.correlationId })
      return { status: 202, body: previewBody(row) }
    },
    async getMappingPreview(ctx) {
      const row = await ctx.tx.selectFrom('crm_connector.mapping_previews').selectAll().where('id', '=', String(ctx.params.id)).executeTakeFirst()
      if (!row) throw problems.notFound()
      return { status: 200, body: previewBody(row) }
    },
    async listAttributeRecalculations(ctx) {
      const rows = await ctx.tx.selectFrom('crm_connector.attribute_recalculations').select(['id', 'state', 'records', 'subscribers', 'accepted', 'rejected', 'removed', 'error_code', 'requested_by', 'created_at', 'started_at', 'finished_at']).orderBy('created_at', 'desc').limit(20).execute()
      return { status: 200, body: { items: rows.map(recalcBody) } }
    },
    async getAttributeRecalculation(ctx) {
      const row = await ctx.tx.selectFrom('crm_connector.attribute_recalculations').select(['id', 'state', 'records', 'subscribers', 'accepted', 'rejected', 'removed', 'error_code', 'requested_by', 'created_at', 'started_at', 'finished_at']).where('id', '=', String(ctx.params.id)).executeTakeFirst()
      if (!row) throw problems.notFound()
      return { status: 200, body: recalcBody(row) }
    },
    async createAttributeRecalculation(ctx) {
      connected(ctx)
      const limit = await deps.policies.get<number>(ctx.tx, 'crm_attribute_recalculations_per_day')
      const day = await dailyCount(ctx.tx, 'crm_connector.attribute_recalculations')
      const open = await ctx.tx.selectFrom('crm_connector.attribute_recalculations').select('id').where('state', 'in', ['queued', 'running']).executeTakeFirst()
      if (open) throw problems.conflict(msg('api.crm.prepocet_bezi'))
      if (day.count >= limit) throw problems.rateLimited(day.retryAfter)
      const row = await ctx.tx
        .insertInto('crm_connector.attribute_recalculations')
        .values({ tenant_id: ctx.tenantId, error_code: null, requested_by: ctx.principal.id, started_at: null, finished_at: null })
        .returning(['id', 'state', 'records', 'subscribers', 'accepted', 'rejected', 'removed', 'error_code', 'requested_by', 'created_at', 'started_at', 'finished_at'])
        .executeTakeFirstOrThrow()
      await enqueue(ctx.tx, 'crm_connector.recalculate', { id: row.id, phase: 'contact', cursor: null }, { correlationId: ctx.correlationId })
      await writeAudit(ctx.tx, { actorType: 'user', actorId: ctx.principal.id, action: 'crm.attributes_recalculation_requested', entityType: 'attribute_recalculation', entityId: row.id, correlationId: ctx.correlationId })
      return { status: 202, body: recalcBody(row) }
    },
  }

  return {
    id: 'crm_connector',
    category: 'connector',
    dependsOn: ['tenants', 'audience', 'privacy', 'sequences', 'scoring'],
    schema: 'crm_connector',
    inboundVerifiers: { crm: verifyCrm },
    inboxHandlers: { crm: inbox },
    operations,
    outboxHandlers: {
      'crm_connector.confirm_erasure': confirmErasure,
      'crm_connector.refresh_field_catalog': async (item) => {
        await refreshCatalog(item.tenantId, item.payload.entity as CrmType)
        return 'done'
      },
      'crm_connector.preview_mapping': runPreview,
      'crm_connector.recalculate': recalculateStep,
    },
    jobs: [
      { name: 'crm_connector.users', intervalSeconds: async (tx) => 60 * (await deps.policies.get<number>(tx, 'crm_users_refresh_minutes')), run: refreshUsers },
      { name: 'crm_connector.reconcile', intervalSeconds: async (tx) => 3600 * (await deps.policies.get<number>(tx, 'crm_reconciliation_interval_hours')), run: reconcile },
      {
        name: 'crm_connector.field_catalog',
        intervalSeconds: async (tx) => 3600 * (await deps.policies.get<number>(tx, 'crm_field_catalog_refresh_hours')),
        // Úloha selže, když se katalog nenačetl, takže plánovač ji zkusí do 5 minut znovu.
        run: async (tenantId) => {
          if (!deps.connections.has(tenantId)) return
          const codes = [await refreshCatalog(tenantId, 'contact'), await refreshCatalog(tenantId, 'lead')].filter((c): c is string => c !== null)
          if (codes.length) throw new RetryableError(codes[0]!)
        },
      },
    ],
  }
}

// Zámky pro restore-cli: kopie záznamů CRM z položky deníku výmazů se po obnově smažou znovu.
export async function forgetCrmRecords(tx: TenantTx, records: { record_type: string; record_id: string }[]): Promise<number> {
  let n = 0
  for (const r of records) await tx.deleteFrom('crm_connector.mapping_warnings').where('crm_type', '=', r.record_type).where('crm_id', '=', r.record_id).execute()
  for (const r of records) n += Number((await tx.deleteFrom('crm_connector.records').where('crm_type', '=', r.record_type).where('crm_id', '=', r.record_id).executeTakeFirst()).numDeletedRows)
  return n
}
