import { randomUUID } from 'node:crypto'
import type { Selectable } from 'kysely'
import type { OperationHandler, RequestContext } from '../../platform/modules.js'
import type { Database, Db, Tx } from '../../platform/db.js'
import { msg, problems, type FieldError } from '../../platform/problem.js'
import { etag, requireVersion } from '../../platform/http.js'
import { writeAudit } from '../../platform/audit.js'
import { checkTranslations } from '../settings/index.js'
import { isActiveTeam } from '../org/index.js'
import type { Gate, StageInfo } from './gates.js'

type PipelineRow = Selectable<Database['deals.pipelines']>
type StageRow = Selectable<Database['deals.stages']>

export function toStageInfo(s: StageRow): StageInfo {
  return { id: s.id, order: s.order, is_won: s.is_won, is_lost: s.is_lost, archived: s.archived, gates: (s.gates ?? []) as Gate[] }
}

function toPipeline(p: PipelineRow, stages: StageRow[]) {
  return {
    id: p.id,
    name: p.name,
    name_translations: p.name_translations ?? {},
    team_id: p.team_id,
    stages: stages
      .sort((a, b) => a.order - b.order)
      .map((s) => ({
        id: s.id,
        name: s.name,
        name_translations: s.name_translations ?? {},
        probability: Number(s.probability),
        forecast_category: s.forecast_category,
        order: s.order,
        is_won: s.is_won,
        is_lost: s.is_lost,
        archived: s.archived,
        gates: s.gates ?? [],
      })),
    version: p.version,
    changed_by: p.changed_by ?? null,
    changed_at: p.changed_at ? new Date(p.changed_at).toISOString() : null,
  }
}

export async function loadStages(db: Db | Tx, pipelineId: string): Promise<StageRow[]> {
  return db.selectFrom('deals.stages').selectAll().where('pipeline_id', '=', pipelineId).execute()
}

type StageInput = {
  id?: string
  name: string
  name_translations?: Record<string, string>
  probability: number
  forecast_category: string
  order: number
  is_won?: boolean
  is_lost?: boolean
  archived?: boolean
  gates?: Gate[]
}

const OUTCOME: Record<Gate['process_type'], Gate['required_outcome']> = {
  presales: 'completed',
  legal_review: 'completed',
  discount_approval: 'approved',
}

// Pravidla PipelineWrite (ADR-54, ADR-72, ADR-87). Porušení vrací 422.
function validateStages(stages: StageInput[]): FieldError[] {
  const errors: FieldError[] = []
  const live = stages.filter((s) => !s.archived)
  const open = live.filter((s) => !s.is_won && !s.is_lost).sort((a, b) => a.order - b.order)
  if (!open.length) errors.push({ field: 'stages', message: msg('api.deals.pipeline_musi_mit_otevrenou') })
  if (!live.some((s) => s.is_won)) errors.push({ field: 'stages', message: msg('api.deals.pipeline_musi_mit_fazi') })
  if (!live.some((s) => s.is_lost)) errors.push({ field: 'stages', message: msg('api.deals.pipeline_musi_mit_fazi_is') })
  if (new Set(stages.map((s) => s.order)).size !== stages.length) errors.push({ field: 'stages', message: msg('api.deals.poradi_fazi_musi_byt') })
  stages.forEach((s, i) => {
    if (s.is_won && s.is_lost) errors.push({ field: `stages.${i}`, message: msg('api.deals.faze_nemuze_byt_vyhra') })
    if (s.is_lost && s.gates?.length) errors.push({ field: `stages.${i}.gates`, message: msg('api.deals.faze_prohry_nesmi_mit') })
    s.gates?.forEach((g, j) => {
      if (OUTCOME[g.process_type] !== g.required_outcome) {
        errors.push({ field: `stages.${i}.gates.${j}`, message: msg('api.deals.vyzaduje_required_outcome', { process_type: g.process_type, expected: OUTCOME[g.process_type] }) })
      }
    })
  })
  if (open[0]?.gates?.length) errors.push({ field: 'stages', message: msg('api.deals.prvni_otevrena_faze_nesmi') })
  return errors
}

async function validatePipeline(ctx: RequestContext, b: { team_id?: string | null; name_translations?: Record<string, string>; stages: StageInput[] }) {
  const errors = validateStages(b.stages)
  if (b.team_id && !(await isActiveTeam(ctx.db, b.team_id))) errors.push({ field: 'team_id', message: msg('api.deals.tym_neexistuje_nebo_je') })
  if (errors.length) throw problems.validation(errors)
  await checkTranslations(ctx, 'name_translations', b.name_translations)
  for (const [i, s] of b.stages.entries()) await checkTranslations(ctx, `stages.${i}.name_translations`, s.name_translations)
}

const stageValues = (pipelineId: string, s: StageInput) => ({
  pipeline_id: pipelineId,
  name: s.name,
  name_translations: JSON.stringify(s.name_translations ?? {}),
  probability: s.probability,
  forecast_category: s.forecast_category,
  order: s.order,
  is_won: s.is_won ?? false,
  is_lost: s.is_lost ?? false,
  archived: s.archived ?? false,
  gates: JSON.stringify(s.gates ?? []),
})

async function audit(ctx: RequestContext, action: string, id: string, fields: string[]) {
  await writeAudit(ctx.db, { actorType: 'user', actorId: ctx.principal.id, action, entityType: 'pipeline', entityId: id, changedFields: fields, correlationId: ctx.correlationId })
}

export const pipelineOperations: Record<string, OperationHandler> = {
  async listPipelines(ctx) {
    const pipelines = await ctx.db.selectFrom('deals.pipelines').selectAll().orderBy('name').execute()
    const stages = pipelines.length ? await ctx.db.selectFrom('deals.stages').selectAll().where('pipeline_id', 'in', pipelines.map((p) => p.id)).execute() : []
    return { status: 200, body: { items: pipelines.map((p) => toPipeline(p, stages.filter((s) => s.pipeline_id === p.id))) } }
  },

  async createPipeline(ctx) {
    const tx = ctx.db as Tx
    const b = ctx.body
    await validatePipeline(ctx, b)
    const id = randomUUID()
    const p = await tx
      .insertInto('deals.pipelines')
      .values({ id, name: b.name, name_translations: JSON.stringify(b.name_translations ?? {}), team_id: b.team_id ?? null, version: 1, changed_by: ctx.principal.id, changed_at: new Date() })
      .returningAll()
      .executeTakeFirstOrThrow()
    const stages = await tx
      .insertInto('deals.stages')
      .values((b.stages as StageInput[]).map((s) => ({ id: randomUUID(), ...stageValues(id, s) })))
      .returningAll()
      .execute()
    await audit(ctx, 'pipeline.created', id, ['name', 'stages'])
    return { status: 201, body: toPipeline(p, stages), headers: { ETag: etag(1) } }
  },

  async getPipeline(ctx) {
    const p = await ctx.db.selectFrom('deals.pipelines').selectAll().where('id', '=', ctx.params.id).executeTakeFirst()
    if (!p) throw problems.notFound()
    return { status: 200, body: toPipeline(p, await loadStages(ctx.db, p.id)), headers: { ETag: etag(p.version) } }
  },

  async replacePipeline(ctx) {
    const tx = ctx.db as Tx
    const p = await tx.selectFrom('deals.pipelines').selectAll().where('id', '=', ctx.params.id).forUpdate().executeTakeFirst()
    if (!p) throw problems.notFound()
    requireVersion(ctx.ifMatch, p.version)
    const b = ctx.body
    await validatePipeline(ctx, b)
    const current = new Map((await loadStages(tx, p.id)).map((s) => [s.id, s]))
    const used = new Set(
      (await tx.selectFrom('deals.deals').select('stage_id').distinct().where('pipeline_id', '=', p.id).execute()).map((r) => r.stage_id),
    )
    const input = b.stages as StageInput[]
    for (const [i, s] of input.entries()) {
      if (!s.id) continue
      const old = current.get(s.id)
      if (!old) throw problems.validation([{ field: `stages.${i}.id`, message: msg('api.deals.faze_nepatri_do_teto') }])
      // Odvozený stav existujících obchodů se nesmí změnit (ADR-45, ADR-54).
      if (used.has(s.id) && (old.is_won !== (s.is_won ?? false) || old.is_lost !== (s.is_lost ?? false))) {
        throw problems.conflict(msg('api.deals.faze_ma_obchody_is', { name: old.name }))
      }
    }
    const kept = new Set(input.filter((s) => s.id).map((s) => s.id!))
    for (const [id, old] of current) {
      if (kept.has(id)) continue
      if (used.has(id)) throw problems.conflict(msg('api.deals.faze_ma_obchody_lze', { name: old.name }))
      await tx.deleteFrom('deals.stages').where('id', '=', id).execute()
    }
    for (const s of input) {
      if (s.id) await tx.updateTable('deals.stages').set(stageValues(p.id, s)).where('id', '=', s.id).execute()
      else await tx.insertInto('deals.stages').values({ id: randomUUID(), ...stageValues(p.id, s) }).execute()
    }
    const version = p.version + 1
    const updated = await tx
      .updateTable('deals.pipelines')
      .set({ name: b.name, name_translations: JSON.stringify(b.name_translations ?? {}), team_id: b.team_id ?? null, version, updated_at: new Date(), changed_by: ctx.principal.id, changed_at: new Date() })
      .where('id', '=', p.id)
      .returningAll()
      .executeTakeFirstOrThrow()
    // Změna pravděpodobnosti nebo kategorie se nepromítá zpětně, obchody ji převezmou při dalším přechodu (ADR-40, ADR-54).
    await audit(ctx, 'pipeline.replaced', p.id, ['name', 'stages'])
    return { status: 200, body: toPipeline(updated, await loadStages(tx, p.id)), headers: { ETag: etag(version) } }
  },
}

// Pipeline týmu pro konverzi bez pipeline_id. Jednoznačná jen tehdy, když ji tým má právě jednu (LeadConvert).
export async function teamPipeline(db: Db | Tx, teamId: string | null): Promise<string | null> {
  if (!teamId) return null
  const rows = await db.selectFrom('deals.pipelines').select('id').where('team_id', '=', teamId).execute()
  return rows.length === 1 ? rows[0]!.id : null
}

// První nearchivovaná otevřená fáze, ve které vzniká obchod z konverze (ADR-72, ADR-87).
export async function firstOpenStage(db: Db | Tx, pipelineId: string): Promise<string | null> {
  const stages = await loadStages(db, pipelineId)
  return stages.filter((s) => !s.archived && !s.is_won && !s.is_lost).sort((a, b) => a.order - b.order)[0]?.id ?? null
}
