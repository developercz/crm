import { randomUUID } from 'node:crypto'
import { sql, type Selectable } from 'kysely'
import { implement, refById, type ErasureRecord, type MergeEntity, type ModuleDefinition, type ReplayRef, type ReplaySpec, type RequestContext } from '../../platform/modules.js'
import { leadDuplicatesPort } from '../leads/ports.js'
import type { Database, Db, Tx } from '../../platform/db.js'
import type { Handler } from '../../platform/events.js'
import type { MergeChoice } from '../../platform/custom-fields.js'
import { msg, problems } from '../../platform/problem.js'
import { decodeCursor, encodeCursor, etag, requireVersion } from '../../platform/http.js'
import { clearAuditReasons, writeAudit } from '../../platform/audit.js'
import { accountForWrite, accountMatches, accountSnapshot, accountState, contactForWrite, contactMatches, contactNode, contactSnapshot, contactState, mergeAccounts, mergeContacts } from '../core/index.js'
import { leadForWrite, leadInfo, leadMatches, leadNode, leadSnapshot, mergeLeads } from '../leads/index.js'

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
    removal_reason_code: l.removal_reason_code,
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
  const owners = await ctx.visibleOwners()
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

// Stav záznamu vazby portem vlastníka se sdíleným zámkem řádku do konce transakce zápisu (ADR-170, ADR-172).
async function linkedState(tx: Tx, entity: MergeEntity, id: string): Promise<{ locked: boolean; anonymized: boolean; mergedIntoId: string | null } | null> {
  if (entity === 'account') return accountForWrite(tx, id)
  return entity === 'contact' ? contactForWrite(tx, id) : leadForWrite(tx, id)
}

// Vazba nevzniká k zamčenému (ADR-89), anonymizovanému (ADR-170) ani sloučenému záznamu (ADR-172). Záznamy se čtou
// v pořadí identifikátorů, takže vazba nepřeskočí souběžný zámek výmazu, anonymizaci ani sloučení. Vazba ke sloučenému
// záznamu by zůstala u archivovaného záznamu, protože sloučení přesouvá vazby na přeživší jen jednou.
async function assertLinkable(tx: Tx, entity: MergeEntity, ids: [string, string]) {
  for (const id of ids) {
    const s = await linkedState(tx, entity, id)
    if (s?.anonymized) throw problems.subjectAnonymized(msg('api.dedupe.zaznam_je_anonymizovany'))
    if (s?.locked) throw problems.conflict(msg('api.dedupe.zaznam_je_zamceny_zadosti'))
    if (s?.mergedIntoId) throw problems.conflict(msg('api.dedupe.zaznam_je_slouceny'))
  }
}

async function createLink(ctx: RequestContext, entity: MergeEntity, a: string, b: string, source: 'dedupe' | 'manual', candidateId: string | null) {
  const [ra, rb] = pair(a, b)
  await assertLinkable(ctx.db as Tx, entity, [ra, rb])
  const link = await (ctx.db as Tx)
    .insertInto('dedupe.record_links')
    .values({ id: randomUUID(), entity_type: entity, record_a: ra, record_b: rb, source, dedupe_candidate_id: candidateId, status: 'active', removal_cause: null, removal_reason_code: null, created_by: ctx.principal.id, removed_at: null, version: 1 })
    .returningAll()
    .executeTakeFirstOrThrow()
    .catch((e) => {
      if (e?.code === '23505') throw problems.conflict(msg('api.dedupe.stejna_aktivni_vazba_uz'))
      throw e
    })
  await linkEvent(ctx, link, 'dedupe.records_linked', { record_ids: [ra, rb], source })
  return link
}

type Match = { id: string; score: number }

async function matchesOf(db: Db | Tx, entity: MergeEntity, id: string): Promise<Match[]> {
  return entity === 'account' ? accountMatches(db, id) : entity === 'contact' ? contactMatches(db, id) : leadMatches(db, id)
}

// Zámek výmazu proti detekci shod (ADR-89, ADR-95). Detekce drží sdílený zámek od čtení zámků výmazu po uložení kandidáta,
// zápis a uvolnění zámků výmazu výhradní. Fáze 1 výmazu tak po svém potvrzení nenechá kandidáta s příchozími údaji
// uloženého souběžnou detekcí, protože buď detekci počká a kandidáta anonymizuje, nebo detekce uvidí zámek.
async function detectionLock(tx: Tx) {
  await sql`SELECT pg_advisory_xact_lock_shared(hashtext('dedupe.erasure_locks'))`.execute(tx)
}
async function erasureLock(tx: Tx) {
  await sql`SELECT pg_advisory_xact_lock(hashtext('dedupe.erasure_locks'))`.execute(tx)
}

// Žádost, která záznam zamyká, pro každý zamčený záznam. Účty se výmazu netýkají.
async function lockedBy(db: Db | Tx, entity: MergeEntity, ids: string[]): Promise<Map<string, string>> {
  if (entity === 'account' || !ids.length) return new Map()
  const rows = await db.selectFrom('dedupe.erasure_locks').select(['record_id', 'request_id']).where('record_type', '=', entity).where('record_id', 'in', ids).orderBy('created_at').execute()
  const out = new Map<string, string>()
  for (const r of rows) if (!out.has(r.record_id)) out.set(r.record_id, r.request_id)
  return out
}

// Zápis zámků zahrnutých záznamů žádosti. Po zpracovaném uvolnění se zámek nezapíše, aby nezůstal viset.
async function writeLocks(tx: Tx, requestId: string, records: ErasureRecord[]) {
  if (!records.length) return
  if (await tx.selectFrom('dedupe.erasure_results').select('request_id').where('request_id', '=', requestId).executeTakeFirst()) return
  await tx
    .insertInto('dedupe.erasure_locks')
    .values(records.map((r) => ({ record_type: r.record_type, record_id: r.record_id, request_id: requestId })))
    .onConflict((oc) => oc.columns(['record_type', 'record_id', 'request_id']).doNothing())
    .execute()
}

// Uložení shod nového záznamu. Shoda se zamčeným záznamem, nebo když je zamčený sám nový záznam, se odloží jen s identifikátory
// a kandidát s příchozími údaji nevznikne (ADR-89, ADR-98). Ostatní shody se uloží jako kandidáti s aktuálním snímkem.
async function placeMatches(tx: Tx, entity: MergeEntity, id: string, matches: Match[]): Promise<{ candidates: number; deferred: number }> {
  if (!matches.length) return { candidates: 0, deferred: 0 }
  const locks = await lockedBy(tx, entity, [id, ...matches.map((m) => m.id)])
  const deferred: { match: Match; requestId: string }[] = []
  const open: Match[] = []
  for (const m of matches) {
    const requestId = locks.get(id) ?? locks.get(m.id)
    if (requestId) deferred.push({ match: m, requestId })
    else open.push(m)
  }
  if (deferred.length) {
    await tx
      .insertInto('dedupe.deferred_pairs')
      .values(deferred.map((d) => ({ entity_type: entity, record_id: id, candidate_id: d.match.id, request_id: d.requestId })))
      .onConflict((oc) => oc.columns(['entity_type', 'record_id', 'candidate_id']).doNothing())
      .execute()
  }
  if (!open.length) return { candidates: 0, deferred: deferred.length }
  const snap = entity === 'account' ? await accountSnapshot(tx, id) : entity === 'contact' ? await contactSnapshot(tx, id) : await leadSnapshot(tx, id)
  const { id: _id, owner_id: _owner, ...incoming } = (snap ?? {}) as Record<string, unknown>
  let candidates = 0
  for (const m of open) {
    const placed = await tx
      .insertInto('dedupe.candidates')
      .values({ entity_type: entity, incoming: JSON.stringify(incoming), record_id: id, candidate_id: m.id, score: m.score, status: 'open', resolution: null, decided_by: null, decided_at: null, version: 1 })
      .onConflict((oc) => oc.columns(['entity_type', 'record_id', 'candidate_id']).doNothing())
      .returning('id')
      .executeTakeFirst()
    if (placed) candidates++
  }
  return { candidates, deferred: deferred.length }
}

// Detekce shod záznamu založeného importem v téže transakci jako zápis (ADR-68, ADR-143). Import nepublikuje *.created,
// proto odběratel dedupe.detect o převedeném záznamu neví a import volá stejnou logiku přímo. extra jsou shody, které
// import zná sám, například aktivní firma se stejným IČO, které nová firma nedostala (zadání C6). Zámek výmazu platí stejně (ADR-98).
export async function detectImported(tx: Tx, entity: MergeEntity, id: string, extra: Match[] = []): Promise<{ candidates: number; deferred: number }> {
  await detectionLock(tx)
  const found = await matchesOf(tx, entity, id)
  const merged = [...found, ...extra.filter((e) => e.id !== id && !found.some((f) => f.id === e.id))]
  return placeMatches(tx, entity, id, merged)
}

// Detekce shod po vzniku záznamu. Příchozí údaje kandidáta jsou osobní údaje, výmaz je anonymizuje (ADR-83).
const detect: Handler = {
  name: 'dedupe.detect',
  types: ['account.created', 'contact.created', 'lead.created'],
  async handle(event, { db }) {
    const entity = event.type.split('.')[0] as MergeEntity
    const id = (event.data as Record<string, string>)[`${entity}_id`]!
    await db.transaction().execute(async (tx) => {
      await detectionLock(tx)
      await placeMatches(tx, entity, id, await matchesOf(tx, entity, id))
    })
  },
}

// Zámek výmazu z podání žádosti (ADR-95). Od té chvíle detekce shody se zahrnutými záznamy odkládá.
const lockAcquired: Handler = {
  name: 'dedupe.erasure_lock_acquired',
  types: ['privacy.erasure_lock_acquired'],
  async handle(event, { db }) {
    const d = event.data as { erasure_request_id: string; records: ErasureRecord[] }
    await db.transaction().execute(async (tx) => {
      await erasureLock(tx)
      await writeLocks(tx, d.erasure_request_id, d.records)
    })
  },
}

// Uvolnění zámku výmazu (ADR-98). Po dokončeném výmazu se odložené shody žádosti zahodí a zůstane jen jejich počet.
// Po zamítnutí nebo stažení se každá odložená shoda vyhodnotí znovu podle aktuálního stavu: sloučený nebo anonymizovaný
// záznam se přeskočí, shoda s jiným dosud zamčeným záznamem se odloží k jeho žádosti a ostatní vzniknou jako kandidáti.
// Opakované doručení nic nezdvojí, výsledek žádosti se zapisuje jednou.
const lockReleased: Handler = {
  name: 'dedupe.erasure_lock_released',
  types: ['privacy.erasure_lock_released'],
  async handle(event, { db }) {
    const d = event.data as { erasure_request_id: string; cause: 'completed' | 'rejected' | 'withdrawn' }
    await db.transaction().execute(async (tx) => {
      await erasureLock(tx)
      const first = await tx.insertInto('dedupe.erasure_results').values({ request_id: d.erasure_request_id, cause: d.cause, discarded: 0, processed: 0 }).onConflict((oc) => oc.column('request_id').doNothing()).returning('request_id').executeTakeFirst()
      if (!first) return
      await tx.deleteFrom('dedupe.erasure_locks').where('request_id', '=', d.erasure_request_id).execute()
      const pairs = await tx.deleteFrom('dedupe.deferred_pairs').where('request_id', '=', d.erasure_request_id).returning(['entity_type', 'record_id', 'candidate_id']).execute()
      if (d.cause === 'completed') {
        await tx.updateTable('dedupe.erasure_results').set({ discarded: pairs.length }).where('request_id', '=', d.erasure_request_id).execute()
        return
      }
      for (const p of pairs) {
        const entity = p.entity_type as MergeEntity
        const node = entity === 'contact' ? await contactNode(tx, p.record_id) : await leadNode(tx, p.record_id)
        if (!node || node.mergedIntoId || node.anonymized) continue
        const match = (await matchesOf(tx, entity, p.record_id)).find((m) => m.id === p.candidate_id)
        if (match) await placeMatches(tx, entity, p.record_id, [match])
      }
      await tx.updateTable('dedupe.erasure_results').set({ processed: pairs.length }).where('request_id', '=', d.erasure_request_id).execute()
    })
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

// Opakování rozhodnutí shody a změn vazeb (ADR-142). Kontrakt nemá čtení jedné shody ani vazby, rozsah hlídá modul
// stejně jako seznamy: oba záznamy musí být v rozsahu dat uživatele.
async function readCandidate(ctx: RequestContext, ref: ReplayRef) {
  const c = await ctx.db.selectFrom('dedupe.candidates').selectAll().where('id', '=', ref.resourceId!).executeTakeFirst()
  if (!c || !(await inScope(ctx, c.entity_type as MergeEntity, [c.candidate_id, c.record_id]))) throw problems.notFound()
  return { status: 200, body: toCandidate(c), headers: { ETag: etag(c.version) } }
}

async function readLink(ctx: RequestContext, ref: ReplayRef) {
  const l = await ctx.db.selectFrom('dedupe.record_links').selectAll().where('id', '=', ref.resourceId!).executeTakeFirst()
  if (!l) throw problems.notFound()
  const entity = l.entity_type as MergeEntity
  if (!ctx.principal.has(READ[entity])) throw problems.forbidden([READ[entity]])
  if (!(await inScope(ctx, entity, [l.record_a, l.record_b]))) throw problems.notFound()
  return { status: 200, body: toLink(l), headers: { ETag: etag(l.version) } }
}
const replayLink: ReplaySpec = { ref: refById, read: readLink }

export const dedupeModule: ModuleDefinition = {
  id: 'dedupe',
  category: 'domain',
  dependsOn: ['platform', 'core', 'leads'],
  migrations: 'dedupe',
  implements: [implement(leadDuplicatesPort, leadDuplicates)],
  personalData: true,
  erasurePhase: 1,
  // Klasifikace sloupců pro anonymizaci kopie databáze v sandboxu (ADR-213).
  anonymization: {
    personal: {
      'dedupe.candidates.incoming': 'json_strings',
    },
    safe: [
      'dedupe.candidates.entity_type',
      'dedupe.candidates.resolution',
      'dedupe.candidates.status',
      'dedupe.deferred_pairs.entity_type',
      'dedupe.erasure_locks.record_type',
      'dedupe.erasure_results.cause',
      'dedupe.record_links.entity_type',
      'dedupe.record_links.removal_cause',
      'dedupe.record_links.removal_reason_code',
      'dedupe.record_links.source',
      'dedupe.record_links.status',
    ],
  },
  // Příchozí údaje kandidátů k zahrnutým záznamům se smažou a otevření kandidáti uzavřou, anonymizovaný záznam sloučit nelze (ADR-83).
  // Fáze zároveň zapíše zámky zahrnutých záznamů, kdyby odběratel privacy.erasure_lock_acquired ještě neproběhl, takže detekce
  // po této fázi shodu odloží (ADR-95). Opakování po obnově ze zálohy zámky nezakládá, žádost je už ukončená.
  async erase(tx, scope) {
    if (!scope.reapplied) {
      await erasureLock(tx)
      await writeLocks(tx, scope.requestId, scope.records)
    }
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
    // Volný text důvodu zrušení vazby se zahrnutým záznamem je v auditu a může nést osobní údaje (ADR-171).
    // Kód z číselníku na vazbě zůstává, osobní údaj to není.
    const linkIds: string[] = []
    for (const [entity, ids] of [['contact', scope.contactIds], ['lead', scope.leadIds]] as const) {
      if (!ids.length) continue
      const rows = await tx.selectFrom('dedupe.record_links').select('id').where('entity_type', '=', entity).where((eb) => eb.or([eb('record_a', 'in', ids), eb('record_b', 'in', ids)])).execute()
      linkIds.push(...rows.map((r) => r.id))
    }
    const linkReasons = await clearAuditReasons(tx, 'record_link', linkIds)
    return { candidates, link_reasons: linkReasons }
  },
  eventHandlers: [detect, lockAcquired, lockReleased],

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

  replays: { decideDedupeCandidate: { ref: refById, read: readCandidate }, createRecordLink: replayLink, removeRecordLink: replayLink },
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
      const b = ctx.body as { decision: 'accept' | 'reject'; survivor?: 'candidate' | 'record'; custom_fields?: Record<string, MergeChoice> }
      let resolution: Record<string, unknown> | null = null
      // Volba hodnot vlastních polí platí jen pro sloučení (ADR-205).
      const mergeChosen = b.decision === 'accept' && (await ctx.policies.get<string>('dedupe_accept_action')) !== 'link'
      if (b.custom_fields !== undefined && Object.keys(b.custom_fields).length && (!mergeChosen || !c.record_id)) {
        throw problems.validation([{ field: 'custom_fields', message: msg('api.dedupe.volba_poli_jen_pri_slouceni') }])
      }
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
          if (entity === 'account') await mergeAccounts(ctx, survivor, merged, b.custom_fields)
          else if (entity === 'contact') await mergeContacts(ctx, survivor, merged, b.custom_fields)
          else await mergeLeads(ctx, survivor, merged, b.custom_fields)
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

    // Zrušení vazby s důvodem z číselníku, s volným textem, nebo s obojím (ADR-79, ADR-171). Vazba se zrušit dá i se záznamem
    // zamčeným žádostí o výmaz nebo anonymizovaným, ale bez volného textu, který by k subjektu připojil nové údaje. Pak smí
    // být bez důvodu, nebo s kódem z číselníku. Stav záznamů se čte portem vlastníka se sdíleným zámkem řádku, takže text
    // nepřeskočí souběžné zamčení ani anonymizaci. Text zapsaný před zamčením smaže fáze výmazu deduplikace.
    async removeRecordLink(ctx) {
      const tx = ctx.db as Tx
      const b = ctx.body as { reason?: string; reason_code?: string }
      const l = await tx.selectFrom('dedupe.record_links').selectAll().where('id', '=', ctx.params.id).forUpdate().executeTakeFirst()
      if (!l || !(await inScope(ctx, l.entity_type as MergeEntity, [l.record_a, l.record_b]))) throw problems.notFound()
      requireVersion(ctx.ifMatch, l.version)
      if (l.status !== 'active') throw problems.invalidTransition(msg('api.dedupe.vazba_je_uz_zrusena'))
      const states = []
      for (const id of [l.record_a, l.record_b]) states.push(await linkedState(tx, l.entity_type as MergeEntity, id))
      const anonymized = states.some((s) => s?.anonymized)
      const locked = states.some((s) => s?.locked)
      if (b.reason !== undefined && anonymized) throw problems.subjectAnonymized(msg('api.dedupe.duvod_k_anonymizovanemu_zaznamu'))
      if (b.reason !== undefined && locked) throw problems.conflict(msg('api.dedupe.duvod_k_zamcenemu_zaznamu'))
      if (b.reason === undefined && b.reason_code === undefined && !anonymized && !locked) throw problems.validation([{ field: 'reason', message: msg('api.dedupe.chybi_duvod_zruseni') }])
      const removed = await tx
        .updateTable('dedupe.record_links')
        .set({ status: 'removed', removal_cause: 'manual', removal_reason_code: b.reason_code ?? null, removed_at: new Date(), version: l.version + 1 })
        .where('id', '=', l.id)
        .returningAll()
        .executeTakeFirstOrThrow()
      await linkEvent(ctx, removed, 'dedupe.link_removed', { cause: 'manual' })
      await writeAudit(tx, { actorType: 'user', actorId: ctx.principal.id, action: 'dedupe.link_removed', entityType: 'record_link', entityId: l.id, changedFields: [], reason: b.reason ?? null, correlationId: ctx.correlationId })
      return { status: 200, body: toLink(removed), headers: { ETag: etag(removed.version) } }
    },
  },
}
