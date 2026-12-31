import { sql } from 'kysely'
import type { TenantTx } from '../../platform/db.js'
import type { ModuleDefinition } from '../../platform/modules.js'

// Odběratelé (ADR-224 bod 1). Souhlas se váže na adresu, ne na kontakt CRM, proto odkaz na CRM je jen odkaz (bod 2).
export type Subscriber = {
  id: string
  email: string | null
  emailHash: Buffer | null
  locale: string
  status: 'active' | 'erased'
  source: 'form' | 'crm' | 'api'
  crmContactId: string | null
  crmLeadId: string | null
  confirmedAt: Date | null
  createdAt: Date
  updatedAt: Date
  version: number
}

export type CrmType = 'contact' | 'lead'

export type AudiencePort = {
  get(tx: TenantTx, id: string): Promise<Subscriber | null>
  getMany(tx: TenantTx, ids: string[]): Promise<Subscriber[]>
  findByHash(tx: TenantTx, hash: Buffer): Promise<Subscriber | null>
  findByHashes(tx: TenantTx, hashes: Buffer[]): Promise<Subscriber[]>
  findByCrmRef(tx: TenantTx, type: CrmType, crmId: string): Promise<Subscriber[]>
  list(tx: TenantTx, opts: { limit: number; before: { t: string; id: string } | null; hash: Buffer | null; status: string | null }): Promise<Subscriber[]>
  createOrGet(tx: TenantTx, input: { email: string; hash: Buffer; locale: string; source: Subscriber['source']; firstName?: string | null; lastName?: string | null }): Promise<{ subscriber: Subscriber; created: boolean }>
  markConfirmed(tx: TenantTx, id: string): Promise<void>
  // Jazyk komunikace propojeného odběratele podle CRM (ADR-238).
  setLocale(tx: TenantTx, id: string, locale: string): Promise<void>
  linkCrm(tx: TenantTx, id: string, type: CrmType, crmId: string): Promise<void>
  // Odebere odkaz na záznam CRM všem odběratelům kromě uvedeného, například po změně adresy kontaktu (ADR-224 bod 2).
  unlinkCrm(tx: TenantTx, type: CrmType, crmId: string, exceptId: string | null): Promise<number>
  // Sloučení v CRM: odběratelé přejdou na přeživší záznam (ADR-224 bod 3).
  moveCrmRef(tx: TenantTx, type: CrmType, fromId: string, toId: string): Promise<number>
  lockedIds(tx: TenantTx, ids: string[]): Promise<Set<string>>
  lock(tx: TenantTx, ids: string[], requestId: string): Promise<void>
  unlock(tx: TenantTx, requestId: string): Promise<number>
  // Výmaz: adresa a otisk pryč, stav erased, zámky pryč (ADR-225 bod 3). Vrací počet vymazaných.
  erase(tx: TenantTx, ids: string[]): Promise<number>
  // Údaje pro proměnné šablony (ADR-258). Jméno má jen odběratel bez vazby na CRM (ADR-249 bod 5), atributy z mapování
  // polí CRM přibudou s M3.
  personalization(tx: TenantTx, id: string): Promise<{ id: string; email: string | null; firstName: string | null; lastName: string | null; locale: string; status: Subscriber['status']; confirmedAt: Date | null } | null>
  // Smaže nepotvrzené odběratele z formuláře bez vazby na CRM (ADR-231 bod 3). Vrací id smazaných.
  deleteUnconfirmed(tx: TenantTx, ids: string[]): Promise<string[]>
}

type Row = {
  id: string
  email: string | null
  email_hash: Buffer | null
  locale: string
  status: string
  source: string
  crm_contact_id: string | null
  crm_lead_id: string | null
  confirmed_at: Date | null
  created_at: Date
  updated_at: Date
  version: number
}

const COLUMNS = ['id', 'email', 'email_hash', 'locale', 'status', 'source', 'crm_contact_id', 'crm_lead_id', 'confirmed_at', 'created_at', 'updated_at', 'version'] as const

const toSubscriber = (r: Row): Subscriber => ({
  id: r.id,
  email: r.email,
  emailHash: r.email_hash,
  locale: r.locale,
  status: r.status as Subscriber['status'],
  source: r.source as Subscriber['source'],
  crmContactId: r.crm_contact_id,
  crmLeadId: r.crm_lead_id,
  confirmedAt: r.confirmed_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  version: r.version,
})

const refColumn = (type: CrmType) => (type === 'contact' ? 'crm_contact_id' : 'crm_lead_id')

export function audienceModule(): { module: ModuleDefinition; port: AudiencePort } {
  const select = (tx: TenantTx) => tx.selectFrom('audience.subscribers').select([...COLUMNS])
  const port: AudiencePort = {
    async get(tx, id) {
      const r = await select(tx).where('id', '=', id).executeTakeFirst()
      return r ? toSubscriber(r) : null
    },
    async getMany(tx, ids) {
      if (!ids.length) return []
      return (await select(tx).where('id', 'in', ids).execute()).map(toSubscriber)
    },
    async findByHash(tx, hash) {
      const r = await select(tx).where('email_hash', '=', hash).executeTakeFirst()
      return r ? toSubscriber(r) : null
    },
    async findByHashes(tx, hashes) {
      if (!hashes.length) return []
      return (await select(tx).where('email_hash', 'in', hashes).execute()).map(toSubscriber)
    },
    async findByCrmRef(tx, type, crmId) {
      return (await select(tx).where(refColumn(type), '=', crmId).execute()).map(toSubscriber)
    },
    async list(tx, opts) {
      let q = select(tx)
      if (opts.hash) q = q.where('email_hash', '=', opts.hash)
      if (opts.status) q = q.where('status', '=', opts.status)
      if (opts.before) q = q.where(sql<boolean>`(created_at, id) < (${opts.before.t}::timestamptz, ${opts.before.id}::uuid)`)
      return (await q.orderBy('created_at', 'desc').orderBy('id', 'desc').limit(opts.limit).execute()).map(toSubscriber)
    },
    async createOrGet(tx, input) {
      const inserted = await tx
        .insertInto('audience.subscribers')
        .values({ tenant_id: tx.tenantId, email: input.email, email_hash: input.hash, first_name: input.firstName ?? null, last_name: input.lastName ?? null, locale: input.locale, source: input.source, crm_contact_id: null, crm_lead_id: null, confirmed_at: null, erased_at: null })
        .onConflict((oc) => oc.columns(['tenant_id', 'email_hash']).where('email_hash', 'is not', null).doNothing())
        .returning([...COLUMNS])
        .executeTakeFirst()
      if (inserted) return { subscriber: toSubscriber(inserted), created: true }
      const existing = await port.findByHash(tx, input.hash)
      if (!existing) throw new Error('Odběratel podle otisku nenalezen po konfliktu')
      return { subscriber: existing, created: false }
    },
    async markConfirmed(tx, id) {
      await tx.updateTable('audience.subscribers').set((eb) => ({ confirmed_at: sql`coalesce(confirmed_at, now())`, updated_at: new Date(), version: eb('version', '+', 1) })).where('id', '=', id).execute()
    },
    async setLocale(tx, id, locale) {
      await tx.updateTable('audience.subscribers').set((eb) => ({ locale, updated_at: new Date(), version: eb('version', '+', 1) })).where('id', '=', id).where('status', '=', 'active').execute()
    },
    async linkCrm(tx, id, type, crmId) {
      await tx
        .updateTable('audience.subscribers')
        .set((eb) => ({ [refColumn(type)]: crmId, updated_at: new Date(), version: eb('version', '+', 1) }))
        .where('id', '=', id)
        .where((eb) => eb.or([eb(refColumn(type), 'is', null), eb(refColumn(type), '!=', crmId)]))
        .execute()
    },
    async unlinkCrm(tx, type, crmId, exceptId) {
      let q = tx.updateTable('audience.subscribers').set((eb) => ({ [refColumn(type)]: null, updated_at: new Date(), version: eb('version', '+', 1) })).where(refColumn(type), '=', crmId)
      if (exceptId) q = q.where('id', '!=', exceptId)
      return Number((await q.executeTakeFirst()).numUpdatedRows)
    },
    async moveCrmRef(tx, type, fromId, toId) {
      const r = await tx.updateTable('audience.subscribers').set((eb) => ({ [refColumn(type)]: toId, updated_at: new Date(), version: eb('version', '+', 1) })).where(refColumn(type), '=', fromId).executeTakeFirst()
      return Number(r.numUpdatedRows)
    },
    async lockedIds(tx, ids) {
      if (!ids.length) return new Set()
      return new Set((await tx.selectFrom('audience.erasure_locks').select('subscriber_id').where('subscriber_id', 'in', ids).execute()).map((r) => r.subscriber_id))
    },
    async lock(tx, ids, requestId) {
      if (!ids.length) return
      await tx
        .insertInto('audience.erasure_locks')
        .values(ids.map((id) => ({ tenant_id: tx.tenantId, subscriber_id: id, request_id: requestId, acquired_at: new Date() })))
        .onConflict((oc) => oc.columns(['tenant_id', 'subscriber_id', 'request_id']).doNothing())
        .execute()
    },
    async unlock(tx, requestId) {
      return Number((await tx.deleteFrom('audience.erasure_locks').where('request_id', '=', requestId).executeTakeFirst()).numDeletedRows)
    },
    async erase(tx, ids) {
      if (!ids.length) return 0
      await tx.deleteFrom('audience.erasure_locks').where('subscriber_id', 'in', ids).execute()
      const r = await tx
        .updateTable('audience.subscribers')
        .set((eb) => ({ email: null, email_hash: null, first_name: null, last_name: null, status: 'erased', crm_contact_id: null, crm_lead_id: null, erased_at: new Date(), updated_at: new Date(), version: eb('version', '+', 1) }))
        .where('id', 'in', ids)
        .where('status', '!=', 'erased')
        .executeTakeFirst()
      return Number(r.numUpdatedRows)
    },
    async personalization(tx, id) {
      const r = await tx.selectFrom('audience.subscribers').select(['id', 'email', 'first_name', 'last_name', 'locale', 'status', 'confirmed_at']).where('id', '=', id).executeTakeFirst()
      return r ? { id: r.id, email: r.email, firstName: r.first_name, lastName: r.last_name, locale: r.locale, status: r.status as Subscriber['status'], confirmedAt: r.confirmed_at } : null
    },
    async deleteUnconfirmed(tx, ids) {
      if (!ids.length) return []
      const rows = await tx
        .deleteFrom('audience.subscribers')
        .where('id', 'in', ids)
        .where('confirmed_at', 'is', null)
        .where('source', '=', 'form')
        .where('crm_contact_id', 'is', null)
        .where('crm_lead_id', 'is', null)
        .where(({ not, exists, selectFrom }) => not(exists(selectFrom('audience.erasure_locks as l').select('l.subscriber_id').whereRef('l.subscriber_id', '=', 'audience.subscribers.id'))))
        .returning('id')
        .execute()
      return rows.map((r) => r.id)
    },
  }
  return { port, module: { id: 'audience', category: 'domain', dependsOn: ['tenants'], schema: 'audience' } }
}
