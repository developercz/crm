import { randomUUID } from 'node:crypto'
import { json, type TenantTx } from '../../platform/db.js'
import { JournalRejected, type Journals } from '../../platform/journal.js'
import { problems } from '../../platform/problem.js'
import type { ModuleDefinition } from '../../platform/modules.js'
import type { AudiencePort } from '../audience/index.js'
import type { ConsentPort } from '../consent/index.js'
import type { DeliveryPort } from '../delivery/index.js'

// Výmaz v Marketingu (ADR-225). Modul vlastní průběh výmazu a deník výmazů, data maže přes porty modulů, které je vlastní.
// Adresa zůstane jen jako klíčovaný otisk v potlačovacím seznamu (bod 3, stanovisko P7). Důkazy souhlasu bez adresy
// zůstávají do stanoviska P6.

export type ErasureCounts = { subscribers: number; consent_states: number; doi_requests: number; crm_records: number }

export type ErasureEntry = {
  schema_version: 1
  entry_id: string
  tenant_id: string
  occurred_at: string
  origin: 'crm'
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
}

export function privacyModule(deps: { journals: Journals; audience: AudiencePort; consent: ConsentPort; delivery: DeliveryPort }): { module: ModuleDefinition; port: PrivacyPort } {
  const wipe = async (tx: TenantTx, subscriberIds: string[], hashes: Buffer[]) => {
    const subs = await deps.audience.getMany(tx, subscriberIds)
    const all = new Map<string, Buffer>()
    for (const h of [...hashes, ...subs.flatMap((s) => (s.emailHash ? [s.emailHash] : []))]) all.set(h.toString('hex'), h)
    // Odběratel s adresou ze zahrnutého záznamu CRM, i když nemá odkaz na CRM (přihlásil se formulářem).
    for (const s of await deps.audience.findByHashes(tx, [...all.values()])) if (!subscriberIds.includes(s.id)) subscriberIds = [...subscriberIds, s.id]
    const consent = await deps.consent.eraseFor(tx, subscriberIds)
    for (const h of all.values()) {
      await deps.delivery.suppress(tx, h, 'erasure', null)
      await deps.delivery.forgetHash(tx, h)
    }
    const erased = await deps.audience.erase(tx, subscriberIds)
    return { subscriberIds, hashes: [...all.keys()], erased, consent }
  }

  const port: PrivacyPort = {
    async erase(tx, input) {
      const r = await wipe(tx, input.subscriberIds, input.extraHashes)
      const counts: ErasureCounts = { subscribers: r.erased, consent_states: r.consent.consentStates, doi_requests: r.consent.doiRequests, crm_records: input.crmRecordsDeleted }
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
      try {
        await deps.journals.write('erasure', entry)
      } catch (e) {
        if (e instanceof JournalRejected) throw problems.journalUnavailable()
        throw e
      }
      return counts
    },
    async replay(tx, entry) {
      const done = await tx.selectFrom('privacy.erasures').select('id').where('journal_entry_id', '=', entry.entry_id).executeTakeFirst()
      if (done) return 'already_applied'
      const r = await wipe(tx, entry.subscriber_ids, entry.suppression_hashes.map((h) => Buffer.from(h, 'hex')))
      await tx
        .insertInto('privacy.erasures')
        .values({ tenant_id: tx.tenantId, request_id: entry.request_id, origin: 'journal_replay', subscriber_ids: r.subscriberIds, counts: json({ subscribers: r.erased, consent_states: r.consent.consentStates, doi_requests: r.consent.doiRequests, crm_records: 0 }), journal_entry_id: entry.entry_id })
        .execute()
      return 'applied'
    },
  }
  return { port, module: { id: 'privacy', category: 'domain', dependsOn: ['tenants', 'audience', 'consent', 'delivery'], schema: 'privacy' } }
}
