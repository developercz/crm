import { withCustomFields } from '../../platform/custom-fields.js'
import { randomUUID } from 'node:crypto'
import { sql, type Selectable } from 'kysely'
import type { OperationHandler, RequestContext } from '../../platform/modules.js'
import type { Database, Db, Tx } from '../../platform/db.js'
import { ownerInScope } from '../../platform/permissions.js'
import { msg, problems } from '../../platform/problem.js'
import { etag, requireVersion } from '../../platform/http.js'
import { sortedPage, type SortSpec } from '../../platform/sort.js'
import { recordChange } from '../../platform/change.js'
import { ownerInactiveCondition, requireActiveUsers } from '../../platform/users.js'
import { auditImported, originColumns, originOf, type ImportWriter, type RecordOrigin } from '../../platform/origin.js'
import { resolveLegalEntity } from './legal-entities.js'

// Sloupce, podle kterých jde seznam řadit (ADR-125).
// updated_at slouží synchronizaci integrací s filtrem updated_since (ADR-234).
export const CONTACT_SORT: SortSpec = {
  columns: {
    last_name: { ref: 'last_name', type: 'text', nullable: false },
    created_at: { ref: 'created_at', type: 'timestamptz', nullable: false },
    updated_at: { ref: 'updated_at', type: 'timestamptz', nullable: false },
  },
  default: '-created_at',
}

type Row = Selectable<Database['core.contacts']>

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null)

function toContact(r: Row, accounts: Map<string, string>) {
  return {
    id: r.id,
    account_id: r.account_id,
    account_name: r.account_id ? (accounts.get(r.account_id) ?? null) : null,
    legal_entity_id: r.legal_entity_id,
    ...(r.first_name !== null ? { first_name: r.first_name } : {}),
    last_name: r.last_name,
    email: r.email,
    phone: r.phone,
    owner_id: r.owner_id,
    master_source: r.master_source,
    status: r.status,
    merged_into_id: r.merged_into_id,
    anonymized_at: iso(r.anonymized_at),
    erasure_pending: r.erasure_pending,
    preferred_locale: r.preferred_locale ?? null,
    custom: r.custom ?? {},
    origin: originOf(r),
    updated_at: iso(r.updated_at),
    version: r.version,
  }
}

// Název firmy se vrací i pro firmu mimo rozsah dat uživatele, patří ke kontextu kontaktu (ADR-120).
async function present(db: Db | Tx, rows: Row[]) {
  const ids = [...new Set(rows.map((r) => r.account_id).filter((id): id is string => !!id))]
  const names = ids.length ? await db.selectFrom('core.accounts').select(['id', 'name']).where('id', 'in', ids).execute() : []
  const accounts = new Map(names.map((a) => [a.id, a.name]))
  return rows.map((r) => toContact(r, accounts))
}

const presentOne = async (db: Db | Tx, r: Row) => (await present(db, [r]))[0]!

async function loadVisible(ctx: RequestContext, id: string, forUpdate: boolean): Promise<Row> {
  let q = ctx.db.selectFrom('core.contacts').selectAll().where('id', '=', id)
  if (forUpdate) q = q.forUpdate()
  const row = await q.executeTakeFirst()
  if (!row) throw problems.notFound()
  const owners = await ctx.visibleOwners()
  if (owners && !owners.includes(row.owner_id)) throw problems.notFound()
  return row
}

// Změnu blokuje sloučení, anonymizace, archivace a běžící výmaz (ADR-59, ADR-68, ADR-83).
function assertWritable(row: Row) {
  if (row.erasure_pending) throw problems.conflict(msg('api.core.na_kontakt_bezi_zadost'))
  if (row.anonymized_at) throw problems.subjectAnonymized(msg('api.core.kontakt_je_anonymizovany'))
  if (row.merged_into_id) throw problems.conflict(msg('api.core.kontakt_je_slouceny_do'))
  if (row.status === 'archived') throw problems.conflict(msg('api.core.kontakt_je_archivovany'))
}

// Vrací právní subjekt firmy, který kontakt bez zadaného subjektu převezme (ADR-176).
async function requireAccount(ctx: RequestContext, accountId: string | null | undefined): Promise<string | null> {
  if (!accountId) return null
  // Sdílený zámek řádku do konce transakce, takže kontakt nepřeskočí souběžné sloučení firmy (ADR-172).
  const account = await ctx.db.selectFrom('core.accounts').select(['status', 'merged_into_id', 'owner_id', 'legal_entity_id']).where('id', '=', accountId).forShare().executeTakeFirst()
  // Firma mimo rozsah dat se chová jako neexistující (ADR-127).
  if (!account || !(await ownerInScope(ctx, account.owner_id))) throw problems.validation([{ field: 'account_id', message: msg('api.core.firma_neexistuje') }])
  // Kontakt sloučené firmy by zůstal u archivované firmy, sloučení přesouvá kontakty na přeživší jen jednou (ADR-172).
  if (account.merged_into_id) throw problems.conflict(msg('api.core.firma_je_sloucena_do'))
  if (account.status !== 'active') throw problems.validation([{ field: 'account_id', message: msg('api.core.firma_neni_aktivni') }])
  return account.legal_entity_id
}

const escapeLike = (s: string) => s.toLowerCase().replace(/[%_\\]/g, '\\$&')

// Založení kontaktu, volá ho i konverze leadu (ADR-66).
export async function insertContact(
  ctx: RequestContext,
  b: { account_id?: string | null; first_name?: string | null; last_name: string; email?: string | null; phone?: string | null; owner_id: string; custom?: Record<string, unknown>; legal_entity_id?: string; preferred_locale?: string | null },
  opts: { system?: boolean } = {},
): Promise<Row> {
  const tx = ctx.db as Tx
  // Kontakt bez zadaného subjektu převezme subjekt firmy, bez firmy výchozí subjekt (ADR-176).
  const legalEntityId = await resolveLegalEntity(tx, b.legal_entity_id, await requireAccount(ctx, b.account_id))
  // Vlastník musí být známý aktivní uživatel (ADR-138).
  await requireActiveUsers(tx, [{ field: 'owner_id', id: b.owner_id }])
  // Vlastní pole podle metadat s výchozími hodnotami, konverze povinná pole nevynucuje (ADR-197).
  const custom = await ctx.customFields.prepare('contact', 'create', b.custom, {}, { enforceRequired: !opts.system })
  const id = randomUUID()
  const row = await tx
    .insertInto('core.contacts')
    .values({
      id,
      account_id: b.account_id ?? null,
      first_name: b.first_name ?? null,
      last_name: b.last_name,
      email: b.email ?? null,
      phone: b.phone ?? null,
      legal_entity_id: legalEntityId,
      owner_id: b.owner_id,
      master_source: 'crm',
      status: 'active',
      merged_into_id: null,
      anonymized_at: null,
      erasure_pending: false,
      preferred_locale: b.preferred_locale ?? null,
      custom: JSON.stringify(custom.values),
      version: 1,
    })
    .returningAll()
    .executeTakeFirstOrThrow()
  await recordChange(ctx, {
    event: {
      type: 'contact.created',
      aggregateType: 'contact',
      aggregateId: id,
      aggregateVersion: 1,
      data: { contact_id: id, account_id: row.account_id, owner_id: row.owner_id, legal_entity_id: row.legal_entity_id, master_source: 'crm' },
    },
    audit: { action: 'contact.created', entityType: 'contact', entityId: id, changedFields: withCustomFields(Object.keys(b), custom.changed) },
  })
    return row
}

// Kontakt z běhu importu (ADR-143). Stejná pravidla jako založení přes API: firma je aktivní a vlastník je známý aktivní
// uživatel (ADR-138). Kontakt se stejným původem se nezakládá znovu, ani když je mezitím sloučený nebo anonymizovaný,
// aby import vymazanou osobu ze zdroje neobnovil (zadání C6, R3). Nepublikuje contact.created (ADR-143).
export async function importContact(
  w: ImportWriter,
  b: { account_id: string | null; first_name: string | null; last_name: string; email: string | null; phone: string | null; owner_id: string; custom?: Record<string, unknown>; preferred_locale?: string | null },
  origin: RecordOrigin,
): Promise<{ result: 'created'; id: string; view: () => Promise<Record<string, unknown>> } | { result: 'existing'; id: string }> {
  const existing = await w.tx.selectFrom('core.contacts').select('id').where('origin_system', '=', origin.system).where('origin_object', '=', origin.object).where('origin_id', '=', origin.id).executeTakeFirst()
  if (existing) return { result: 'existing', id: existing.id }
  if (b.account_id) {
    const account = await w.tx.selectFrom('core.accounts').select(['status', 'merged_into_id']).where('id', '=', b.account_id).forShare().executeTakeFirst()
    if (!account) throw problems.validation([{ field: 'account_id', message: msg('api.core.firma_neexistuje') }])
    if (account.merged_into_id) throw problems.conflict(msg('api.core.firma_je_sloucena_do'))
    if (account.status !== 'active') throw problems.validation([{ field: 'account_id', message: msg('api.core.firma_neni_aktivni') }])
  }
  await requireActiveUsers(w.tx, [{ field: 'owner_id', id: b.owner_id }])
  const id = randomUUID()
  const row = await w.tx
    .insertInto('core.contacts')
    .values({
      id,
      account_id: b.account_id,
      first_name: b.first_name,
      last_name: b.last_name,
      email: b.email,
      phone: b.phone,
      legal_entity_id: w.legalEntityId,
      owner_id: b.owner_id,
      master_source: 'crm',
      status: 'active',
      merged_into_id: null,
      anonymized_at: null,
      erasure_pending: false,
      preferred_locale: b.preferred_locale ?? null,
      custom: JSON.stringify(b.custom ?? {}),
      version: 1,
      ...originColumns(origin),
    })
    .returningAll()
    .executeTakeFirstOrThrow()
  await auditImported(w, 'contact.imported', 'contact', id, withCustomFields(Object.keys(b).filter((k) => b[k as keyof typeof b] !== null), Object.keys(b.custom ?? {})))
  return { result: 'created', id, view: () => presentOne(w.tx, row) }
}

// Stav kontaktu pro navázání převedených záznamů. Sloučený kontakt se převede na přeživší (ADR-68).
export type ImportedContactState = { id: string; active: boolean; locked: boolean; anonymized: boolean }

// Kontakty podle původu ve zdroji, sloučené převedené na přeživší.
export async function contactsByOrigin(tx: Tx, system: string, object: string, ids: string[]): Promise<Map<string, ImportedContactState>> {
  const out = new Map<string, ImportedContactState>()
  if (!ids.length) return out
  const cols = ['id', 'merged_into_id', 'status', 'erasure_pending', 'anonymized_at'] as const
  const rows = await tx.selectFrom('core.contacts').select([...cols, 'origin_id']).where('origin_system', '=', system).where('origin_object', '=', object).where('origin_id', 'in', ids).execute()
  for (const r of rows) {
    let current: Pick<Row, (typeof cols)[number]> = r
    for (let hops = 0; current.merged_into_id && hops < 10; hops++) {
      current = await tx.selectFrom('core.contacts').select([...cols]).where('id', '=', current.merged_into_id).executeTakeFirstOrThrow()
    }
    out.set(r.origin_id!, {
      id: current.id,
      active: current.status === 'active' && !current.merged_into_id && !current.anonymized_at,
      locked: current.erasure_pending,
      anonymized: !!current.anonymized_at,
    })
  }
  return out
}

// Původ zahrnutých kontaktů pro výmaz v modulu import, který podle něj smaže problémy běhů s id osoby ve zdroji (ADR-107).
export async function contactOrigins(tx: Tx, ids: string[]): Promise<RecordOrigin[]> {
  if (!ids.length) return []
  const rows = await tx.selectFrom('core.contacts').select(['origin_system', 'origin_object', 'origin_id']).where('id', 'in', ids).where('origin_system', 'is not', null).execute()
  return rows.map((r) => originOf(r)!)
}

export const contactOperations: Record<string, OperationHandler> = {
  async listContacts(ctx) {
    const limit: number = ctx.query.limit
    const owners = await ctx.visibleOwners()
    let q = ctx.db.selectFrom('core.contacts').selectAll()
    if (owners) q = q.where('owner_id', 'in', owners)
    if (ctx.query.account_id) q = q.where('account_id', '=', ctx.query.account_id)
    // Změny od času pro rekonciliaci integrací (ADR-234).
    if (ctx.query.updated_since) q = q.where('updated_at', '>=', new Date(ctx.query.updated_since))
    // Fronta záznamů neaktivních vlastníků k přeřazení (ADR-150).
    if (ctx.query.owner_inactive !== undefined) q = q.where(await ownerInactiveCondition(ctx.db, 'owner_id', ctx.query.owner_inactive))
    if (ctx.query.q) {
      const term = String(ctx.query.q).trim()
      q = q.where((eb) =>
        eb.or([
          eb(sql`lower(last_name)`, 'like', `${escapeLike(term)}%`),
          eb(sql`lower(email)`, '=', term.toLowerCase()),
          eb('phone', '=', term),
        ]),
      )
    }
    const { page, next_cursor } = await sortedPage(q, { spec: CONTACT_SORT, sort: ctx.query.sort, cursor: ctx.query.cursor, limit, idRef: 'id', ctx })
    return { status: 200, body: { items: await present(ctx.db, page), next_cursor } }
  },

  async createContact(ctx) {
    const row = await insertContact(ctx, ctx.body)
    const body = await presentOne(ctx.db, row)
    await ctx.validationRules.check('contact', 'create', null, body)
    return { status: 201, body, headers: { ETag: etag(1) } }
  },

  async getContact(ctx) {
    const row = await loadVisible(ctx, ctx.params.id, false)
    return { status: 200, body: await presentOne(ctx.db, row), headers: { ETag: etag(row.version) } }
  },

  async updateContact(ctx) {
    const tx = ctx.db as Tx
    const row = await loadVisible(ctx, ctx.params.id, true)
    requireVersion(ctx.ifMatch, row.version)
    assertWritable(row)
    const b = ctx.body
    if (b.account_id !== undefined) await requireAccount(ctx, b.account_id)
    const changes: Record<string, unknown> = {}
    for (const k of ['account_id', 'first_name', 'last_name', 'email', 'phone', 'owner_id', 'preferred_locale'] as const) {
      if (b[k] !== undefined && b[k] !== row[k]) changes[k] = b[k]
    }
    // Ověřuje se jen nový vlastník. Úprava jiného pole kontaktu s neaktivním vlastníkem projde (ADR-138, ADR-150).
    if (changes.owner_id) await requireActiveUsers(tx, [{ field: 'owner_id', id: b.owner_id }])
    let customChanged: string[] = []
    if (b.custom !== undefined) {
      const custom = await ctx.customFields.prepare('contact', 'update', b.custom, (row.custom ?? {}) as Record<string, unknown>, { recordId: row.id })
      if (custom.changed.length) {
        changes.custom = JSON.stringify(custom.values)
        customChanged = custom.changed
      }
    }
    const changed = Object.keys(changes)
    if (!changed.length) {
      ctx.validationRules.unchanged('contact')
      return { status: 200, body: await presentOne(ctx.db, row), headers: { ETag: etag(row.version) } }
    }
    const version = row.version + 1
    const before = await presentOne(ctx.db, row)
    const updated = await tx
      .updateTable('core.contacts')
      .set({ ...changes, version, updated_at: new Date() })
      .where('id', '=', row.id)
      .returningAll()
      .executeTakeFirstOrThrow()
    const after = await presentOne(ctx.db, updated)
    await ctx.validationRules.check('contact', 'update', before, after)
    // Událost nese jen názvy polí, ne hodnoty, protože jde o osobní údaje (ADR-61).
    await recordChange(ctx, {
      event: { type: 'contact.updated', aggregateType: 'contact', aggregateId: row.id, aggregateVersion: version, data: { contact_id: row.id, changed_fields: changed } },
      audit: { action: 'contact.updated', entityType: 'contact', entityId: row.id, changedFields: withCustomFields(changed, customChanged) },
    })
    return { status: 200, body: after, headers: { ETag: etag(version) } }
  },

  async archiveContact(ctx) {
    const tx = ctx.db as Tx
    const row = await loadVisible(ctx, ctx.params.id, true)
    requireVersion(ctx.ifMatch, row.version)
    if (row.status === 'archived') throw problems.invalidTransition(msg('api.core.kontakt_uz_je_archivovany'))
    assertWritable(row)
    const version = row.version + 1
    const updated = await tx
      .updateTable('core.contacts')
      .set({ status: 'archived', version, updated_at: new Date() })
      .where('id', '=', row.id)
      .returningAll()
      .executeTakeFirstOrThrow()
    await recordChange(ctx, {
      event: { type: 'contact.archived', aggregateType: 'contact', aggregateId: row.id, aggregateVersion: version, data: { contact_id: row.id } },
      audit: { action: 'contact.archived', entityType: 'contact', entityId: row.id, changedFields: ['status'] },
    })
    return { status: 200, body: await presentOne(ctx.db, updated), headers: { ETag: etag(version) } }
  },
}
