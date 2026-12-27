import type { RequestContext } from '../../platform/modules.js'
import type { Db, Tx } from '../../platform/db.js'
import type { ConfigItem, ConfigKind, ConfigRefResolver, ConfigSkip } from '../../platform/config-package.js'
import { pipelineOperations } from './pipelines.js'

// Pipeline a fáze jako položka balíčku konfigurace (ADR-211). Klíč pipeline i fáze je config_key, jinak id. Pipeline týmu
// odkazuje na tým prostředí, proto se nepřenáší. Fáze se nikdy nemažou: fáze cíle, kterou balíček nemá, se archivuje.

type StageData = {
  key: string
  name: string
  name_translations: Record<string, string>
  probability: number
  forecast_category: string
  order: number
  is_won: boolean
  is_lost: boolean
  archived: boolean
  gates: unknown[]
}

async function pipelineRows(db: Db | Tx) {
  const pipelines = await db.selectFrom('deals.pipelines').selectAll().orderBy('name').execute()
  const stages = pipelines.length ? await db.selectFrom('deals.stages').selectAll().where('pipeline_id', 'in', pipelines.map((p) => p.id)).execute() : []
  return pipelines.map((p) => ({ p, key: p.config_key ?? p.id, stages: stages.filter((s) => s.pipeline_id === p.id).sort((a, b) => a.order - b.order) }))
}

async function byKey(db: Db | Tx, key: string) {
  return (await pipelineRows(db)).find((x) => x.key === key) ?? null
}

const call = async (ctx: RequestContext, operationId: string, input: Parameters<RequestContext['asOperation']>[1]) => (await pipelineOperations[operationId]!(ctx.asOperation(operationId, input))).body as { id: string }

const stageBody = (s: StageData, id?: string) => {
  const { key: _key, ...rest } = s
  void _key
  return id ? { id, ...rest } : rest
}

// Klíče fází se po zápisu doplní podle pořadí, které je v pipeline jedinečné.
async function setKeys(tx: Tx, pipelineId: string, pipelineKey: string, stages: StageData[]) {
  if (pipelineKey !== pipelineId) await tx.updateTable('deals.pipelines').set({ config_key: pipelineKey }).where('id', '=', pipelineId).execute()
  const rows = await tx.selectFrom('deals.stages').select(['id', 'order', 'config_key']).where('pipeline_id', '=', pipelineId).execute()
  for (const s of stages) {
    const row = rows.find((r) => r.order === s.order)
    if (row && (row.config_key ?? row.id) !== s.key) await tx.updateTable('deals.stages').set({ config_key: s.key }).where('id', '=', row.id).execute()
  }
}

export const pipelineConfigKind: ConfigKind = {
  kind: 'pipeline',
  order: 30,
  readOperation: 'listPipelines',
  archivable: false,
  label: (i) => String(i.data.name),
  async export(ctx) {
    const items: ConfigItem[] = []
    const skipped: ConfigSkip[] = []
    for (const { p, key, stages } of await pipelineRows(ctx.db)) {
      if (p.team_id) {
        skipped.push({ key, reason: 'environment_reference' })
        continue
      }
      items.push({
        key,
        status: 'active',
        data: {
          name: p.name,
          name_translations: p.name_translations ?? {},
          stages: stages.map((s) => ({
            key: s.config_key ?? s.id,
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
        },
      })
    }
    return { items, skipped }
  },
  async apply(ctx, item) {
    const tx = ctx.db as Tx
    const stages = item.data.stages as StageData[]
    const name = { name: item.data.name, name_translations: item.data.name_translations, team_id: null }
    const target = await byKey(tx, item.key)
    if (!target) {
      const created = await call(ctx, 'createPipeline', { body: { ...name, stages: stages.map((s) => stageBody(s)) } })
      await setKeys(tx, created.id, item.key, stages)
      return
    }
    const existing = new Map(target.stages.map((s) => [s.config_key ?? s.id, s]))
    const wanted = new Set(stages.map((s) => s.key))
    const maxOrder = Math.max(0, ...stages.map((s) => s.order))
    // Fáze cíle mimo balíček zůstane archivovaná za fázemi balíčku, aby pořadí bylo jedinečné.
    const kept = target.stages
      .filter((s) => !wanted.has(s.config_key ?? s.id))
      .map((s, i) => ({ id: s.id, name: s.name, name_translations: s.name_translations ?? {}, probability: Number(s.probability), forecast_category: s.forecast_category, order: maxOrder + 1 + i, is_won: s.is_won, is_lost: s.is_lost, archived: true, gates: s.gates ?? [] }))
    const body = { ...name, stages: [...stages.map((s) => stageBody(s, existing.get(s.key)?.id)), ...kept] }
    await call(ctx, 'replacePipeline', { params: { id: target.p.id }, body, ifMatch: target.p.version })
    await setKeys(tx, target.p.id, item.key, stages)
  },
}

// Odkazy na fázi a pipeline v podmínkách pravidel a filtrech reportů. Klíč fáze je klíč pipeline a fáze, protože klíč fáze
// je jedinečný jen v pipeline.
export const dealsConfigRefs: ConfigRefResolver[] = [
  {
    kind: 'pipeline',
    async toKeys(db, ids) {
      if (!ids.length) return new Map()
      const rows = await db.selectFrom('deals.pipelines').select(['id', 'config_key']).where('id', 'in', ids).execute()
      return new Map(rows.map((r) => [r.id, r.config_key ?? r.id]))
    },
    async toIds(db, keys) {
      const rows = await pipelineRows(db)
      return new Map(rows.filter((r) => keys.includes(r.key)).map((r) => [r.key, r.p.id]))
    },
  },
  {
    kind: 'stage',
    async toKeys(db, ids) {
      const out = new Map<string, string>()
      for (const r of await pipelineRows(db)) for (const s of r.stages) if (ids.includes(s.id)) out.set(s.id, `${r.key}/${s.config_key ?? s.id}`)
      return out
    },
    async toIds(db, keys) {
      const out = new Map<string, string>()
      for (const r of await pipelineRows(db)) for (const s of r.stages) {
        const k = `${r.key}/${s.config_key ?? s.id}`
        if (keys.includes(k)) out.set(k, s.id)
      }
      return out
    },
  },
]
