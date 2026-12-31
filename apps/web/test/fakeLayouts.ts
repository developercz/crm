import { checkCondition, customFieldConditionType, flattenRecord, violatedRules, DEFAULT_LIMITS, type Condition, type ConditionField, type RuleOperation } from '@crm/conditions'
import type { CustomField, CustomFieldEntity, EffectivePageLayout, LeadConversionMapping, PageLayout, PageLayoutCreate, PageLayoutUpdate, RecordField, ValidationRule, ValidationRuleCreate, ValidationRuleUpdate } from '../src/api/types'
import catalog from '../src/api/contract-catalog.json'
import { apiProblem, forbidden, text, type FieldText } from './problem'

// Validační pravidla, rozložení stránek a mapování konverze ukázky (ADR-200 až ADR-203). Pravidla se vyhodnocují stejným
// balíčkem @crm/conditions jako v API a chyby mají stejné cesty a klíče textů (apps/api/src/platform/validation-rules.ts,
// apps/api/src/modules/settings/layouts.ts, apps/api/src/platform/conversion-mapping.ts).

type Deps = {
  me: string
  roles(): readonly string[]
  can(permission: string): boolean
  policy<T>(key: string): T
  customFields(): CustomField[]
  locale(): string
  today(): string
}

type StandardField = { type: RecordField['type']; values?: string[]; ref?: RecordField['ref']; form: RecordField['form']; create_required?: boolean }
const STANDARD = catalog.recordFields as unknown as Record<CustomFieldEntity, { fields: Record<string, StandardField> }>
const READ: Record<CustomFieldEntity, string> = { account: 'crm:accounts:read', contact: 'crm:contacts:read', lead: 'crm:leads:read', deal: 'crm:deals:read' }
const invalid = (errors: FieldText[]) => apiProblem(422, 'validation', undefined, errors)

export const RULE_OBOR = 'af000000-0000-4000-8000-000000000001'

export const RULE_STAGE = 'af000000-0000-4000-8000-000000000002'

export function fakeLayouts(deps: Deps) {
  const now = '2026-12-26T10:00:00Z'
  const rules: ValidationRule[] = [
    {
      id: RULE_OBOR,
      entity: 'account',
      name: 'Obor u firmy',
      description: 'Firma bez oboru se nedá uložit.',
      active: false,
      operations: ['create', 'update'],
      condition: { field: 'custom.obor', op: 'is_empty' },
      error_field: 'custom.obor',
      message: 'Vyplňte obor firmy',
      message_translations: { en: 'Fill in the industry' },
      version: 1,
      created_at: now,
      changed_by: deps.me,
      changed_at: now,
    },
    // Pravidlo nad odkazem na fázi, která už neexistuje: editor ji ukáže jako nedostupný záznam (ADR-209).
    {
      id: RULE_STAGE,
      entity: 'deal',
      name: 'Stará fáze',
      description: null,
      active: false,
      operations: ['update'],
      condition: { field: 'stage_id', op: 'eq', value: '40000000-0000-4000-8000-0000000000ff' },
      error_field: 'stage_id',
      message: 'Tuto fázi už nepoužívejte',
      message_translations: {},
      version: 1,
      created_at: now,
      changed_by: deps.me,
      changed_at: now,
    },
  ]
  const layouts: PageLayout[] = []
  let mapping: LeadConversionMapping = { items: [], version: 1, changed_by: null, changed_at: null }
  let nextId = 10

  const requireFields = () => {
    if (!deps.can('crm:settings:fields')) throw forbidden('crm:settings:fields')
  }

  function recordFields(entity: CustomFieldEntity): RecordField[] {
    return [
      ...Object.entries(STANDARD[entity].fields).map(([key, f]) => ({ key, source: 'standard' as const, type: f.type, ...(f.values ? { values: f.values } : {}), ...(f.ref ? { ref: f.ref } : {}), form: f.form, create_required: f.create_required === true, personal: (f as { personal?: boolean }).personal === true })),
      ...deps
        .customFields()
        .filter((d) => d.entity === entity)
        .map((d) => ({
          key: `custom.${d.key}`,
          source: 'custom' as const,
          type: customFieldConditionType(d.type),
          ...(d.type === 'picklist' || d.type === 'multi_picklist' ? { values: d.options.map((o) => o.code) } : {}),
          ...(d.type === 'record' && d.ref_entity ? { ref: d.ref_entity } : {}),
          form: 'edit' as const,
          create_required: false,
          archived: d.status === 'archived',
          personal: d.personal,
          custom_field_id: d.id,
        })),
    ]
  }

  const conditionFields = (entity: CustomFieldEntity, includeArchived: boolean): ConditionField[] =>
    recordFields(entity)
      .filter((f) => includeArchived || !f.archived)
      .map((f) => ({ key: f.key, type: f.type, ...(f.values ? { values: f.values } : {}) }))

  function ruleErrors(next: ValidationRule, before: ValidationRule | null): FieldText[] {
    const errors: FieldText[] = []
    const fields = conditionFields(next.entity, false)
    if (!before || JSON.stringify(before.condition) !== JSON.stringify(next.condition)) {
      const limits = { ...DEFAULT_LIMITS, maxNodes: deps.policy<number>('validation_rule_max_nodes') }
      for (const e of checkCondition(next.condition, fields, limits)) errors.push({ field: e.path, key: `api.validation_rules.${e.code}`, ...(e.params ? { params: e.params } : {}) })
    }
    if ((!before || before.error_field !== next.error_field) && !fields.some((f) => f.key === next.error_field)) errors.push({ field: 'error_field', key: 'api.validation_rules.unknown_field', params: { field: next.error_field } })
    if (next.operations.includes('transition') && next.entity !== 'lead' && next.entity !== 'deal') errors.push({ field: 'operations', key: 'api.validation_rules.transition_jen_lead_a_obchod' })
    const max = deps.policy<number>('validation_rules_max_active_per_entity')
    if (next.active && !before?.active && rules.filter((r) => r.entity === next.entity && r.active && r.id !== next.id).length >= max) errors.push({ field: 'active', key: 'api.validation_rules.prilis_mnoho_pravidel', params: { max } })
    return errors
  }

  function sectionErrors(entity: CustomFieldEntity, sections: PageLayout['sections'], before: PageLayout['sections'] | null): FieldText[] {
    const errors: FieldText[] = []
    const fields = new Map(recordFields(entity).map((f) => [f.key, f]))
    const kept = new Set((before ?? []).flatMap((s) => s.fields.map((f) => f.field)))
    const seen = new Set<string>()
    const keys = new Set<string>()
    sections.forEach((s, si) => {
      if (keys.has(s.key)) errors.push({ field: `sections.${si}.key`, key: 'api.page_layouts.sekce_se_opakuje' })
      keys.add(s.key)
      s.fields.forEach((item, fi) => {
        const at = `sections.${si}.fields.${fi}`
        const f = fields.get(item.field)
        if (!f) errors.push({ field: `${at}.field`, key: 'api.page_layouts.nezname_pole', params: { field: item.field } })
        else if (f.archived && !kept.has(item.field)) errors.push({ field: `${at}.field`, key: 'api.page_layouts.pole_je_archivovane' })
        if (seen.has(item.field)) errors.push({ field: `${at}.field`, key: 'api.page_layouts.pole_se_opakuje' })
        seen.add(item.field)
        if (item.required && f?.source === 'standard' && f.form === 'none') errors.push({ field: `${at}.required`, key: 'api.page_layouts.povinne_jen_ve_formulari' })
      })
    })
    const missing = recordFields(entity).filter((f) => f.create_required && !seen.has(f.key)).map((f) => f.key)
    if (missing.length) errors.push({ field: 'sections', key: 'api.page_layouts.chybi_povinna_pole', params: { fields: missing } })
    return errors
  }

  function assignRoles(l: PageLayout) {
    const taken = layouts.filter((x) => x.id !== l.id && x.entity === l.entity && x.roles.some((r) => l.roles.includes(r)))
    if (taken.length) throw apiProblem(409, 'conflict', { key: 'api.page_layouts.role_ma_jine_rozlozeni', params: { roles: l.roles.filter((r) => taken.some((x) => x.roles.includes(r))), layout: taken[0]!.name } })
  }

  function effective(entity: CustomFieldEntity): EffectivePageLayout {
    const roles = deps.roles()
    const best = layouts
      .filter((l) => l.entity === entity && l.status === 'active' && l.roles.some((r) => roles.includes(r)))
      .sort((a, b) => b.priority - a.priority || a.name.localeCompare(b.name, 'cs'))[0]
    if (best) return { entity, source: 'role', layout_id: best.id, sections: structuredClone(best.sections) }
    const def = layouts.find((l) => l.entity === entity && l.is_default)
    if (def) return { entity, source: 'default', layout_id: def.id, sections: structuredClone(def.sections) }
    return { entity, source: 'builtin', layout_id: null, sections: [{ key: 'details', label: text('api.page_layouts.vychozi_sekce'), label_translations: {}, columns: 2, fields: Object.keys(STANDARD[entity].fields).map((field) => ({ field })) }] }
  }

  const localized = (base: string, translations: Record<string, string>, locale: string) => {
    if (translations[locale]) return translations[locale]
    const primary = locale.split('-')[0]
    const match = Object.keys(translations).find((k) => k.split('-')[0] === primary)
    return match ? translations[match]! : base
  }

  return {
    rules: () => rules,
    layouts: () => layouts,
    mapping: () => mapping,

    // Vyhodnocení pravidel uživatelského zápisu jako v API. Import, výmaz a konverze ho nevolají.
    check(entity: CustomFieldEntity, operation: RuleOperation, before: Record<string, unknown> | null, after: Record<string, unknown>) {
      const active = rules.filter((r) => r.entity === entity && r.active).map((r) => ({ ...r, condition: r.condition as Condition, operations: r.operations as RuleOperation[] }))
      const violated = violatedRules(active, operation, conditionFields(entity, true), flattenRecord(after), before ? flattenRecord(before) : null, { today: deps.today() })
      if (violated.length) throw invalid(violated.map((r) => ({ field: r.error_field, key: 'api.validation_rules.porusene_pravidlo', params: { message: localized(r.message, r.message_translations, deps.locale()) } })))
    },

    // Hodnoty vlastních polí leadu podle mapování pro novou firmu, kontakt a obchod.
    mapped(leadCustom: Record<string, unknown>) {
      const out: Record<'account' | 'contact' | 'deal', Record<string, unknown>> = { account: {}, contact: {}, deal: {} }
      for (const it of mapping.items) if (leadCustom[it.lead_field] !== undefined) out[it.target_entity][it.target_field] = leadCustom[it.lead_field]
      return out
    },

    get(path: string, query?: Record<string, unknown>): unknown {
      if (path === '/v1/settings/validation-rules') {
        requireFields()
        return { items: rules.filter((r) => !query?.entity || r.entity === query.entity).map((r) => structuredClone(r)) }
      }
      const one = path.match(/^\/v1\/settings\/validation-rules\/([^/]+)$/)
      if (one) {
        requireFields()
        const r = rules.find((x) => x.id === one[1])
        if (!r) throw apiProblem(404, 'not-found')
        return structuredClone(r)
      }
      const set = path.match(/^\/v1\/validation-rules\/([a-z]+)$/)
      if (set) {
        const entity = set[1] as CustomFieldEntity
        if (!deps.can(READ[entity])) throw forbidden(READ[entity])
        return {
          entity,
          today: deps.today(),
          rules: rules.filter((r) => r.entity === entity && r.active).map((r) => ({ id: r.id, operations: r.operations, condition: r.condition, error_field: r.error_field, message: r.message, message_translations: r.message_translations })),
          limits: { max_nodes: deps.policy<number>('validation_rule_max_nodes'), max_depth: DEFAULT_LIMITS.maxDepth, max_list: DEFAULT_LIMITS.maxList },
        }
      }
      const rf = path.match(/^\/v1\/record-fields\/([a-z]+)$/)
      if (rf) {
        const entity = rf[1] as CustomFieldEntity
        if (!deps.can(READ[entity])) throw forbidden(READ[entity])
        return { entity, fields: recordFields(entity) }
      }
      if (path === '/v1/settings/page-layouts') {
        requireFields()
        return { items: layouts.filter((l) => !query?.entity || l.entity === query.entity).map((l) => structuredClone(l)) }
      }
      const lo = path.match(/^\/v1\/settings\/page-layouts\/([^/]+)$/)
      if (lo) {
        requireFields()
        const l = layouts.find((x) => x.id === lo[1])
        if (!l) throw apiProblem(404, 'not-found')
        return structuredClone(l)
      }
      const eff = path.match(/^\/v1\/page-layouts\/([a-z]+)$/)
      if (eff) {
        const entity = eff[1] as CustomFieldEntity
        if (!deps.can(READ[entity])) throw forbidden(READ[entity])
        return effective(entity)
      }
      if (path === '/v1/settings/lead-conversion-mapping') {
        requireFields()
        return structuredClone(mapping)
      }
      return undefined
    },

    post(path: string, body: unknown): unknown {
      if (path === '/v1/settings/validation-rules') {
        requireFields()
        const b = body as ValidationRuleCreate
        const r: ValidationRule = {
          id: `af000000-0000-4000-8000-0000000000${String(nextId++)}`,
          entity: b.entity,
          name: b.name,
          description: b.description ?? null,
          active: b.active ?? true,
          operations: b.operations,
          condition: b.condition,
          error_field: b.error_field,
          message: b.message,
          message_translations: b.message_translations ?? {},
          version: 1,
          created_at: now,
          changed_by: deps.me,
          changed_at: now,
        }
        const errors = ruleErrors(r, null)
        if (errors.length) throw invalid(errors)
        rules.push(r)
        return structuredClone(r)
      }
      if (path === '/v1/settings/page-layouts') {
        requireFields()
        const b = body as PageLayoutCreate
        const errors = sectionErrors(b.entity, b.sections, null)
        if (errors.length) throw invalid(errors)
        const l: PageLayout = {
          id: `a1000000-0000-4000-8000-0000000000${String(nextId++)}`,
          entity: b.entity,
          name: b.name,
          status: 'active',
          is_default: b.is_default ?? false,
          roles: [...(b.roles ?? [])].sort(),
          priority: b.priority ?? 0,
          sections: structuredClone(b.sections),
          version: 1,
          created_at: now,
          changed_by: deps.me,
          changed_at: now,
        }
        assignRoles(l)
        if (l.is_default) for (const x of layouts) if (x.entity === l.entity && x.is_default) Object.assign(x, { is_default: false, version: x.version + 1 })
        layouts.push(l)
        return structuredClone(l)
      }
      return undefined
    },

    patch(path: string, body: unknown, ifMatch: number): unknown {
      const one = path.match(/^\/v1\/settings\/validation-rules\/([^/]+)$/)
      if (one) {
        requireFields()
        const r = rules.find((x) => x.id === one[1])
        if (!r) throw apiProblem(404, 'not-found')
        if (ifMatch !== r.version) throw apiProblem(412, 'precondition-failed')
        const next = { ...r, ...(body as ValidationRuleUpdate) } as ValidationRule
        const errors = ruleErrors(next, r)
        if (errors.length) throw invalid(errors)
        Object.assign(r, next, { version: r.version + 1, changed_by: deps.me, changed_at: now })
        return structuredClone(r)
      }
      const lo = path.match(/^\/v1\/settings\/page-layouts\/([^/]+)$/)
      if (lo) {
        requireFields()
        const l = layouts.find((x) => x.id === lo[1])
        if (!l) throw apiProblem(404, 'not-found')
        if (ifMatch !== l.version) throw apiProblem(412, 'precondition-failed')
        const b = body as PageLayoutUpdate
        const next: PageLayout = { ...l, ...b, roles: [...(b.roles ?? l.roles)].sort() } as PageLayout
        if (next.status === 'archived') Object.assign(next, { roles: [], is_default: false })
        if (b.sections) {
          const errors = sectionErrors(l.entity, b.sections, l.sections)
          if (errors.length) throw invalid(errors)
        }
        assignRoles(next)
        if (next.is_default && !l.is_default) for (const x of layouts) if (x.entity === l.entity && x.is_default) Object.assign(x, { is_default: false, version: x.version + 1 })
        Object.assign(l, next, { version: l.version + 1, changed_by: deps.me, changed_at: now })
        return structuredClone(l)
      }
      return undefined
    },

    put(path: string, body: unknown, ifMatch: number | undefined): unknown {
      if (path !== '/v1/settings/lead-conversion-mapping') return undefined
      requireFields()
      if (ifMatch !== mapping.version) throw apiProblem(412, 'precondition-failed')
      const items = (body as { items: LeadConversionMapping['items'] }).items
      const custom = deps.customFields()
      const find = (entity: string, key: string) => custom.find((d) => d.entity === entity && d.key === key)
      const errors: FieldText[] = []
      const targets = new Set<string>()
      items.forEach((it, i) => {
        const source = find('lead', it.lead_field)
        const target = find(it.target_entity, it.target_field)
        if (!source || source.status !== 'active') errors.push({ field: `items.${i}.lead_field`, key: 'api.conversion_mapping.zdroj_neni_aktivni_pole' })
        if (!target || target.status !== 'active') errors.push({ field: `items.${i}.target_field`, key: 'api.conversion_mapping.cil_neni_aktivni_pole' })
        const ok =
          !source || !target || (source.type === 'text' && target.type === 'long_text') ||
          (source.type === target.type && (source.type !== 'number' || (target.scale ?? 0) >= (source.scale ?? 0)) && (source.type !== 'record' || source.ref_entity === target.ref_entity))
        if (!ok) errors.push({ field: `items.${i}.target_field`, key: 'api.conversion_mapping.typy_nesedi', params: { source: source!.type, target: target!.type } })
        const tk = `${it.target_entity}:${it.target_field}`
        if (targets.has(tk)) errors.push({ field: `items.${i}.target_field`, key: 'api.conversion_mapping.cil_ma_vic_zdroju' })
        targets.add(tk)
      })
      if (errors.length) throw invalid(errors)
      mapping = { items: structuredClone(items), version: mapping.version + 1, changed_by: deps.me, changed_at: now }
      return structuredClone(mapping)
    },
  }
}
