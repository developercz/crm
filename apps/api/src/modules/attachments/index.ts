import { randomUUID } from 'node:crypto'
import { sql, type Selectable } from 'kysely'
import { implement, replayById, type ModuleDefinition, type ReplayRef, type RequestContext } from '../../platform/modules.js'
import type { Database, Db, Tx } from '../../platform/db.js'
import type { Job } from '../../platform/scheduler.js'
import type { ObjectStorage } from '../../platform/storage.js'
import { msg, ProblemError, problems, type Msg } from '../../platform/problem.js'
import { decodeCursor, encodeCursor, etag, requireVersion } from '../../platform/http.js'
import { writeAudit } from '../../platform/audit.js'
import { ANONYMIZED, accountForWrite, accountState, contactForWrite, contactState } from '../core/index.js'
import { dealInfo } from '../deals/index.js'
import { leadForWrite, leadInfo } from '../leads/index.js'
import { activityForWrite, activityIdsFor, activityInfo } from '../activities/index.js'
import { attachmentInUse } from '../processes/index.js'
import { subjectAttachmentsPort, type SubjectAttachments } from '../processes/ports.js'
import { activityAttachmentCountsPort, type ActivityAttachmentCounts } from '../activities/ports.js'

type Row = Selectable<Database['attachments.attachments']>
type ParentType = 'account' | 'contact' | 'deal' | 'lead' | 'activity'
const UPLOAD_SECONDS = 15 * 60
const DOWNLOAD_SECONDS = 5 * 60

function toAttachment(a: Row) {
  return {
    id: a.id,
    document_id: a.document_id,
    version: a.version,
    parent_type: a.parent_type,
    parent_id: a.parent_id,
    filename: a.filename,
    mime: a.mime,
    size_bytes: Number(a.size_bytes),
    sha256: a.sha256,
    status: a.status,
    source: a.source,
    uploaded_by: a.uploaded_by,
    created_at: new Date(a.created_at).toISOString(),
  }
}

// ownerIds jsou vlastníci, přes které je rodič vidět. Záznam má jednoho, aktivita autora a vlastníky navázaných záznamů,
// protože je vidět v průběhu každého z nich (ADR-28). Null znamená záznam bez vlastníka, ten vidí každý.
// merged znamená firmu, kontakt nebo lead sloučený do jiného záznamu (ADR-68, ADR-172).
type Parent = { exists: boolean; ownerIds: (string | null)[]; locked: boolean; anonymized: boolean; merged: boolean }

// S write se firma, kontakt a lead (i u aktivity) čtou portem vlastníka se sdíleným zámkem řádku do konce transakce zápisu,
// takže nahrání nepřeskočí souběžnou anonymizaci (ADR-170) ani sloučení (ADR-172).
async function parentOf(db: Db | Tx, type: ParentType, id: string, write = false): Promise<Parent> {
  if (type === 'account') {
    const a = write ? await accountForWrite(db as Tx, id) : await accountState(db, id)
    return { exists: a.exists, ownerIds: [a.ownerId], locked: false, anonymized: false, merged: !!a.mergedIntoId }
  }
  if (type === 'contact') {
    const c = write ? await contactForWrite(db as Tx, id) : await contactState(db, id)
    return { exists: c.exists, ownerIds: [c.ownerId], locked: c.locked, anonymized: c.anonymized, merged: !!c.mergedIntoId }
  }
  if (type === 'deal') {
    const d = await dealInfo(db, id)
    return { exists: !!d, ownerIds: [d?.ownerId ?? null], locked: false, anonymized: false, merged: false }
  }
  if (type === 'lead') {
    const l = write ? await leadForWrite(db as Tx, id) : await leadInfo(db, id)
    return { exists: !!l, ownerIds: [l?.ownerId ?? null], locked: !!l?.locked, anonymized: !!l?.anonymized, merged: !!l?.mergedIntoId }
  }
  // Aktivita sloučeného záznamu se při sloučení přesune na přeživší, sama sloučená být nemůže.
  const act = write ? await activityForWrite(db as Tx, id) : await activityInfo(db, id)
  return { exists: !!act, ownerIds: act ? [act.actorId, ...act.linkOwnerIds] : [], locked: !!act?.locked, anonymized: !!act?.anonymized, merged: false }
}

// Na anonymizovaný subjekt nevznikají nové údaje (ADR-170), na zamčený nová data (ADR-89) a na sloučený záznam nic,
// protože sloučení přesunulo přílohy na přeživší jen jednou a nová příloha by zůstala u archivovaného záznamu (ADR-172).
function assertParentWritable(p: Parent) {
  if (p.anonymized) throw problems.subjectAnonymized(msg('api.attachments.navazany_zaznam_je_anonymizovany'))
  if (p.locked) throw new ProblemError(409, 'conflict', msg('api.attachments.navazany_zaznam_je_zamceny'))
  if (p.merged) throw problems.conflict(msg('api.attachments.navazany_zaznam_je_slouceny'))
}

async function parentVisible(ctx: RequestContext, p: Parent) {
  if (!p.exists) return false
  const owners = await ctx.visibleOwners()
  return owners === null || p.ownerIds.some((o) => o === null || owners.includes(o))
}

// Příloha je vidět s rodičem, nebo přes výjimku pro posuzovanou smlouvu (ADR-99).
async function load(ctx: RequestContext, id: string, forUpdate: boolean): Promise<Row> {
  let q = ctx.db.selectFrom('attachments.attachments').selectAll().where('id', '=', id)
  if (forUpdate) q = q.forUpdate()
  const a = await q.executeTakeFirst()
  if (!a) throw problems.notFound()
  const p = await parentOf(ctx.db, a.parent_type as ParentType, a.parent_id)
  if (!(await parentVisible(ctx, p)) && !(await ctx.scopeAllowed('attachment', a.id))) throw problems.notFound()
  return a
}

// Chyba vrácená bez výjimky, aby se změna stavu zapsala. Aplikace ji přeloží (ADR-110).
const problem = (status: number, slug: string, detail: Msg) => ({ status, body: new ProblemError(status, slug, detail) })

async function audit(ctx: RequestContext, action: string, id: string, outcome: 'success' | 'failed' = 'success') {
  await writeAudit(ctx.db, { actorType: 'user', actorId: ctx.principal.id, action, outcome, entityType: 'attachment', entityId: id, changedFields: [], correlationId: ctx.correlationId })
}

async function event(ctx: RequestContext, a: Row, type: string, data: Record<string, unknown>) {
  await ctx.events.write(ctx.db as Tx, { type, aggregateType: 'attachment', aggregateId: a.id, aggregateVersion: a.revision, actor: { type: 'user', id: ctx.principal.id }, correlationId: ctx.correlationId, data })
}

// Posuzovaná verze smlouvy pro právní kontrolu se sdíleným zámkem řádku (ADR-63). Archivace zamyká řádek výhradně,
// takže spuštění právní kontroly a archivace stejné verze se navzájem vyloučí.
const subjectAttachments: SubjectAttachments = async (tx, id) => {
  const a = await tx.selectFrom('attachments.attachments').select(['id', 'parent_type', 'parent_id', 'status']).where('id', '=', id).forShare().executeTakeFirst()
  return a ? { id: a.id, parentType: a.parent_type, parentId: a.parent_id, status: a.status } : null
}

// Počet dostupných dokumentů aktivit pro časovou osu (ADR-51). Anonymizovaná verze je archivovaná, takže se nepočítá.
const activityAttachmentCounts: ActivityAttachmentCounts = async (db, ids) => {
  const rows = await db
    .selectFrom('attachments.attachments')
    .select(['parent_id', (eb) => eb.fn.count<string>('document_id').distinct().as('documents')])
    .where('parent_type', '=', 'activity')
    .where('parent_id', 'in', ids)
    .where('status', '=', 'available')
    .groupBy('parent_id')
    .execute()
  return new Map(rows.map((r) => [r.parent_id, Number(r.documents)]))
}

// Přílohy ve verzích v úložišti S3 (ADR-51, ADR-106).
export function createAttachmentsModule(storage: ObjectStorage): ModuleDefinition {
  // Po vypršení URL pro nahrání se dočasný klíč smaže u každé verze, potvrzené, zamítnuté i anonymizované.
  // Prohlížeč ho mohl zapsat ještě po potvrzení nebo po výmazu, po vypršení URL už nikdo (ADR-106, ADR-129).
  // Nepotvrzené nahrání se zároveň zamítne.
  const cleanupJob: Job = {
    name: 'attachments.pending_cleanup',
    intervalSeconds: 600,
    async run(job) {
      const stale = await job.tx
        .selectFrom('attachments.attachments')
        .selectAll()
        .where((eb) => eb.or([eb('status', '=', 'pending'), eb('upload_key', 'is not', null)]))
        .where('upload_expires_at', '<', sql<Date>`now() - interval '5 minutes'`)
        .forUpdate()
        .skipLocked()
        .execute()
      for (const a of stale) {
        if (a.upload_key) await storage.delete(a.upload_key)
        if (a.status === 'pending') {
          await storage.delete(a.storage_key)
          await job.tx.updateTable('attachments.attachments').set({ status: 'rejected', upload_key: null, revision: a.revision + 1 }).where('id', '=', a.id).execute()
          await job.audit('attachment.upload_expired', 'attachment', a.id)
        } else {
          await job.tx.updateTable('attachments.attachments').set({ upload_key: null }).where('id', '=', a.id).execute()
        }
      }
      return stale.length
    },
  }

  async function renewUpload(ctx: RequestContext, ref: ReplayRef) {
    const tx = ctx.db as Tx
    const a = await load(ctx, ref.resourceId!, true)
    if (a.status !== 'pending' || !a.upload_key) return problem(409, 'conflict', msg('api.attachments.nahrani_uz_skoncilo'))
    const expires = new Date(Date.now() + UPLOAD_SECONDS * 1000)
    await tx.updateTable('attachments.attachments').set({ upload_expires_at: expires }).where('id', '=', a.id).execute()
    const upload = await storage.presignPut(a.upload_key, { sha256Hex: a.sha256, size: Number(a.size_bytes), contentType: a.mime, expiresSeconds: UPLOAD_SECONDS })
    await audit(ctx, 'attachment.upload_renewed', a.id)
    return {
      status: 201,
      body: { id: a.id, document_id: a.document_id, version: a.version, upload_url: upload.url, upload_headers: upload.headers, expires_at: expires.toISOString() },
      headers: { ETag: etag(a.revision) },
    }
  }

  return {
    id: 'attachments',
    category: 'domain',
    dependsOn: ['platform', 'core', 'deals', 'leads', 'activities', 'processes'],
    migrations: 'attachments',
    implements: [implement(subjectAttachmentsPort, subjectAttachments), implement(activityAttachmentCountsPort, activityAttachmentCounts)],
    // Přílohy subjektu se anonymizují ve fázi před vlastníkem subjektu (ADR-59, ADR-67).
    personalData: true,
    erasurePhase: 2,
    // Klasifikace sloupců pro anonymizaci kopie databáze v sandboxu (ADR-213).
    anonymization: {
      personal: {
        'attachments.attachments.filename': 'filename',
      },
      safe: [
        'attachments.attachments.sha256',
        'attachments.attachments.mime',
        'attachments.attachments.parent_type',
        'attachments.attachments.source',
        'attachments.attachments.status',
        'attachments.attachments.storage_key',
        'attachments.attachments.upload_key',
      ],
    },
    // Přílohy zahrnutého kontaktu, leadu a jejich aktivit: soubor se smaže z úložiště, metadata zůstanou bez názvu (ADR-59, ADR-107).
    // Smazání neexistujícího objektu je v S3 bez chyby, takže opakování je bezpečné.
    async erase(tx, scope) {
      const activityIds = await activityIdsFor(tx, scope.contactIds, scope.leadIds)
      const parents = [['contact', scope.contactIds], ['lead', scope.leadIds], ['activity', activityIds]] as const
      const rows = await tx
        .selectFrom('attachments.attachments')
        .selectAll()
        .where('anonymized_at', 'is', null)
        .where((eb) => eb.or(parents.filter(([, ids]) => ids.length).map(([type, ids]) => eb.and([eb('parent_type', '=', type), eb('parent_id', 'in', ids)]))))
        .forUpdate()
        .execute()
      for (const a of rows) {
        await storage.delete(a.storage_key)
        // Dočasný klíč smaže i úklid po vypršení URL, kdyby ho prohlížeč zapsal až po výmazu (ADR-129).
        if (a.upload_key) await storage.delete(a.upload_key)
        await tx.updateTable('attachments.attachments').set({ filename: ANONYMIZED, status: a.status === 'rejected' ? 'rejected' : 'archived', anonymized_at: new Date(), revision: a.revision + 1 }).where('id', '=', a.id).execute()
        await writeAudit(tx, { actorType: 'system', actorId: null, action: 'attachment.anonymized', entityType: 'attachment', entityId: a.id, changedFields: ['filename', 'file'], correlationId: scope.requestId })
      }
      return { attachments: rows.length }
    },
    jobs: [cleanupJob],
    async mergeParticipant(ctx, entity, mergedId, survivorId) {
      await (ctx.db as Tx).updateTable('attachments.attachments').set({ parent_id: survivorId }).where('parent_type', '=', entity).where('parent_id', '=', mergedId).execute()
    },
    // Opakování podle klíče idempotence (ADR-142). Opakované zahájení nahrání nezaloží další verzi. Verze čekající
    // na nahrání dostane novou předpodepsanou URL a novou lhůtu, jinak 409, protože nahrání už skončilo.
    replays: {
      initAttachmentUpload: { ref: (body) => ({ resourceId: body.id, resultIds: null }), read: renewUpload },
      completeAttachmentUpload: replayById('getAttachment'),
      archiveAttachment: replayById('getAttachment'),
    },
    operations: {
      async initAttachmentUpload(ctx) {
        const tx = ctx.db as Tx
        const b = ctx.body
        const parent = await parentOf(tx, b.parent_type, b.parent_id, true)
        if (!(await parentVisible(ctx, parent))) throw problems.notFound()
        // Platí i pro novou verzi dokumentu (document_id).
        assertParentWritable(parent)
        let documentId: string = b.document_id ?? randomUUID()
        let version = 1
        if (b.document_id) {
          const last = await tx.selectFrom('attachments.attachments').select(['version', 'parent_type', 'parent_id']).where('document_id', '=', b.document_id).orderBy('version', 'desc').forUpdate().executeTakeFirst()
          if (!last) throw problems.validation([{ field: 'document_id', message: msg('api.attachments.dokument_neexistuje') }])
          if (last.parent_type !== b.parent_type || last.parent_id !== b.parent_id) throw problems.validation([{ field: 'document_id', message: msg('api.attachments.nova_verze_musi_mit') }])
          version = last.version + 1
          documentId = b.document_id
        }
        const id = randomUUID()
        const key = `attachments/${documentId}/${version}/${id}`
        const uploadKey = `uploads/${id}`
        const expires = new Date(Date.now() + UPLOAD_SECONDS * 1000)
        await tx
          .insertInto('attachments.attachments')
          .values({ id, document_id: documentId, version, parent_type: b.parent_type, parent_id: b.parent_id, filename: b.filename, mime: b.mime, size_bytes: b.size_bytes, sha256: b.sha256, status: 'pending', source: 'upload', storage_key: key, upload_key: uploadKey, uploaded_by: ctx.principal.id, upload_expires_at: expires, revision: 1 })
          .execute()
        const upload = await storage.presignPut(uploadKey, { sha256Hex: b.sha256, size: b.size_bytes, contentType: b.mime, expiresSeconds: UPLOAD_SECONDS })
        await audit(ctx, 'attachment.upload_started', id)
        return {
          status: 201,
          body: { id, document_id: documentId, version, upload_url: upload.url, upload_headers: upload.headers, expires_at: expires.toISOString() },
          headers: { ETag: etag(1) },
        }
      },

      // Soubor z dočasného klíče se zkopíruje do trvalého a ověří se velikost a SHA-256 kopie, kterou spočítalo úložiště.
      // Úložiště bez SHA-256 soubor neověří a nahrání se zamítne (ADR-106, ADR-129). Při neshodě je verze rejected a soubory se smažou.
      async completeAttachmentUpload(ctx) {
        const tx = ctx.db as Tx
        // Rodič se zamyká před přílohou, ve stejném pořadí jako sloučení, které zamkne záznam a pak přesouvá přílohy.
        // Opačné pořadí by se se sloučením mohlo zablokovat (ADR-172). Když sloučení mezitím přílohu přesunulo,
        // ověří se nový rodič.
        const seen = await load(ctx, ctx.params.id, false)
        let parent = await parentOf(tx, seen.parent_type as ParentType, seen.parent_id, true)
        const a = await load(ctx, ctx.params.id, true)
        if (a.parent_type !== seen.parent_type || a.parent_id !== seen.parent_id) parent = await parentOf(tx, a.parent_type as ParentType, a.parent_id, true)
        requireVersion(ctx.ifMatch, a.revision)
        if (a.status !== 'pending') throw problems.invalidTransition(msg('api.attachments.nahrani_uz_je_potvrzene'))
        // Nová data nevznikají ani dokončením nahrání (ADR-89, ADR-170, ADR-172).
        assertParentWritable(parent)
        const revision = a.revision + 1
        const uploaded = a.upload_key ? await storage.head(a.upload_key) : null
        if (uploaded && a.upload_key) {
          await storage.copy(a.upload_key, a.storage_key)
          await storage.delete(a.upload_key)
        }
        const stored = await storage.head(a.storage_key)
        if (!stored || stored.size !== Number(a.size_bytes) || stored.sha256 !== a.sha256) {
          if (stored) await storage.delete(a.storage_key)
          await tx.updateTable('attachments.attachments').set({ status: 'rejected', revision }).where('id', '=', a.id).execute()
          await audit(ctx, 'attachment.upload_rejected', a.id, 'failed')
          return problem(422, 'upload-mismatch', msg('api.attachments.upload_mismatch'))
        }
        const updated = await tx.updateTable('attachments.attachments').set({ status: 'available', revision }).where('id', '=', a.id).returningAll().executeTakeFirstOrThrow()
        await event(ctx, updated, 'attachment.available', { attachment_id: a.id, document_id: a.document_id, version: a.version, parent_type: a.parent_type, parent_id: a.parent_id, source: a.source })
        await audit(ctx, 'attachment.available', a.id)
        return { status: 200, body: toAttachment(updated), headers: { ETag: etag(revision) } }
      },

      async getAttachment(ctx) {
        const a = await load(ctx, ctx.params.id, false)
        return { status: 200, body: toAttachment(a), headers: { ETag: etag(a.revision) } }
      },

      // Bez all_versions jen nejnovější dostupná verze každého dokumentu.
      async listAttachments(ctx) {
        const q0 = ctx.query
        if (!q0.document_id && !(q0.parent_type && q0.parent_id)) {
          return problem(422, 'validation', msg('api.attachments.parent_or_document_required'))
        }
        let parentType = q0.parent_type as ParentType | undefined
        let parentId = q0.parent_id as string | undefined
        if (q0.document_id) {
          const doc = await ctx.db.selectFrom('attachments.attachments').select(['parent_type', 'parent_id']).where('document_id', '=', q0.document_id).executeTakeFirst()
          if (!doc) return { status: 200, body: { items: [], next_cursor: null } }
          parentType = doc.parent_type as ParentType
          parentId = doc.parent_id
        }
        if (!(await parentVisible(ctx, await parentOf(ctx.db, parentType!, parentId!)))) return { status: 200, body: { items: [], next_cursor: null } }
        const statuses = q0.include_archived ? ['available', 'archived'] : ['available']
        let q = ctx.db.selectFrom('attachments.attachments').selectAll().where('parent_type', '=', parentType!).where('parent_id', '=', parentId!).where('status', 'in', statuses)
        if (q0.document_id) q = q.where('document_id', '=', q0.document_id)
        const all = await q.orderBy('created_at', 'desc').orderBy('id', 'desc').execute()
        const rows = q0.all_versions || q0.document_id ? all : all.filter((a, i) => all.findIndex((x) => x.document_id === a.document_id) === i)
        const cursor = decodeCursor(q0.cursor)
        const start = cursor ? rows.findIndex((r) => r.id === cursor.id) + 1 : 0
        const page = rows.slice(start, start + q0.limit)
        const last = page.at(-1)
        return { status: 200, body: { items: page.map(toAttachment), next_cursor: start + q0.limit < rows.length && last ? encodeCursor({ t: '', id: last.id }) : null } }
      },

      // Každé vydání URL ke stažení se audituje (ADR-51, ADR-106).
      async getAttachmentDownload(ctx) {
        const a = await load(ctx, ctx.params.id, false)
        if (a.anonymized_at) throw problems.conflict(msg('api.attachments.priloha_je_anonymizovana_vymazem'))
        if (a.status !== 'available' && a.status !== 'archived') throw problems.invalidTransition(msg('api.attachments.verze_neni_dostupna_ke'))
        const url = await storage.presignGet(a.storage_key, { filename: a.filename, expiresSeconds: DOWNLOAD_SECONDS })
        await audit(ctx, 'attachment.downloaded', a.id)
        return { status: 200, body: { download_url: url, expires_at: new Date(Date.now() + DOWNLOAD_SECONDS * 1000).toISOString() }, headers: { 'Cache-Control': 'no-store' } }
      },

      async archiveAttachment(ctx) {
        const tx = ctx.db as Tx
        const a = await load(ctx, ctx.params.id, true)
        requireVersion(ctx.ifMatch, a.revision)
        if (a.status !== 'available') throw problems.invalidTransition(msg('api.attachments.archivovat_lze_jen_dostupnou'))
        if (await attachmentInUse(tx, a.id)) throw problems.invalidTransition(msg('api.attachments.verzi_posuzuje_bezici_pravni'))
        const updated = await tx.updateTable('attachments.attachments').set({ status: 'archived', revision: a.revision + 1 }).where('id', '=', a.id).returningAll().executeTakeFirstOrThrow()
        await event(ctx, updated, 'attachment.archived', { attachment_id: a.id, document_id: a.document_id, version: a.version })
        await audit(ctx, 'attachment.archived', a.id)
        return { status: 200, body: toAttachment(updated), headers: { ETag: etag(updated.revision) } }
      },
    },
  }
}
