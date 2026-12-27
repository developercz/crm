import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import type { OperationHandler, RequestContext } from '../../platform/modules.js'
import type { Database, Tx } from '../../platform/db.js'
import { msg, problems } from '../../platform/problem.js'
import { etag, requireVersion } from '../../platform/http.js'
import { sortedPage, type SortSpec } from '../../platform/sort.js'
import { writeAudit } from '../../platform/audit.js'
import { ownerInactiveCondition, requireActiveUsers } from '../../platform/users.js'
import { resolveLegalEntity } from './legal-entities.js'
import { auditImported, originColumns, originOf, type ImportWriter, type RecordOrigin } from '../../platform/origin.js'
import { withCustomFields } from '../../platform/custom-fields.js'

// Sloupce, podle kterých jde seznam řadit (ADR-125).
export const ACCOUNT_SORT: SortSpec = { columns: { name: { ref: 'name', type: 'text', nullable: false }, created_at: { ref: 'created_at', type: 'timestamptz', nullable: false } }, default: '-created_at' }

type Row = Database['core.accounts'] extends infer T ? { [K in keyof T]: any } : never

function toAccount(r: Row) {
  return {
    id: r.id,
    name: r.name,
    ico: r.ico,
    dic: r.dic,
    erp_id: r.erp_id,
    legal_entity_id: r.legal_entity_id,
    owner_id: r.owner_id,
    status: r.status,
    merged_into_id: r.merged_into_id,
    custom: r.custom ?? {},
    origin: originOf(r),
    version: r.version,
    created_at: new Date(r.created_at).toISOString(),
    updated_at: new Date(r.updated_at).toISOString(),
  }
}

const actor = (ctx: RequestContext) => ({ type: 'user' as const, id: ctx.principal.id })

// Záznam mimo rozsah dat se tváří jako neexistující (ADR-28).
async function loadVisible(ctx: RequestContext, id: string, forUpdate: boolean): Promise<Row> {
  let q = ctx.db.selectFrom('core.accounts').selectAll().where('id', '=', id)
  if (forUpdate) q = q.forUpdate()
  const row = (await q.executeTakeFirst()) as Row | undefined
  if (!row) throw problems.notFound()
  const owners = await ctx.visibleOwners()
  if (owners && !owners.includes(row.owner_id)) throw problems.notFound()
  return row
}

function assertWritable(row: Row) {
  if (row.merged_into_id) throw problems.conflict(msg('api.core.firma_je_sloucena_do'))
  if (row.status === 'archived') throw problems.conflict(msg('api.core.firma_je_archivovana'))
}

// Založení firmy, volá ho i konverze leadu (ADR-66).
// Bez zadaného subjektu dostane firma výchozí subjekt, konverze předá subjekt leadu (ADR-176).
// Vlastní pole se ověří podle metadat a dostanou výchozí hodnoty. Založení systémem (konverze) povinná pole nevynucuje,
// protože uživatel hodnoty zadat nemohl (ADR-197).
export async function insertAccount(ctx: RequestContext, b: { name: string; ico?: string; owner_id: string; custom?: Record<string, unknown>; legal_entity_id?: string }, opts: { system?: boolean } = {}): Promise<Row> {
  const tx = ctx.db as Tx
  const legalEntityId = await resolveLegalEntity(tx, b.legal_entity_id, null)
  // Vlastník musí být známý aktivní uživatel (ADR-138).
  await requireActiveUsers(tx, [{ field: 'owner_id', id: b.owner_id }])
  const custom = await ctx.customFields.prepare('account', 'create', b.custom, {}, { enforceRequired: !opts.system })
  const id = randomUUID()
  const row = (await tx
    .insertInto('core.accounts')
    .values({
      id,
      name: b.name,
      ico: b.ico ?? null,
      dic: null,
      erp_id: null,
      legal_entity_id: legalEntityId,
      owner_id: b.owner_id,
      status: 'active',
      merged_into_id: null,
      custom: JSON.stringify(custom.values),
      version: 1,
    })
    .returningAll()
    .executeTakeFirstOrThrow()
    .catch((e) => {
      if (e?.code === '23505') throw problems.conflict(msg('api.core.aktivni_firma_se_stejnym'))
      throw e
    })) as Row
  await ctx.events.write(tx, {
    type: 'account.created',
    aggregateType: 'account',
    aggregateId: id,
    aggregateVersion: 1,
    actor: actor(ctx),
    correlationId: ctx.correlationId,
    data: { account_id: id, owner_id: row.owner_id, legal_entity_id: row.legal_entity_id },
  })
  await writeAudit(tx, {
    actorType: 'user',
    actorId: ctx.principal.id,
    action: 'account.created',
    entityType: 'account',
    entityId: id,
    changedFields: withCustomFields(Object.keys(b), custom.changed),
    correlationId: ctx.correlationId,
  })
    return row
}

// Firma z běhu importu (ADR-143). Stejná pravidla jako založení přes API: vlastník je známý aktivní uživatel (ADR-138)
// a IČO je jedinečné mezi aktivními firmami (ADR-55). Firma se stejným původem se nezakládá znovu. IČO, které už má
// aktivní firma, se nezapíše a volající nabídne shodu deduplikaci, protože jde nejspíš o tutéž firmu (ADR-68, zadání C6).
// Nepublikuje account.created, import posílá jen událost o dokončení běhu. erp_id import nikdy nezapisuje (ADR-24, ADR-55).
export async function importAccount(
  w: ImportWriter,
  b: { name: string; ico?: string | null; owner_id: string; custom?: Record<string, unknown> },
  origin: RecordOrigin,
): Promise<{ result: 'created'; id: string; icoHolderId: string | null; view: () => Promise<Record<string, unknown>> } | { result: 'existing'; id: string }> {
  const existing = await w.tx.selectFrom('core.accounts').select('id').where('origin_system', '=', origin.system).where('origin_object', '=', origin.object).where('origin_id', '=', origin.id).executeTakeFirst()
  if (existing) return { result: 'existing', id: existing.id }
  await requireActiveUsers(w.tx, [{ field: 'owner_id', id: b.owner_id }])
  const holder = b.ico ? await w.tx.selectFrom('core.accounts').select('id').where('ico', '=', b.ico).where('status', '=', 'active').executeTakeFirst() : undefined
  const id = randomUUID()
  // Hodnoty vlastních polí ověřil modul import podle metadat (ADR-204), výchozí hodnoty import nedoplňuje.
  const row = await w.tx
    .insertInto('core.accounts')
    .values({
      id,
      name: b.name,
      ico: holder ? null : (b.ico ?? null),
      dic: null,
      erp_id: null,
      legal_entity_id: w.legalEntityId,
      owner_id: b.owner_id,
      status: 'active',
      merged_into_id: null,
      custom: JSON.stringify(b.custom ?? {}),
      version: 1,
      ...originColumns(origin),
    })
    .returningAll()
    .executeTakeFirstOrThrow()
  await auditImported(w, 'account.imported', 'account', id, withCustomFields(Object.keys(b).filter((k) => !(k === 'ico' && holder)), Object.keys(b.custom ?? {})))
  // Stav záznamu ve tvaru odpovědi API pro přehled porušení pravidel ve zkušebním běhu (ADR-204).
  return { result: 'created', id, icoHolderId: holder?.id ?? null, view: async () => toAccount(row) }
}

// Firmy podle původu ve zdroji. Sloučená firma se převede na přeživší, aby se na ni navázaly kontakty a obchody (ADR-68).
export async function accountsByOrigin(tx: Tx, system: string, object: string, ids: string[]): Promise<Map<string, { id: string; active: boolean }>> {
  const out = new Map<string, { id: string; active: boolean }>()
  if (!ids.length) return out
  const rows = await tx.selectFrom('core.accounts').select(['id', 'origin_id', 'merged_into_id', 'status']).where('origin_system', '=', system).where('origin_object', '=', object).where('origin_id', 'in', ids).execute()
  for (const r of rows) {
    let current = { id: r.id, mergedInto: r.merged_into_id, status: r.status }
    for (let hops = 0; current.mergedInto && hops < 10; hops++) {
      const next = await tx.selectFrom('core.accounts').select(['id', 'merged_into_id', 'status']).where('id', '=', current.mergedInto).executeTakeFirstOrThrow()
      current = { id: next.id, mergedInto: next.merged_into_id, status: next.status }
    }
    out.set(r.origin_id!, { id: current.id, active: current.status === 'active' && !current.mergedInto })
  }
  return out
}

export const accountOperations: Record<string, OperationHandler> = {
  async listAccounts(ctx) {
    const limit: number = ctx.query.limit
    const owners = await ctx.visibleOwners()
    let q = ctx.db.selectFrom('core.accounts').selectAll()
    if (owners) q = q.where('owner_id', 'in', owners)
    // Fronta záznamů neaktivních vlastníků k přeřazení (ADR-150).
    if (ctx.query.owner_inactive !== undefined) q = q.where(await ownerInactiveCondition(ctx.db, 'owner_id', ctx.query.owner_inactive))
    if (ctx.query.q) {
      const term = String(ctx.query.q)
      q = q.where((eb) =>
        eb.or([eb(sql`lower(name)`, 'like', `${term.toLowerCase().replace(/[%_\\]/g, '\\$&')}%`), eb('ico', '=', term)]),
      )
    }
    const { page, next_cursor } = await sortedPage(q, { spec: ACCOUNT_SORT, sort: ctx.query.sort, cursor: ctx.query.cursor, limit, idRef: 'id', ctx })
    return { status: 200, body: { items: (page as Row[]).map(toAccount), next_cursor } }
  },

  async createAccount(ctx) {
    const row = await insertAccount(ctx, ctx.body)
    const body = toAccount(row)
    // Validační pravidla uživatelského zápisu v téže transakci, porušení vrátí 422 a nic se neuloží (ADR-201).
    await ctx.validationRules.check('account', 'create', null, body)
    return { status: 201, body, headers: { ETag: etag(1) } }
  },

  async getAccount(ctx) {
    const row = await loadVisible(ctx, ctx.params.id, false)
    return { status: 200, body: toAccount(row), headers: { ETag: etag(row.version) } }
  },

  async updateAccount(ctx) {
    const tx = ctx.db as Tx
    const row = await loadVisible(ctx, ctx.params.id, true)
    requireVersion(ctx.ifMatch, row.version)
    assertWritable(row)
    const b = ctx.body
    const changes: Record<string, unknown> = {}
    if (b.name !== undefined && b.name !== row.name) changes.name = b.name
    if (b.owner_id !== undefined && b.owner_id !== row.owner_id) changes.owner_id = b.owner_id
    // Ověřuje se jen nový vlastník. Úprava jiného pole firmy s neaktivním vlastníkem projde (ADR-138, ADR-150).
    if (changes.owner_id) await requireActiveUsers(tx, [{ field: 'owner_id', id: b.owner_id }])
    let customChanged: string[] = []
    if (b.custom !== undefined) {
      const custom = await ctx.customFields.prepare('account', 'update', b.custom, (row.custom ?? {}) as Record<string, unknown>, { recordId: row.id })
      if (custom.changed.length) {
        changes.custom = JSON.stringify(custom.values)
        customChanged = custom.changed
      }
    }
    const changed = Object.keys(changes)
    if (!changed.length) {
      ctx.validationRules.unchanged('account')
      return { status: 200, body: toAccount(row), headers: { ETag: etag(row.version) } }
    }
    const version = row.version + 1
    const updated = (await tx
      .updateTable('core.accounts')
      .set({ ...changes, version, updated_at: new Date() })
      .where('id', '=', row.id)
      .returningAll()
      .executeTakeFirstOrThrow()) as Row
    await ctx.validationRules.check('account', 'update', toAccount(row), toAccount(updated))
    await ctx.events.write(tx, {
      type: 'account.updated',
      aggregateType: 'account',
      aggregateId: row.id,
      aggregateVersion: version,
      actor: actor(ctx),
      correlationId: ctx.correlationId,
      data: { account_id: row.id, changed_fields: changed },
    })
    await writeAudit(tx, {
      actorType: 'user',
      actorId: ctx.principal.id,
      action: 'account.updated',
      entityType: 'account',
      entityId: row.id,
      changedFields: withCustomFields(changed, customChanged),
      correlationId: ctx.correlationId,
    })
    return { status: 200, body: toAccount(updated), headers: { ETag: etag(version) } }
  },

  async archiveAccount(ctx) {
    const tx = ctx.db as Tx
    const row = await loadVisible(ctx, ctx.params.id, true)
    requireVersion(ctx.ifMatch, row.version)
    if (row.status === 'archived') throw problems.invalidTransition(msg('api.core.firma_uz_je_archivovana'))
    const version = row.version + 1
    const updated = (await tx
      .updateTable('core.accounts')
      .set({ status: 'archived', version, updated_at: new Date() })
      .where('id', '=', row.id)
      .returningAll()
      .executeTakeFirstOrThrow()) as Row
    await ctx.events.write(tx, {
      type: 'account.archived',
      aggregateType: 'account',
      aggregateId: row.id,
      aggregateVersion: version,
      actor: actor(ctx),
      correlationId: ctx.correlationId,
      data: { account_id: row.id },
    })
    await writeAudit(tx, {
      actorType: 'user',
      actorId: ctx.principal.id,
      action: 'account.archived',
      entityType: 'account',
      entityId: row.id,
      changedFields: ['status'],
      correlationId: ctx.correlationId,
    })
    return { status: 200, body: toAccount(updated), headers: { ETag: etag(version) } }
  },
}
