import type { Db, Tx } from '../../platform/db.js'
import type { RequestContext } from '../../platform/modules.js'
import { msg, ProblemError, problems, type FieldError } from '../../platform/problem.js'
import { requireActiveUsers } from '../../platform/users.js'
import { etag, requireVersion } from '../../platform/http.js'
import { writeAudit } from '../../platform/audit.js'
import { stageTargets } from '../deals/index.js'
import { isActiveReasonCode } from '../settings/index.js'

export type LeadStatusTarget = 'new' | 'contacted' | 'qualified' | 'disqualified'
export type MappingDocument = {
  deal_stages: { source_pipeline_id: string; source_stage_id: string; stage_id: string }[]
  lead_stages: { source_pipeline_id: string; source_stage_id: string; status: LeadStatusTarget; disqualification_reason_code: string | null }[]
  owners: { source_owner_id: string; user_id: string }[]
  ico_property: string | null
}
export type StoredMapping = { version: number; document: MappingDocument; changedBy: string | null; changedAt: Date | null }

export const EMPTY_MAPPING: MappingDocument = { deal_stages: [], lead_stages: [], owners: [], ico_property: null }

export async function loadMapping(db: Db | Tx, source: string, forUpdate = false): Promise<StoredMapping> {
  let q = db.selectFrom('import.mappings').selectAll().where('source', '=', source)
  if (forUpdate) q = q.forUpdate()
  const row = await q.executeTakeFirst()
  if (!row) return { version: 0, document: EMPTY_MAPPING, changedBy: null, changedAt: null }
  return { version: row.version, document: row.document as MappingDocument, changedBy: row.changed_by, changedAt: new Date(row.changed_at) }
}

export function toMapping(source: string, m: StoredMapping) {
  return { source, version: m.version, ...m.document, changed_by: m.changedBy, changed_at: m.changedAt ? m.changedAt.toISOString() : null }
}

// Mapování podle ADR-143. Cílová fáze existuje, není archivovaná ani uzavřená, fáze s branou je povolená (ADR-147).
// Fáze a vlastník zdroje smí být v mapování jen jednou. Cílový uživatel je známý a aktivní (ADR-138) a diskvalifikace
// má aktivní kód důvodu (ADR-47). Úplnost proti zdroji ověří běh, protože mapování se ukládá bez volání zdroje.
async function validate(db: Db | Tx, d: MappingDocument): Promise<FieldError[]> {
  const errors: FieldError[] = []
  const twice = (keys: string[], field: (i: number) => string) => {
    const seen = new Set<string>()
    keys.forEach((k, i) => {
      if (seen.has(k)) errors.push({ field: field(i), message: msg('api.import.mapovani_zdvojene') })
      seen.add(k)
    })
  }
  twice(d.deal_stages.map((m) => `${m.source_pipeline_id}\u0000${m.source_stage_id}`), (i) => `deal_stages[${i}].source_stage_id`)
  twice(d.lead_stages.map((m) => `${m.source_pipeline_id}\u0000${m.source_stage_id}`), (i) => `lead_stages[${i}].source_stage_id`)
  twice(d.owners.map((m) => m.source_owner_id), (i) => `owners[${i}].source_owner_id`)
  const targets = await stageTargets(db, [...new Set(d.deal_stages.map((m) => m.stage_id))])
  d.deal_stages.forEach((m, i) => {
    const t = targets.get(m.stage_id)
    if (!t || t.archived) errors.push({ field: `deal_stages[${i}].stage_id`, message: msg('api.import.cilova_faze_neexistuje') })
    else if (!t.open) errors.push({ field: `deal_stages[${i}].stage_id`, message: msg('api.import.cilova_faze_neni_otevrena') })
  })
  for (const [i, m] of d.lead_stages.entries()) {
    const field = `lead_stages[${i}].disqualification_reason_code`
    if (m.status === 'disqualified') {
      if (!m.disqualification_reason_code || !(await isActiveReasonCode(db, 'lead_disqualification', m.disqualification_reason_code))) errors.push({ field, message: msg('api.leads.neznamy_nebo_neaktivni_kod') })
    } else if (m.disqualification_reason_code) errors.push({ field, message: msg('api.import.duvod_jen_u_diskvalifikace') })
  }
  try {
    await requireActiveUsers(db, d.owners.map((m, i) => ({ field: `owners[${i}].user_id`, id: m.user_id })))
  } catch (e) {
    if (!(e instanceof ProblemError) || !e.errors) throw e
    errors.push(...e.errors)
  }
  return errors
}

// JSON se seřazenými klíči. jsonb pořadí klíčů objektu nezachovává, porovnání podle JSON.stringify by hlásilo změnu i bez ní.
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(',')}}`
  return JSON.stringify(v)
}

export async function replaceMapping(ctx: RequestContext, source: string) {
  const tx = ctx.db as Tx
  const current = await loadMapping(tx, source, true)
  if (current.version > 0) {
    if (ctx.ifMatch === null) throw problems.preconditionRequired()
    requireVersion(ctx.ifMatch, current.version)
  }
  const b = ctx.body as MappingDocument
  const document: MappingDocument = {
    deal_stages: b.deal_stages.map((m) => ({ source_pipeline_id: m.source_pipeline_id, source_stage_id: m.source_stage_id, stage_id: m.stage_id })),
    lead_stages: b.lead_stages.map((m) => ({ source_pipeline_id: m.source_pipeline_id, source_stage_id: m.source_stage_id, status: m.status, disqualification_reason_code: m.disqualification_reason_code ?? null })),
    owners: b.owners.map((m) => ({ source_owner_id: m.source_owner_id, user_id: m.user_id })),
    ico_property: b.ico_property,
  }
  const errors = await validate(tx, document)
  if (errors.length) throw problems.validation(errors)
  const version = current.version + 1
  const now = new Date()
  await tx
    .insertInto('import.mappings')
    .values({ source, version, document: JSON.stringify(document), changed_by: ctx.principal.id, changed_at: now })
    .onConflict((oc) => oc.column('source').doUpdateSet({ version, document: JSON.stringify(document), changed_by: ctx.principal.id, changed_at: now }))
    .execute()
  const changed = (Object.keys(document) as (keyof MappingDocument)[]).filter((k) => canonical(document[k]) !== canonical(current.document[k]))
  // Audit nese jen názvy změněných částí mapování a verzi, ne hodnoty (ADR-143).
  await writeAudit(tx, { actorType: 'user', actorId: ctx.principal.id, action: 'import.mapping_replaced', entityType: 'import_mapping', entityId: source, changedFields: changed, reason: `version:${version}`, correlationId: ctx.correlationId })
  const stored: StoredMapping = { version, document, changedBy: ctx.principal.id, changedAt: now }
  return { status: 200, body: toMapping(source, stored), headers: { ETag: etag(version) } }
}
