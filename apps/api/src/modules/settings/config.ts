import type { OperationHandler, RequestContext } from '../../platform/modules.js'
import type { Tx } from '../../platform/db.js'
import { problems } from '../../platform/problem.js'
import { containsUuid, resolveRefValues, toRefValue, type ConfigItem, type ConfigKind, type ConfigRefs, type ConfigSkip } from '../../platform/config-package.js'
import { loadCustomFields, type CustomFieldDef } from '../../platform/custom-fields.js'
import { loadValidationRules, setValidationRuleKey, validationRuleKeys } from '../../platform/validation-rules.js'
import { loadMapping } from '../../platform/conversion-mapping.js'
import { listFeatureFlags } from '../../platform/features.js'
import type { Condition } from '@crm/conditions'
import { listPageLayouts } from './layouts.js'

// Druhy položek balíčku konfigurace, které vlastní modul nastavení (ADR-211). Zápis jde přes operace modulu v kontextu
// operace z kontraktu, takže platí stejná oprávnění, validace, audit, události a oznámení změny nastavení jako v nastavení.

type Ops = Record<string, OperationHandler>
type Data = Record<string, unknown>

const call = async (ctx: RequestContext, ops: Ops, operationId: string, input: Parameters<RequestContext['asOperation']>[1]) => (await ops[operationId]!(ctx.asOperation(operationId, input))).body as Data

// Jen vlastnosti, které se liší, pro částečnou úpravu.
function changedProps(current: Data, next: Data, allowed: string[]): Data {
  const out: Data = {}
  for (const k of allowed) if (JSON.stringify(current[k] ?? null) !== JSON.stringify(next[k] ?? null)) out[k] = next[k] ?? null
  return out
}

const fieldData = (d: CustomFieldDef): Data => ({
  entity: d.entity,
  key: d.key,
  type: d.type,
  label: d.label,
  label_translations: d.labelTranslations,
  help_text: d.helpText,
  help_text_translations: d.helpTextTranslations,
  required: d.required,
  default_value: d.defaultValue ?? null,
  personal: d.personal,
  position: d.position,
  options: d.options,
  max_length: d.maxLength,
  scale: d.scale,
  ref_entity: d.refEntity,
})

const FIELD_UPDATE = ['type', 'label', 'label_translations', 'help_text', 'help_text_translations', 'required', 'default_value', 'personal', 'position', 'options', 'max_length', 'scale']

async function fieldByKey(ctx: RequestContext, entity: string, key: string) {
  const d = (await loadCustomFields(ctx.db)).find((x) => x.entity === entity && x.key === key)
  if (!d) throw problems.notFound()
  return d
}

// Podmínka pravidla s fázemi a pipeline jako odkazy na klíče. Jiné id (uživatel, záznam, subjekt) položku nepřenese.
async function conditionToPackage(ctx: RequestContext, entity: string, c: Condition, refs: ConfigRefs): Promise<Condition | null> {
  if ('all' in c || 'any' in c) {
    const list = 'all' in c ? c.all : c.any
    const out: Condition[] = []
    for (const x of list) {
      const m = await conditionToPackage(ctx, entity, x, refs)
      if (!m) return null
      out.push(m)
    }
    return 'all' in c ? { all: out } : { any: out }
  }
  if ('not' in c) {
    const m = await conditionToPackage(ctx, entity, c.not, refs)
    return m ? { not: m } : null
  }
  const field = ctx.recordFields[entity as keyof typeof ctx.recordFields]?.find((f) => f.key === c.field)
  const kind = field?.type === 'ref' && (field.ref === 'stage' || field.ref === 'pipeline') ? field.ref : null
  if (kind && c.value !== undefined) {
    const values = Array.isArray(c.value) ? c.value : [c.value]
    const mapped = []
    for (const v of values) {
      const r = await toRefValue(refs, kind, v)
      if (!r) return null
      mapped.push(r)
    }
    return { ...c, value: Array.isArray(c.value) ? mapped : mapped[0] }
  }
  return containsUuid(c.value) ? null : c
}

export function settingsConfigKinds(ops: Ops): ConfigKind[] {
  const customField: ConfigKind = {
    kind: 'custom_field',
    order: 20,
    readOperation: 'listCustomFields',
    archivable: true,
    label: (i) => `${i.data.entity}: ${i.data.label}`,
    async export(ctx) {
      const items: ConfigItem[] = []
      const skipped: ConfigSkip[] = []
      for (const d of await loadCustomFields(ctx.db)) {
        const key = `${d.entity}.${d.key}`
        // Výchozí uživatel nebo záznam je odkaz na data prostředí.
        // Pole spravované integrací odkazuje na integračního klienta prostředí, klienti se mezi prostředími nepřenáší (ADR-217, ADR-235).
        if (containsUuid(d.defaultValue) || d.ownerClientId) skipped.push({ key, reason: 'environment_reference' })
        else items.push({ key, status: d.status, data: fieldData(d) })
      }
      return { items, skipped }
    },
    async apply(ctx, item, current) {
      if (!current) {
        await call(ctx, ops, 'createCustomField', { body: item.data })
        return
      }
      const d = await fieldByKey(ctx, String(item.data.entity), String(item.data.key))
      const body = changedProps(current.data, item.data, FIELD_UPDATE)
      if (item.status !== current.status) body.status = item.status
      if (Object.keys(body).length) await call(ctx, ops, 'updateCustomField', { params: { id: d.id }, body, ifMatch: d.version })
    },
    async archive(ctx, current) {
      const d = await fieldByKey(ctx, String(current.data.entity), String(current.data.key))
      await call(ctx, ops, 'updateCustomField', { params: { id: d.id }, body: { status: 'archived' }, ifMatch: d.version })
    },
    // Pravidla změny metadat z ADR-197: typ jen z text na long_text, ref_entity nikdy, osobní údaj jen zapnout,
    // scale jen zvýšit a volbu nejde odebrat.
    incompatible(current, next) {
      const a = current.data
      const b = next.data
      const out: string[] = []
      if (a.type !== b.type && !(a.type === 'text' && b.type === 'long_text')) out.push('custom_field_type')
      if ((a.ref_entity ?? null) !== (b.ref_entity ?? null)) out.push('custom_field_ref_entity')
      if (a.personal === true && b.personal === false) out.push('custom_field_personal')
      if (typeof a.scale === 'number' && typeof b.scale === 'number' && b.scale < a.scale) out.push('custom_field_scale')
      const codes = new Set(((b.options ?? []) as { code: string }[]).map((o) => o.code))
      if (((a.options ?? []) as { code: string }[]).some((o) => !codes.has(o.code))) out.push('custom_field_option_removed')
      return out
    },
  }

  const validationRule: ConfigKind = {
    kind: 'validation_rule',
    order: 50,
    readOperation: 'listValidationRules',
    archivable: true,
    label: (i) => `${i.data.entity}: ${i.data.name}`,
    async export(ctx, refs) {
      const keys = await validationRuleKeys(ctx.db)
      const items: ConfigItem[] = []
      const skipped: ConfigSkip[] = []
      for (const r of await loadValidationRules(ctx.db)) {
        const key = keys.get(r.id)!
        const condition = await conditionToPackage(ctx, r.entity, r.condition, refs)
        if (!condition) {
          skipped.push({ key, reason: 'environment_reference' })
          continue
        }
        items.push({
          key,
          status: r.active ? 'active' : 'archived',
          data: { entity: r.entity, name: r.name, description: r.description, operations: [...r.operations].sort(), condition, error_field: r.errorField, message: r.message, message_translations: r.messageTranslations },
        })
      }
      return { items, skipped }
    },
    async apply(ctx, item, current, refs) {
      const condition = await resolveRefValues(item.data.condition, refs, 'condition')
      const data: Data = { ...item.data, condition }
      if (!current) {
        const created = await call(ctx, ops, 'createValidationRule', { body: { ...data, active: item.status === 'active' } })
        await setValidationRuleKey(ctx.db as Tx, String(created.id), item.key)
        return
      }
      const id = [...(await validationRuleKeys(ctx.db))].find(([, k]) => k === item.key)![0]
      const rule = (await loadValidationRules(ctx.db)).find((r) => r.id === id)!
      const { entity: _entity, ...rest } = data
      void _entity
      const body = changedProps({ ...current.data, condition: rule.condition }, rest, ['name', 'description', 'operations', 'condition', 'error_field', 'message', 'message_translations'])
      if (item.status !== current.status) body.active = item.status === 'active'
      if (Object.keys(body).length) await call(ctx, ops, 'updateValidationRule', { params: { id }, body, ifMatch: rule.version })
    },
    async archive(ctx, current) {
      const id = [...(await validationRuleKeys(ctx.db))].find(([, k]) => k === current.key)![0]
      const rule = (await loadValidationRules(ctx.db)).find((r) => r.id === id)!
      await call(ctx, ops, 'updateValidationRule', { params: { id }, body: { active: false }, ifMatch: rule.version })
    },
    incompatible: (current, next) => (current.data.entity !== next.data.entity ? ['entity_change'] : []),
  }

  const layoutKey = async (ctx: RequestContext, key: string) => (await ctx.db.selectFrom('settings.page_layouts').select(['id', 'version']).where((eb) => eb(eb.fn.coalesce('config_key', eb.cast('id', 'text')), '=', key)).executeTakeFirst()) ?? null

  const pageLayout: ConfigKind = {
    kind: 'page_layout',
    order: 55,
    readOperation: 'listPageLayouts',
    archivable: true,
    label: (i) => `${i.data.entity}: ${i.data.name}`,
    async export(ctx) {
      const keys = new Map((await ctx.db.selectFrom('settings.page_layouts').select(['id', 'config_key']).execute()).map((r) => [r.id, r.config_key ?? r.id]))
      const items = (await listPageLayouts(ctx.db)).map((d) => ({
        key: keys.get(d.id)!,
        status: d.status,
        data: { entity: d.entity, name: d.name, is_default: d.isDefault, roles: [...d.roles].sort(), priority: d.priority, sections: d.sections },
      }))
      return { items, skipped: [] }
    },
    async apply(ctx, item, current) {
      const { entity, ...rest } = item.data
      if (!current) {
        const created = await call(ctx, ops, 'createPageLayout', { body: { entity, ...rest } })
        if (item.key !== created.id) await (ctx.db as Tx).updateTable('settings.page_layouts').set({ config_key: item.key }).where('id', '=', String(created.id)).execute()
        return
      }
      const row = (await layoutKey(ctx, item.key))!
      const body = changedProps(current.data, item.data, ['name', 'is_default', 'roles', 'priority', 'sections'])
      if (item.status !== current.status) body.status = item.status
      if (Object.keys(body).length) await call(ctx, ops, 'updatePageLayout', { params: { id: row.id }, body, ifMatch: row.version })
    },
    async archive(ctx, current) {
      const row = (await layoutKey(ctx, current.key))!
      await call(ctx, ops, 'updatePageLayout', { params: { id: row.id }, body: { status: 'archived' }, ifMatch: row.version })
    },
    incompatible: (current, next) => (current.data.entity !== next.data.entity ? ['entity_change'] : []),
  }

  const conversionMapping: ConfigKind = {
    kind: 'lead_conversion_mapping',
    order: 60,
    readOperation: 'getLeadConversionMapping',
    archivable: false,
    label: () => 'lead_conversion',
    async export(ctx) {
      const m = await loadMapping(ctx.db)
      const items = [...m.items].sort((a, b) => `${a.lead_field}:${a.target_entity}:${a.target_field}`.localeCompare(`${b.lead_field}:${b.target_entity}:${b.target_field}`))
      return { items: [{ key: 'lead_conversion', status: 'active', data: { items } }], skipped: [] }
    },
    async apply(ctx, item) {
      const m = await loadMapping(ctx.db)
      await call(ctx, ops, 'replaceLeadConversionMapping', { body: { items: item.data.items }, ifMatch: m.version })
    },
  }

  const policy: ConfigKind = {
    kind: 'policy',
    order: 5,
    readOperation: 'getPolicies',
    archivable: false,
    label: (i) => i.key,
    async export(ctx) {
      const row = await ctx.db.selectFrom('settings.policies').select('values').where('id', '=', 1).executeTakeFirst()
      const stored = (row?.values ?? {}) as Data
      const items = [...ctx.policyCatalog.keys].sort().map((key) => ({ key, status: 'active' as const, data: { value: key in stored ? stored[key] : ctx.policyCatalog.defaultOf(key) } }))
      return { items, skipped: [] }
    },
    async apply(ctx, item, _current, _refs, note) {
      const row = await ctx.db.selectFrom('settings.policies').select('version').where('id', '=', 1).executeTakeFirstOrThrow()
      await call(ctx, ops, 'updatePolicies', { body: { values: { [item.key]: item.data.value }, reason: note }, ifMatch: row.version })
    },
  }

  // Přenáší se jen funkční flagy. Kill switch modulu je provozní zásah prostředí (výpadek, incident), ne konfigurace,
  // a nevypnutelné moduly se nemění vůbec.
  const featureFlag: ConfigKind = {
    kind: 'feature_flag',
    order: 3,
    readOperation: 'listFeatureFlags',
    archivable: false,
    label: (i) => i.key,
    async export(ctx) {
      const flags = (await listFeatureFlags(ctx.db, ctx.features.definitions)).filter((f) => f.kind === 'feature' && !f.locked)
      return { items: flags.map((f) => ({ key: f.key, status: 'active' as const, data: { enabled: f.enabled } })).sort((a, b) => a.key.localeCompare(b.key)), skipped: [] }
    },
    async apply(ctx, item, _current, _refs, note) {
      const flag = (await listFeatureFlags(ctx.db, ctx.features.definitions)).find((f) => f.key === item.key)
      if (!flag) throw problems.notFound()
      await call(ctx, ops, 'setFeatureFlag', { params: { key: item.key }, body: { enabled: item.data.enabled, reason: note }, ifMatch: flag.version })
    },
  }

  const reasonRow = (ctx: RequestContext, list: string, code: string) => ctx.db.selectFrom('settings.reason_codes').select('version').where('list', '=', list).where('code', '=', code).executeTakeFirstOrThrow()

  const reasonCode: ConfigKind = {
    kind: 'reason_code',
    order: 15,
    readOperation: 'listReasonCodes',
    archivable: true,
    label: (i) => `${i.data.list}: ${i.data.label}`,
    async export(ctx) {
      const rows = await ctx.db.selectFrom('settings.reason_codes').selectAll().orderBy('list').orderBy('code').execute()
      const items = rows.map((r) => ({
        key: `${r.list}.${r.code}`,
        status: r.active ? ('active' as const) : ('archived' as const),
        data: { list: r.list, code: r.code, label: r.label, label_translations: r.label_translations ?? {}, order: r.order },
      }))
      return { items, skipped: [] }
    },
    async apply(ctx, item, current) {
      const d = item.data
      if (!current) {
        await call(ctx, ops, 'createReasonCode', { body: { list: d.list, code: d.code, label: d.label, label_translations: d.label_translations, order: d.order, active: item.status === 'active' } })
        return
      }
      const body = changedProps(current.data, d, ['label', 'label_translations', 'order'])
      if (item.status !== current.status) body.active = item.status === 'active'
      if (!Object.keys(body).length) return
      const row = await reasonRow(ctx, String(d.list), String(d.code))
      await call(ctx, ops, 'updateReasonCode', { params: { list: d.list, code: d.code }, body, ifMatch: row.version })
    },
    async archive(ctx, current) {
      const row = await reasonRow(ctx, String(current.data.list), String(current.data.code))
      await call(ctx, ops, 'updateReasonCode', { params: { list: current.data.list, code: current.data.code }, body: { active: false }, ifMatch: row.version })
    },
  }

  return [policy, featureFlag, reasonCode, customField, validationRule, pageLayout, conversionMapping]
}
