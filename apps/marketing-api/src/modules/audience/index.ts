import { sql, type RawBuilder, type SqlBool } from 'kysely'
import type { TenantTx } from '../../platform/db.js'
import type { ModuleDefinition } from '../../platform/modules.js'
import type { SegmentFieldDef, SegmentFieldProvider, SubscriberKey, SubscriberRow } from '../../platform/segment-sql.js'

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

// Atributy odběratele (ADR-266). Hodnota je převedená podle typu, string do 1000 znaků, string_list nejvýš 100 položek.
export const ATTRIBUTE_TYPES = ['string', 'number', 'boolean', 'date', 'datetime', 'string_list'] as const
export type AttributeType = (typeof ATTRIBUTE_TYPES)[number]
export type AttributeValue = string | number | boolean | string[]
export type AttributeDefinition = { id: string; key: string; type: AttributeType; source: 'crm' }
export type SubscriberAttribute = { key: string; type: AttributeType; value: AttributeValue; sourceEntity: CrmType; updatedAt: Date }
// Hodnota atributu z jednoho záznamu CRM. null odebere hodnotu (pole bez hodnoty nebo nepřevedená hodnota).
export type AttributeWrite = { attributeId: string; value: AttributeValue | null }
export type LockOrigin = 'crm' | 'marketing'
// Účel atributu z mapování polí CRM (ADR-266 bod 2). Vynucuje ho segment (segmentation) a šablona (personalization).
export type AttributePurpose = 'segmentation' | 'personalization'
export type AttributeUse = { purposes: AttributePurpose[]; label: string; personal: boolean }
export type CatalogAttribute = { id: string; key: string; type: AttributeType; label: string; personal: boolean }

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
  // Zámek výmazu. origin marketing je žádost v Marketingu o odběratele bez vazby na CRM (ADR-269).
  lock(tx: TenantTx, ids: string[], requestId: string, origin?: LockOrigin): Promise<void>
  unlock(tx: TenantTx, requestId: string): Promise<number>
  // Zámky odběratele podle původu, například rozpracovaná žádost v Marketingu na detailu odběratele.
  locksOf(tx: TenantTx, id: string): Promise<{ requestId: string; origin: LockOrigin }[]>
  // Výmaz: adresa a otisk pryč, stav erased, zámky a atributy pryč (ADR-225 bod 3). Vrací počty vymazaných.
  erase(tx: TenantTx, ids: string[]): Promise<{ subscribers: number; attributes: number }>
  // Definice atributu se zdrojem crm, založí ji, pokud neexistuje. Atribut se stejným klíčem jiného typu vrací konflikt.
  defineCrmAttribute(tx: TenantTx, key: string, type: AttributeType): Promise<AttributeDefinition | { conflict: AttributeDefinition }>
  attributesByKey(tx: TenantTx, keys: string[]): Promise<Map<string, AttributeDefinition>>
  // Zapíše hodnoty atributů z jednoho záznamu CRM. replaceAll odebere i hodnoty atributů, které v seznamu nejsou
  // (přepočet podle aktivních mapování, ADR-268). Vrací počty zapsaných a odebraných hodnot.
  setCrmAttributes(tx: TenantTx, subscriberId: string, type: CrmType, crmId: string, values: AttributeWrite[], opts: { replaceAll: boolean }): Promise<{ written: number; removed: number }>
  // Atributy odběratele, z kontaktu přednostně před leadem (ADR-266).
  attributesOf(tx: TenantTx, id: string): Promise<SubscriberAttribute[]>
  // Počet aktivních odběratelů propojených se záznamem entity, pro náhled dopadu mapování (ADR-267).
  countLinked(tx: TenantTx, type: CrmType): Promise<number>
  // Údaje pro proměnné šablony (ADR-258). Jméno má jen odběratel bez vazby na CRM (ADR-249 bod 5), atributy z mapování
  // polí CRM přibudou s M3.
  personalization(tx: TenantTx, id: string): Promise<{ id: string; email: string | null; firstName: string | null; lastName: string | null; locale: string; status: Subscriber['status']; confirmedAt: Date | null } | null>
  // Smaže nepotvrzené odběratele z formuláře bez vazby na CRM (ADR-231 bod 3). Vrací id smazaných.
  deleteUnconfirmed(tx: TenantTx, ids: string[]): Promise<string[]>
  // Účely, popisky a příznak osobního údaje atributů podle aktivních mapování dodává konektor CRM (volitelný port,
  // ADR-282). Bez registrace nemá žádný atribut účel, takže se nepoužije v segmentu ani v šabloně (fail-closed).
  registerAttributeUse(fn: (tx: TenantTx) => Promise<Map<string, AttributeUse>>): void
  // Atributy s daným účelem (ADR-266 bod 3).
  attributeCatalog(tx: TenantTx, purpose: AttributePurpose): Promise<CatalogAttribute[]>
  // Hodnoty vybraných atributů odběratelů, z kontaktu přednostně před leadem, klíčem je attr.<klíč>.
  attributeValues(tx: TenantTx, subscriberIds: string[], attributes: CatalogAttribute[]): Promise<Map<string, Record<string, AttributeValue>>>
  // Poskytovatelé polí segmentu modulu: údaje odběratele a atributy s účelem segmentace (ADR-282).
  segmentProviders(): SegmentFieldProvider[]
  // Aktivní odběratelé splňující podmínku po stránkách podle id. unlockedOnly vynechá odběratele se zámkem výmazu.
  selectSegment(tx: TenantTx, where: (row: SubscriberRow) => RawBuilder<SqlBool>, opts: { afterId: string | null; limit: number; unlockedOnly: boolean }): Promise<SubscriberKey[]>
  countSegment(tx: TenantTx, where: (row: SubscriberRow) => RawBuilder<SqlBool>, opts: { locks: 'any' | 'unlocked' | 'locked' }): Promise<number>
  // Posluchač zámku výmazu a výmazu odběratelů v transakci změny, například zastavení běhů řad (volitelný port, ADR-304).
  onLifecycle(listener: LifecycleListener): void
}

export type LifecycleListener = (tx: TenantTx, event: { type: 'locked' | 'erased'; subscriberIds: string[] }) => Promise<void>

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

// Údaje odběratele v Marketingu pro podmínky segmentu (ADR-282). Okamžiky se zaokrouhlí na milisekundy stejně jako
// v paměti, aby SQL a vyhodnocení dávaly stejný výsledek.
const SUBSCRIBER_FIELDS: SegmentFieldDef[] = [
  { key: 'locale', type: 'string', group: 'subscriber', label: null, personal: false },
  { key: 'source', type: 'enum', values: ['form', 'crm', 'api'], group: 'subscriber', label: null, personal: false },
  { key: 'created_at', type: 'datetime', group: 'subscriber', label: null, personal: false },
  { key: 'confirmed_at', type: 'datetime', group: 'subscriber', label: null, personal: false },
  { key: 'crm_contact_linked', type: 'boolean', group: 'subscriber', label: null, personal: false },
  { key: 'crm_lead_linked', type: 'boolean', group: 'subscriber', label: null, personal: false },
]

// Typ pole podmínky podle typu atributu. Seznam textů je vícenásobný číselník bez pevných hodnot.
const ATTRIBUTE_CONDITION_TYPE: Record<AttributeType, SegmentFieldDef['type']> = { string: 'string', number: 'number', boolean: 'boolean', date: 'date', datetime: 'datetime', string_list: 'multi_enum' }

export function attributeConditionField(a: CatalogAttribute, group: SegmentFieldDef['group'] = 'attribute'): SegmentFieldDef {
  return { key: `attr.${a.key}`, type: ATTRIBUTE_CONDITION_TYPE[a.type], group, label: a.label, personal: a.personal, ref: a.id }
}

export function audienceModule(): { module: ModuleDefinition; port: AudiencePort } {
  const select = (tx: TenantTx) => tx.selectFrom('audience.subscribers').select([...COLUMNS])
  let attributeUse: ((tx: TenantTx) => Promise<Map<string, AttributeUse>>) | null = null
  const lifecycle: LifecycleListener[] = []
  const notify = async (tx: TenantTx, type: 'locked' | 'erased', subscriberIds: string[]) => {
    for (const l of lifecycle) await l(tx, { type, subscriberIds })
  }
  const ms = (d: Date | null) => (d ? new Date(Math.floor(d.getTime())).toISOString() : null)

  const subscriberProvider: SegmentFieldProvider = {
    group: 'subscriber',
    async fields() {
      return SUBSCRIBER_FIELDS
    },
    valueSql(field) {
      switch (field.key) {
        case 'locale':
          return sql`to_jsonb(s.locale)`
        case 'source':
          return sql`to_jsonb(s.source)`
        case 'created_at':
          return sql`to_jsonb(date_trunc('milliseconds', s.created_at))`
        case 'confirmed_at':
          return sql`to_jsonb(date_trunc('milliseconds', s.confirmed_at))`
        case 'crm_contact_linked':
          return sql`to_jsonb(s.crm_contact_id IS NOT NULL)`
        case 'crm_lead_linked':
          return sql`to_jsonb(s.crm_lead_id IS NOT NULL)`
        default:
          return sql`NULL::jsonb`
      }
    },
    async values(tx, subscribers) {
      const out = new Map<string, Record<string, unknown>>()
      if (!subscribers.length) return out
      const rows = await tx.selectFrom('audience.subscribers').select(['id', 'locale', 'source', 'created_at', 'confirmed_at', 'crm_contact_id', 'crm_lead_id']).where('id', 'in', subscribers.map((x) => x.id)).execute()
      for (const r of rows) out.set(r.id, { locale: r.locale, source: r.source, created_at: ms(r.created_at), confirmed_at: ms(r.confirmed_at), crm_contact_linked: r.crm_contact_id !== null, crm_lead_linked: r.crm_lead_id !== null })
      return out
    },
  }

  const attributeProvider: SegmentFieldProvider = {
    group: 'attribute',
    async fields(tx) {
      return (await port.attributeCatalog(tx, 'segmentation')).map((a) => attributeConditionField(a))
    },
    valueSql(field) {
      if (!field.ref) return sql`NULL::jsonb`
      // Hodnota z kontaktu má přednost před hodnotou z leadu (ADR-266 bod 1).
      return sql`(SELECT v.value FROM audience.subscriber_attributes v WHERE v.subscriber_id = s.id AND v.attribute_id = ${field.ref}::uuid ORDER BY (v.crm_type = 'contact') DESC LIMIT 1)`
    },
    async values(tx, subscribers, fields) {
      const attrs = fields.filter((f) => f.ref).map((f) => ({ id: f.ref!, key: f.key.slice(5), type: 'string' as AttributeType, label: '', personal: false }))
      const vals = await port.attributeValues(tx, subscribers.map((x) => x.id), attrs)
      return new Map([...vals].map(([id, v]) => [id, v as Record<string, unknown>]))
    },
  }

  const locksClause = (locks: 'any' | 'unlocked' | 'locked') =>
    locks === 'any' ? sql<SqlBool>`TRUE` : sql<SqlBool>`${sql.raw(locks === 'locked' ? '' : 'NOT ')}EXISTS (SELECT 1 FROM audience.erasure_locks l WHERE l.subscriber_id = s.id)`
  const rowRefs: SubscriberRow = { id: sql<string>`s.id`, emailHash: sql<Buffer | null>`s.email_hash` }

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
      // Hodnoty atributů z dřívějšího záznamu téže entity k odběrateli nepatří.
      await tx.deleteFrom('audience.subscriber_attributes').where('subscriber_id', '=', id).where('crm_type', '=', type).where('crm_id', '!=', crmId).execute()
      await tx
        .updateTable('audience.subscribers')
        .set((eb) => ({ [refColumn(type)]: crmId, updated_at: new Date(), version: eb('version', '+', 1) }))
        .where('id', '=', id)
        .where((eb) => eb.or([eb(refColumn(type), 'is', null), eb(refColumn(type), '!=', crmId)]))
        .execute()
    },
    async unlinkCrm(tx, type, crmId, exceptId) {
      let attrs = tx.deleteFrom('audience.subscriber_attributes').where('crm_type', '=', type).where('crm_id', '=', crmId)
      if (exceptId) attrs = attrs.where('subscriber_id', '!=', exceptId)
      await attrs.execute()
      let q = tx.updateTable('audience.subscribers').set((eb) => ({ [refColumn(type)]: null, updated_at: new Date(), version: eb('version', '+', 1) })).where(refColumn(type), '=', crmId)
      if (exceptId) q = q.where('id', '!=', exceptId)
      return Number((await q.executeTakeFirst()).numUpdatedRows)
    },
    async moveCrmRef(tx, type, fromId, toId) {
      // Hodnoty sloučeného záznamu zůstanou do dočtení přeživšího, které je přepíše podle jeho dat.
      await tx.updateTable('audience.subscriber_attributes').set({ crm_id: toId }).where('crm_type', '=', type).where('crm_id', '=', fromId).execute()
      const r = await tx.updateTable('audience.subscribers').set((eb) => ({ [refColumn(type)]: toId, updated_at: new Date(), version: eb('version', '+', 1) })).where(refColumn(type), '=', fromId).executeTakeFirst()
      return Number(r.numUpdatedRows)
    },
    async lockedIds(tx, ids) {
      if (!ids.length) return new Set()
      return new Set((await tx.selectFrom('audience.erasure_locks').select('subscriber_id').where('subscriber_id', 'in', ids).execute()).map((r) => r.subscriber_id))
    },
    async lock(tx, ids, requestId, origin = 'crm') {
      if (!ids.length) return
      await tx
        .insertInto('audience.erasure_locks')
        .values(ids.map((id) => ({ tenant_id: tx.tenantId, subscriber_id: id, request_id: requestId, acquired_at: new Date(), origin })))
        .onConflict((oc) => oc.columns(['tenant_id', 'subscriber_id', 'request_id']).doNothing())
        .execute()
      await notify(tx, 'locked', ids)
    },
    async unlock(tx, requestId) {
      return Number((await tx.deleteFrom('audience.erasure_locks').where('request_id', '=', requestId).executeTakeFirst()).numDeletedRows)
    },
    async locksOf(tx, id) {
      return (await tx.selectFrom('audience.erasure_locks').select(['request_id', 'origin']).where('subscriber_id', '=', id).orderBy('acquired_at').execute()).map((r) => ({ requestId: r.request_id, origin: r.origin as LockOrigin }))
    },
    async erase(tx, ids) {
      if (!ids.length) return { subscribers: 0, attributes: 0 }
      await notify(tx, 'erased', ids)
      await tx.deleteFrom('audience.erasure_locks').where('subscriber_id', 'in', ids).execute()
      const attrs = await tx.deleteFrom('audience.subscriber_attributes').where('subscriber_id', 'in', ids).executeTakeFirst()
      const r = await tx
        .updateTable('audience.subscribers')
        .set((eb) => ({ email: null, email_hash: null, first_name: null, last_name: null, status: 'erased', crm_contact_id: null, crm_lead_id: null, erased_at: new Date(), updated_at: new Date(), version: eb('version', '+', 1) }))
        .where('id', 'in', ids)
        .where('status', '!=', 'erased')
        .executeTakeFirst()
      return { subscribers: Number(r.numUpdatedRows), attributes: Number(attrs.numDeletedRows) }
    },
    async defineCrmAttribute(tx, key, type) {
      const inserted = await tx.insertInto('audience.attributes').values({ tenant_id: tx.tenantId, key, type, source: 'crm' }).onConflict((oc) => oc.columns(['tenant_id', 'key']).doNothing()).returning(['id', 'key', 'type', 'source']).executeTakeFirst()
      const row = inserted ?? (await tx.selectFrom('audience.attributes').select(['id', 'key', 'type', 'source']).where('key', '=', key).executeTakeFirstOrThrow())
      const def: AttributeDefinition = { id: row.id, key: row.key, type: row.type as AttributeType, source: row.source as 'crm' }
      return def.type === type && def.source === 'crm' ? def : { conflict: def }
    },
    async attributesByKey(tx, keys) {
      if (!keys.length) return new Map()
      const rows = await tx.selectFrom('audience.attributes').select(['id', 'key', 'type', 'source']).where('key', 'in', keys).execute()
      return new Map(rows.map((r) => [r.key, { id: r.id, key: r.key, type: r.type as AttributeType, source: r.source as 'crm' }]))
    },
    async setCrmAttributes(tx, subscriberId, type, crmId, values, opts) {
      let written = 0
      let removed = 0
      const now = new Date()
      for (const v of values) {
        if (v.value === null) {
          removed += Number((await tx.deleteFrom('audience.subscriber_attributes').where('subscriber_id', '=', subscriberId).where('attribute_id', '=', v.attributeId).where('crm_type', '=', type).executeTakeFirst()).numDeletedRows)
          continue
        }
        const value = JSON.stringify(v.value)
        await tx
          .insertInto('audience.subscriber_attributes')
          .values({ tenant_id: tx.tenantId, subscriber_id: subscriberId, attribute_id: v.attributeId, crm_type: type, crm_id: crmId, value, updated_at: now })
          .onConflict((oc) => oc.columns(['tenant_id', 'subscriber_id', 'attribute_id', 'crm_type']).doUpdateSet({ crm_id: crmId, value, updated_at: now }))
          .execute()
        written++
      }
      if (opts.replaceAll) {
        let q = tx.deleteFrom('audience.subscriber_attributes').where('subscriber_id', '=', subscriberId).where('crm_type', '=', type)
        const keep = values.filter((v) => v.value !== null).map((v) => v.attributeId)
        if (keep.length) q = q.where('attribute_id', 'not in', keep)
        removed += Number((await q.executeTakeFirst()).numDeletedRows)
      }
      return { written, removed }
    },
    async attributesOf(tx, id) {
      const rows = await tx
        .selectFrom('audience.subscriber_attributes as v')
        .innerJoin('audience.attributes as a', (j) => j.onRef('a.tenant_id', '=', 'v.tenant_id').onRef('a.id', '=', 'v.attribute_id'))
        .select(['a.key', 'a.type', 'v.value', 'v.crm_type', 'v.updated_at'])
        .where('v.subscriber_id', '=', id)
        .orderBy('a.key')
        .execute()
      const out = new Map<string, SubscriberAttribute>()
      for (const r of rows) {
        const prev = out.get(r.key)
        if (prev && prev.sourceEntity === 'contact') continue
        out.set(r.key, { key: r.key, type: r.type as AttributeType, value: r.value as AttributeValue, sourceEntity: r.crm_type as CrmType, updatedAt: r.updated_at })
      }
      return [...out.values()]
    },
    async countLinked(tx, type) {
      const r = await tx.selectFrom('audience.subscribers').select((eb) => eb.fn.countAll<string>().as('n')).where(refColumn(type), 'is not', null).where('status', '=', 'active').executeTakeFirstOrThrow()
      return Number(r.n)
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
    onLifecycle(listener) {
      lifecycle.push(listener)
    },
    registerAttributeUse(fn) {
      attributeUse = fn
    },
    async attributeCatalog(tx, purpose) {
      if (!attributeUse) return []
      const use = await attributeUse(tx)
      const keys = [...use].filter(([, u]) => u.purposes.includes(purpose)).map(([k]) => k)
      if (!keys.length) return []
      const defs = await port.attributesByKey(tx, keys)
      return keys
        .filter((k) => defs.has(k))
        .sort()
        .map((k) => ({ id: defs.get(k)!.id, key: k, type: defs.get(k)!.type, label: use.get(k)!.label, personal: use.get(k)!.personal }))
    },
    async attributeValues(tx, subscriberIds, attributes) {
      const out = new Map<string, Record<string, AttributeValue>>()
      if (!subscriberIds.length || !attributes.length) return out
      const keyOf = new Map(attributes.map((a) => [a.id, a.key]))
      const rows = await tx
        .selectFrom('audience.subscriber_attributes')
        .select(['subscriber_id', 'attribute_id', 'crm_type', 'value'])
        .where('subscriber_id', 'in', subscriberIds)
        .where('attribute_id', 'in', [...keyOf.keys()])
        .orderBy('subscriber_id')
        // Kontakt přepíše lead, proto se čte lead první.
        .orderBy(sql`crm_type = 'contact'`)
        .execute()
      for (const r of rows) {
        const rec = out.get(r.subscriber_id) ?? {}
        rec[`attr.${keyOf.get(r.attribute_id)}`] = r.value as AttributeValue
        out.set(r.subscriber_id, rec)
      }
      return out
    },
    segmentProviders() {
      return [subscriberProvider, attributeProvider]
    },
    async selectSegment(tx, where, opts) {
      const after = opts.afterId ? sql<SqlBool>`s.id > ${opts.afterId}::uuid` : sql<SqlBool>`TRUE`
      const r = await sql<{ id: string; email_hash: Buffer | null }>`
        SELECT s.id, s.email_hash FROM audience.subscribers s
         WHERE s.status = 'active' AND ${after} AND ${locksClause(opts.unlockedOnly ? 'unlocked' : 'any')} AND ${where(rowRefs)}
         ORDER BY s.id LIMIT ${opts.limit}`.execute(tx)
      return r.rows.map((x) => ({ id: x.id, emailHash: x.email_hash }))
    },
    async countSegment(tx, where, opts) {
      const r = await sql<{ n: number }>`
        SELECT count(*)::int AS n FROM audience.subscribers s
         WHERE s.status = 'active' AND ${locksClause(opts.locks)} AND ${where(rowRefs)}`.execute(tx)
      return r.rows[0]!.n
    },
  }
  return { port, module: { id: 'audience', category: 'domain', dependsOn: ['tenants'], schema: 'audience' } }
}
