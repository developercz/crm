import type { OperationHandler, RequestContext } from '../../platform/modules.js'
import type { Tx } from '../../platform/db.js'
import type { ConfigItem, ConfigKind, ConfigSkip } from '../../platform/config-package.js'
import type { StageDef } from './definitions.js'

// Definice podprocesů a pravidla slev jako položky balíčku konfigurace (ADR-211). Definice má klíč typ (jedna definice
// na typ), fáze definice klíč ve vlastnosti key, jinak id. Definice je verzovaná, běžící instance dobíhají podle své verze
// (ADR-54), takže nová verze z importu je stejná změna jako ruční úprava. Řešitel uživatelem je odkaz na data prostředí.

type Ops = Record<string, OperationHandler>
type Data = Record<string, unknown>
type StageData = { key: string; name: string; name_translations: Record<string, string>; order: number; completion: string; can_reject: boolean; terminal_outcome: string; assignee_role: string | null; sla_hours: number | null }

const call = async (ctx: RequestContext, ops: Ops, operationId: string, input: Parameters<RequestContext['asOperation']>[1]) => (await ops[operationId]!(ctx.asOperation(operationId, input))).body as Data

async function setStageKeys(tx: Tx, definitionId: string, stages: StageData[]) {
  const row = await tx.selectFrom('processes.definitions').select(['stages', 'version']).where('id', '=', definitionId).executeTakeFirstOrThrow()
  let changed = false
  const next = (row.stages as StageDef[]).map((s) => {
    const p = stages.find((x) => x.order === s.order)
    if (!p || (s.key ?? s.id) === p.key) return s
    changed = true
    return { ...s, key: p.key }
  })
  if (!changed) return
  await tx.updateTable('processes.definitions').set({ stages: JSON.stringify(next) }).where('id', '=', definitionId).execute()
  await tx.updateTable('processes.definition_versions').set({ stages: JSON.stringify(next) }).where('definition_id', '=', definitionId).where('version', '=', row.version).execute()
}

const ruleKeyOf = (r: { id: string; config_key: string | null }) => r.config_key ?? r.id

export function processesConfigKinds(ops: Ops): ConfigKind[] {
  const definition: ConfigKind = {
    kind: 'process_definition',
    order: 40,
    readOperation: 'listProcessDefinitions',
    archivable: false,
    label: (i) => String(i.data.name),
    async export(ctx) {
      const items: ConfigItem[] = []
      const skipped: ConfigSkip[] = []
      for (const d of await ctx.db.selectFrom('processes.definitions').selectAll().orderBy('type').execute()) {
        const stages = [...(d.stages as StageDef[])].sort((a, b) => a.order - b.order)
        if (stages.some((s) => s.assignee_user_id)) {
          skipped.push({ key: d.type, reason: 'environment_reference' })
          continue
        }
        items.push({
          key: d.type,
          status: 'active',
          data: {
            type: d.type,
            name: d.name,
            name_translations: d.name_translations ?? {},
            attachable_to: [...d.attachable_to].sort(),
            resolver_roles: [...(d.resolver_roles ?? [])].sort(),
            stages: stages.map((s) => ({
              key: s.key ?? s.id,
              name: s.name,
              name_translations: s.name_translations ?? {},
              order: s.order,
              completion: s.completion,
              can_reject: s.can_reject,
              terminal_outcome: s.terminal_outcome,
              assignee_role: s.assignee_role,
              sla_hours: s.sla_hours,
            })),
          },
        })
      }
      return { items, skipped }
    },
    async apply(ctx, item) {
      const tx = ctx.db as Tx
      const stages = item.data.stages as StageData[]
      const target = await tx.selectFrom('processes.definitions').selectAll().where('type', '=', item.key).executeTakeFirst()
      const byKey = new Map(((target?.stages ?? []) as StageDef[]).map((s) => [s.key ?? s.id, s.id]))
      const body = {
        name: item.data.name,
        name_translations: item.data.name_translations,
        attachable_to: item.data.attachable_to,
        resolver_roles: item.data.resolver_roles,
        stages: stages.map(({ key, ...s }) => ({ ...(byKey.get(key) ? { id: byKey.get(key) } : {}), ...s, assignee_user_id: null })),
      }
      const id = target ? target.id : String((await call(ctx, ops, 'createProcessDefinition', { body: { type: item.key, ...body } })).id)
      if (target) await call(ctx, ops, 'replaceProcessDefinition', { params: { id }, body, ifMatch: target.version })
      await setStageKeys(tx, id, stages)
    },
  }

  const ruleBody = (ctx: RequestContext, data: Data, active: boolean) => {
    const { max_margin_percent, ...rest } = data
    // Maržovou podmínku smí uvést jen držitel crm:products:cost, prázdnou podmínku bez oprávnění import neuvádí (ADR-81).
    return { ...rest, ...(max_margin_percent !== null || ctx.principal.has('crm:products:cost') ? { max_margin_percent } : {}), active }
  }

  const discountRule: ConfigKind = {
    kind: 'discount_rule',
    order: 45,
    readOperation: 'listDiscountRules',
    archivable: true,
    label: (i) => `${i.data.level}`,
    async export(ctx) {
      const items: ConfigItem[] = []
      const skipped: ConfigSkip[] = []
      const seesCost = ctx.principal.has('crm:products:cost')
      for (const r of await ctx.db.selectFrom('processes.discount_rules').selectAll().orderBy('level').orderBy('id').execute()) {
        // Práh marže vidí jen držitel crm:products:cost, bez něj by balíček podmínku tiše ztratil.
        if (r.max_margin_percent !== null && !seesCost) {
          skipped.push({ key: ruleKeyOf(r), reason: 'forbidden' })
          continue
        }
        items.push({
          key: ruleKeyOf(r),
          status: r.active ? 'active' : 'archived',
          data: {
            level: r.level,
            combine: r.combine,
            min_discount_percent: r.min_discount_percent === null ? null : Number(r.min_discount_percent),
            min_discount_amounts: r.min_discount_amounts ?? null,
            max_margin_percent: r.max_margin_percent === null ? null : Number(r.max_margin_percent),
            approver: r.approver,
            sla_hours: r.sla_hours,
          },
        })
      }
      return { items, skipped }
    },
    async apply(ctx, item) {
      const tx = ctx.db as Tx
      const rows = await tx.selectFrom('processes.discount_rules').select(['id', 'config_key', 'version']).execute()
      const target = rows.find((r) => ruleKeyOf(r) === item.key)
      const body = ruleBody(ctx, item.data, item.status === 'active')
      if (!target) {
        const created = await call(ctx, ops, 'createDiscountRule', { body })
        if (created.id !== item.key) await tx.updateTable('processes.discount_rules').set({ config_key: item.key }).where('id', '=', String(created.id)).execute()
        return
      }
      await call(ctx, ops, 'replaceDiscountRule', { params: { id: target.id }, body, ifMatch: target.version })
    },
    async archive(ctx, current) {
      const tx = ctx.db as Tx
      const target = (await tx.selectFrom('processes.discount_rules').select(['id', 'config_key', 'version']).execute()).find((r) => ruleKeyOf(r) === current.key)!
      await call(ctx, ops, 'replaceDiscountRule', { params: { id: target.id }, body: ruleBody(ctx, current.data, false), ifMatch: target.version })
    },
  }

  return [definition, discountRule]
}
