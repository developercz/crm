import { randomUUID } from 'node:crypto'
import type { Selectable } from 'kysely'
import { implement, type MergeEntity, type ModuleDefinition, type RequestContext } from '../../platform/modules.js'
import { leadDuplicatesPort } from '../leads/ports.js'
import type { Database, Db, Tx } from '../../platform/db.js'
import type { Handler } from '../../platform/events.js'
import { visibleOwners } from '../../platform/permissions.js'
import { msg, problems } from '../../platform/problem.js'
import { decodeCursor, encodeCursor, etag, requireVersion } from '../../platform/http.js'
import { writeAudit } from '../../platform/audit.js'
import { accountMatches, accountSnapshot, accountState, contactMatches, contactSnapshot, contactState, mergeAccounts, mergeContacts } from '../core/index.js'
import { leadInfo, leadMatches, leadSnapshot, mergeLeads } from '../leads/index.js'

type CandidateRow = Selectable<Database['dedupe.candidates']>
type LinkRow = Selectable<Database['dedupe.record_links']>
const WRITE: Record<MergeEntity, string> = { account: 'crm:accounts:write', contact: 'crm:contacts:write', lead: 'crm:leads:write' }
const READ: Record<MergeEntity, string> = { account: 'crm:accounts:read', contact: 'crm:contacts:read', lead: 'crm:leads:read' }
const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null)

function toCandidate(c: CandidateRow) {
  return {
    id: Number(c.id),
    entity_type: c.entity_type,
    incoming: c.incoming ?? {},
    record_id: c.record_id,
    candidate_id: c.candidate_id,
    score: Number(c.score),
    status: c.status,
    resolution: c.resolution ?? null,
    decided_by: c.decided_by,
    decided_at: iso(c.decided_at),
    version: c.version,
  }
}

function toLink(l: LinkRow) {
  return {
    id: l.id,
    entity_type: l.entity_type,
    record_ids: [l.record_a, l.record_b],
    source: l.source,
    dedupe_candidate_id: l.dedupe_candidate_id === null ? null : Number(l.dedupe_candidate_id),
    status: l.status,
    removal_cause: l.removal_cause,
    created_by: l.created_by,
    created_at: iso(l.created_at),
    removed_at: iso(l.removed_at),
    version: l.version,
  }
}

const pair = (a: string, b: string): [string, string] => (a < b ? [a, b] : [b, a])

// Vlastník záznamu, nebo undefined, když záznam neexistuje.
async function ownerOf(db: Db | Tx, entity: MergeEntity, id: string): Promise<string | null | undefined> {
  if (entity === 'account') {
    const a = await accountState(db, id)
    return a.exists ? a.ownerId : undefined
  }
  if (entity === 'contact') {
    const c = await contactState(db, id)
    return c.exists ? c.ownerId : undefined
  }
  const l = await leadInfo(db, id)
  return l ? l.ownerId : undefined
}

async function inScope(ctx: RequestContext, entity: MergeEntity, ids: (string | null)[]) {
  const owners = await visibleOwners(ctx.db, ctx.principal, await ctx.policies.today())
  for (const id of ids) {
    if (!id) continue
    const owner = await ownerOf(ctx.db, entity, id)
    if (owner === undefined) return false
    if (owners !== null && owner !== null && !owners.includes(owner)) return false
  }
  return true
}

async function linkEvent(ctx: RequestContext, l: LinkRow, type: string, data: Record<string, unknown>) {
  await ctx.events.write(ctx.db as Tx, {
    type,
    aggregateType: 'record_link',
    aggregateId: l.id,
    aggregateVersion: l.version,
    actor: { type: 'user', id: ctx.principal.id },
    correlationId: ctx.correlationId,
    data: { link_id: l.id, entity_type: l.entity_type, ...data },
  })
}

async function createLink(ctx: RequestContext, entity: MergeEntity, a: string, b: string, source: 'dedupe' | 'manual', candidateId: string | null) {
  const [ra, rb] = pair(a, b)
  const link = await (ctx.db as Tx)
    .insertInto('dedupe.record_links')
    .values({ id: randomUUID(), entity_type: entity, record_a: ra, record_b: rb, source, dedupe_candidate_id: candidateId, status: 'active', removal_cause: null, created_by: ctx.principal.id, removed_at: null, version: 1 })
    .returningAll()
    .executeTakeFirstOrThrow()
    .catch((e) => {
      if (e?.code === '23505') throw problems.conflict(msg('api.dedupe.stejna_aktivni_vazba_uz'))
      throw e
    })
  await linkEvent(ctx, link, 'dedupe.records_linked', { record_ids: [ra, rb], source })
  return link
}

// Detekce shod po vzniku záznamu. Příchozí údaje kandidáta jsou osobní údaje, výmaz je anonymizuje (ADR-83).
const detect: Handler = {
  name: 'dedupe.detect',
  types: ['account.created', 'contact.created', 'lead.created'],
  async handle(event, { db }) {
    const entity = event.type.split('.')[0] as MergeEntity
    const id = (event.data as Record<string, string>)[`${entity}_id`]!
    const matches = entity === 'account' ? await accountMatches(db, id) : entity === 'contact' ? await contactMatches(db, id) : await leadMatches(db, id)
    if (!matches.length) return
    const snap = entity === 'account' ? await accountSnapshot(db, id) : entity === 'contact' ? await contactSnapshot(db, id) : await leadSnapshot(db, id)
    const { id: _id, owner_id: _owner, ...incoming } = (snap ?? {}) as Record<string, unknown>
    for (const m of matches) {
      await db
        .insertInto('dedupe.candidates')
        .values({ entity_type: entity, incoming: JSON.stringify(incoming), record_id: id, candidate_id: m.id, score: m.score, status: 'open', resolution: null, decided_by: null, decided_at: null, version: 1 })
        .onConflict((oc) => oc.columns(['entity_type', 'record_id', 'candidate_id']).doNothing())
        .execute()
    }
  },
}

// Záznamy spojené s daným aktivní vazbou (ADR-79). Modul soukromí podle nich ověří include_linked_ids (ADR-89).
export async function activeLinkedIds(db: Db | Tx, entity: 'contact' | 'lead', id: string): Promise<string[]> {
  const rows = await db
    .selectFrom('dedupe.record_links')
    .select(['record_a', 'record_b'])
    .where('entity_type', '=', entity)
    .where('status', '=', 'active')
    .where((eb) => eb.or([eb('record_a', '=', id), eb('record_b', '=', id)]))
    .execute()
  return rows.map((r) => (r.record_a === id ? r.record_b : r.record_a))
}

// Kandidáti duplicit nového leadu v rozsahu dat uživatele, bez příchozích údajů (ADR-83).
async function leadDuplicates(ctx: RequestContext, leadId: string): Promise<string[]> {
  const out: string[] = []
  for (const m of await leadMatches(ctx.db, leadId)) if (await inScope(ctx, 'lead', [m.id])) out.push(m.id)
  return out
}

export const dedupeModule: ModuleDefinition = {
  id: 'dedupe',
  category: 'domain',
  dependsOn: ['platform', 'core', 'leads'],
  migrations: 'dedupe',
  implements: [implement(leadDuplicatesPort, leadDuplicates)],
  personalData: true,
  erasurePhase: 1,
  // Příchozí údaje kandidátů k zahrnutým záznamům se smažou a otevření kandidáti uzavřou, anonymizovaný záznam sloučit nelze (ADR-83).
  async erase(tx, scope) {
    let candidates = 0
    for (const [entity, ids] of [['contact', scope.contactIds], ['lead', scope.leadIds]] as const) {
      if (!ids.length) continue
      const r = await tx
        .updateTable('dedupe.candidates')
        .set((eb) => ({
          incoming: '{}',
          status: eb.case().when('status', '=', 'open').then('rejected').else(eb.ref('status')).end(),
          decided_at: eb.case().when('status', '=', 'open').then(new Date()).else(eb.ref('decided_at')).end(),
          version: eb('version', '+', 1),
        }))
        .where('entity_type', '=', entity)
        .where((eb) => eb.or([eb('record_id', 'in', ids), eb('candidate_id', 'in', ids)]))
        .where((eb) => eb.or([eb('incoming', '!=', '{}'), eb('status', '=', 'open')]))
        .executeTakeFirst()
      candidates += Number(r.numUpdatedRows)
    }
    return { candidates }
  },
  eventHandlers: [detect],

  // Vazby sloučeného záznamu přejdou na přeživší, vazba na sebe sama a duplicitní vazba zaniknou (ADR-79, ADR-102).
  async mergeParticipant(ctx, entity, mergedId, survivorId) {
    const tx = ctx.db as Tx
    const links = await tx
      .selectFrom('dedupe.record_links')
      .selectAll()
      .where('entity_type', '=', entity)
      .where('status', '=', 'active')
      .where((eb) => eb.or([eb('record_a', '=', mergedId), eb('record_b', '=', mergedId)]))
      .forUpdate()
      .execute()
    for (const l of links) {
      const other = l.record_a === mergedId ? l.record_b : l.record_a
      const [ra, rb] = pair(other, survivorId)
      const duplicate = other !== survivorId && (await tx.selectFrom('dedupe.record_links').select('id').where('entity_type', '=', entity).where('status', '=', 'active').where('record_a', '=', ra).where('record_b', '=', rb).executeTakeFirst())
      if (other === survivorId || duplicate) {
        const cause = other === survivorId ? 'merged' : 'duplicate'
        const removed = await tx.updateTable('dedupe.record_links').set({ status: 'removed', removal_cause: cause, removed_at: new Date(), version: l.version + 1 }).where('id', '=', l.id).returningAll().executeTakeFirstOrThrow()
        await linkEvent(ctx, removed, 'dedupe.link_removed', { cause })
        continue
      }
      const updated = await tx.updateTable('dedupe.record_links').set({ record_a: ra, record_b: rb, version: l.version + 1 }).where('id', '=', l.id).returningAll().executeTakeFirstOrThrow()
      await linkEvent(ctx, updated, 'dedupe.link_updated', { record_ids: [ra, rb], cause: 'merged' })
    }
    // Otevřené shody se sloučeným záznamem ztratily smysl, uzavřou se s odkazem na sloučení.
    // Právě rozhodovanou shodu potom rozhodnutí přepíše na accepted.
    await tx
      .updateTable('dedupe.candidates')
      .set((eb) => ({ status: 'rejected', decided_by: ctx.principal.id, decided_at: new Date(), resolution: JSON.stringify({ action: 'merged', survivor_id: survivorId, merged_id: mergedId, link_id: null }), version: eb('version', '+', 1) }))
      .where('entity_type', '=', entity)
      .where('status', '=', 'open')
      .where((eb) => eb.or([eb('record_id', '=', mergedId), eb('candidate_id', '=', mergedId)]))
      .execute()
  },

  operations: {
    // Jen shody, jejichž oba záznamy jsou v rozsahu dat uživatele (ADR-92).
    async listDedupeCandidates(ctx) {
      const limit: number = ctx.query.limit
      const cursor = decodeCursor(ctx.query.cursor, 'bigint')
      let q = ctx.db.selectFrom('dedupe.candidates').selectAll().where('status', '=', ctx.query.status ?? 'open')
      if (cursor) q = q.where('id', '>', cursor.id)
      const rows = await q.orderBy('id').limit(limit + 1).execute()
      const page = rows.slice(0, limit)
      const items = []
      for (const c of page) if (await inScope(ctx, c.entity_type as MergeEntity, [c.candidate_id, c.record_id])) items.push(toCandidate(c))
      const last = page.at(-1)
      return { status: 200, body: { items, next_cursor: rows.length > limit && last ? encodeCursor({ t: '', id: String(last.id) }) : null } }
    },

    // Přijetí se řídí politikou dedupe_accept_action: merge nebo link (ADR-68, ADR-79, ADR-82).
    async decideDedupeCandidate(ctx) {
      const tx = ctx.db as Tx
      const c = await tx.selectFrom('dedupe.candidates').selectAll().where('id', '=', String(ctx.params.id)).forUpdate().executeTakeFirst()
      if (!c) throw problems.notFound()
      const entity = c.entity_type as MergeEntity
      if (!(await inScope(ctx, entity, [c.candidate_id, c.record_id]))) throw problems.notFound()
      requireVersion(ctx.ifMatch, c.version)
      if (c.status !== 'open') throw problems.conflict(msg('api.dedupe.shoda_je_uz_rozhodnuta'))
      const b = ctx.body
      let resolution: Record<string, unknown> | null = null
      if (b.decision === 'accept') {
        if (!ctx.principal.has(WRITE[entity])) throw problems.forbidden([WRITE[entity]])
        if (!c.record_id) throw problems.validation([{ field: 'decision', message: msg('api.dedupe.shoda_bez_noveho_zaznamu') }])
        const action = await ctx.policies.get<string>('dedupe_accept_action')
        if (action === 'link') {
          const link = await createLink(ctx, entity, c.candidate_id, c.record_id, 'dedupe', c.id)
          resolution = { action: 'linked', survivor_id: c.candidate_id, merged_id: null, link_id: link.id }
        } else {
          if (b.survivor === 'record' && !c.record_id) throw problems.validation([{ field: 'survivor', message: msg('api.dedupe.record_jen_s_record') }])
          const survivor = b.survivor === 'record' ? c.record_id : c.candidate_id
          const merged = survivor === c.record_id ? c.candidate_id : c.record_id
          if (entity === 'account') await mergeAccounts(ctx, survivor, merged)
          else if (entity === 'contact') await mergeContacts(ctx, survivor, merged)
          else await mergeLeads(ctx, survivor, merged)
          await ctx.mergeParticipants(entity, merged, survivor)
          resolution = { action: 'merged', survivor_id: survivor, merged_id: merged, link_id: null }
        }
      }
      const updated = await tx
        .updateTable('dedupe.candidates')
        .set({ status: b.decision === 'accept' ? 'accepted' : 'rejected', resolution: resolution ? JSON.stringify(resolution) : null, decided_by: ctx.principal.id, decided_at: new Date(), version: c.version + 1 })
        .where('id', '=', c.id)
        .returningAll()
        .executeTakeFirstOrThrow()
      await writeAudit(tx, { actorType: 'user', actorId: ctx.principal.id, action: `dedupe.${updated.status}`, entityType: entity, entityId: c.candidate_id, changedFields: [], reason: resolution ? JSON.stringify(resolution) : null, correlationId: ctx.correlationId })
      return { status: 200, body: toCandidate(updated), headers: { ETag: etag(updated.version) } }
    },

    // Vazby záznamu, jen ty, jejichž oba záznamy jsou v rozsahu dat (ADR-79).
    async listRecordLinks(ctx) {
      const entity = ctx.query.entity_type as MergeEntity
      if (!ctx.principal.has(READ[entity])) throw problems.forbidden([READ[entity]])
      if (!(await inScope(ctx, entity, [ctx.query.record_id]))) throw problems.notFound()
      let q = ctx.db
        .selectFrom('dedupe.record_links')
        .selectAll()
        .where('entity_type', '=', entity)
        .where((eb) => eb.or([eb('record_a', '=', ctx.query.record_id), eb('record_b', '=', ctx.query.record_id)]))
      if (!ctx.query.include_removed) q = q.where('status', '=', 'active')
      const items = []
      for (const l of await q.orderBy('created_at').execute()) if (await inScope(ctx, entity, [l.record_a, l.record_b])) items.push(toLink(l))
      return { status: 200, body: { items } }
    },

    async createRecordLink(ctx) {
      const entity = ctx.body.entity_type as MergeEntity
      const [a, b] = ctx.body.record_ids as [string, string]
      if (!(await inScope(ctx, entity, [a, b]))) throw problems.notFound()
      const link = await createLink(ctx, entity, a, b, 'manual', null)
      await writeAudit(ctx.db, { actorType: 'user', actorId: ctx.principal.id, action: 'dedupe.link_created', entityType: 'record_link', entityId: link.id, changedFields: [], correlationId: ctx.correlationId })
      return { status: 201, body: toLink(link), headers: { ETag: etag(1) } }
    },

    async removeRecordLink(ctx) {
      const tx = ctx.db as Tx
      const l = await tx.selectFrom('dedupe.record_links').selectAll().where('id', '=', ctx.params.id).forUpdate().executeTakeFirst()
      if (!l || !(await inScope(ctx, l.entity_type as MergeEntity, [l.record_a, l.record_b]))) throw problems.notFound()
      requireVersion(ctx.ifMatch, l.version)
      if (l.status !== 'active') throw problems.invalidTransition(msg('api.dedupe.vazba_je_uz_zrusena'))
      const removed = await tx.updateTable('dedupe.record_links').set({ status: 'removed', removal_cause: 'manual', removed_at: new Date(), version: l.version + 1 }).where('id', '=', l.id).returningAll().executeTakeFirstOrThrow()
      await linkEvent(ctx, removed, 'dedupe.link_removed', { cause: 'manual' })
      await writeAudit(tx, { actorType: 'user', actorId: ctx.principal.id, action: 'dedupe.link_removed', entityType: 'record_link', entityId: l.id, changedFields: [], reason: ctx.body.reason, correlationId: ctx.correlationId })
      return { status: 200, body: toLink(removed), headers: { ETag: etag(removed.version) } }
    },
  },
}
