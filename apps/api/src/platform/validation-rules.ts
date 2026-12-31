import { randomUUID } from 'node:crypto'
import { sql, type Selectable } from 'kysely'
import {
  checkCondition,
  customFieldConditionType,
  flattenRecord,
  violatedRules,
  DEFAULT_LIMITS,
  type Condition,
  type ConditionField,
  type Limits,
  type RuleOperation,
} from '@crm/conditions'
import type { Database, Db, Tx } from './db.js'
import { msg, problems, type FieldError, type MsgParam } from './problem.js'
import { requireVersion } from './http.js'
import type { PolicyReader } from './policies.js'
import { loadCustomFields, CUSTOM_ENTITIES, type CustomEntity, type CustomFieldDef } from './custom-fields.js'
import type { RecordFieldCatalog } from './contract.js'

// Validační pravidla firem, kontaktů, leadů a obchodů (ADR-200, ADR-201). Pravidla jsou v platform.validation_rules a spravuje je
// modul nastavení jen přes funkce tohoto souboru. Moduly vlastnící entity je vyhodnocují v transakci uživatelského zápisu
// přes kontext požadavku (ValidationRulesContext), import, výmaz, sloučení, konektory a konverze je nevolají.

export type ValidationRuleDef = {
  id: string
  entity: CustomEntity
  name: string
  description: string | null
  active: boolean
  operations: RuleOperation[]
  condition: Condition
  errorField: string
  message: string
  messageTranslations: Record<string, string>
  version: number
  createdAt: Date
  changedBy: string | null
  changedAt: Date | null
}

type Row = Selectable<Database['platform.validation_rules']>

function toDef(r: Row): ValidationRuleDef {
  return {
    id: r.id,
    entity: r.entity as CustomEntity,
    name: r.name,
    description: r.description,
    active: r.active,
    operations: r.operations as RuleOperation[],
    condition: r.condition as Condition,
    errorField: r.error_field,
    message: r.message,
    messageTranslations: (r.message_translations ?? {}) as Record<string, string>,
    version: r.version,
    createdAt: new Date(r.created_at),
    changedBy: r.changed_by,
    changedAt: r.changed_at ? new Date(r.changed_at) : null,
  }
}

export function validationRuleView(d: ValidationRuleDef) {
  return {
    id: d.id,
    entity: d.entity,
    name: d.name,
    description: d.description,
    active: d.active,
    operations: d.operations,
    condition: d.condition,
    error_field: d.errorField,
    message: d.message,
    message_translations: d.messageTranslations,
    version: d.version,
    created_at: d.createdAt.toISOString(),
    changed_by: d.changedBy,
    changed_at: d.changedAt ? d.changedAt.toISOString() : null,
  }
}

export async function loadValidationRules(db: Db | Tx, entity?: CustomEntity, activeOnly = false): Promise<ValidationRuleDef[]> {
  let q = db.selectFrom('platform.validation_rules').selectAll()
  if (entity) q = q.where('entity', '=', entity)
  if (activeOnly) q = q.where('active', '=', true)
  return (await q.execute()).map(toDef).sort((a, b) => a.entity.localeCompare(b.entity) || a.name.localeCompare(b.name, 'cs') || a.id.localeCompare(b.id))
}

export async function getValidationRule(db: Db | Tx, id: string): Promise<ValidationRuleDef | null> {
  const row = await db.selectFrom('platform.validation_rules').selectAll().where('id', '=', id).executeTakeFirst()
  return row ? toDef(row) : null
}

// ---------- pole záznamu ----------

// Pole podmínek entity: standardní z x-record-fields a vlastní pole pod custom.<klíč>. includeArchived true pro vyhodnocení,
// aby pravidlo uložené nad později archivovaným polem dál platilo, false pro uložení nového nebo změněného pravidla.
export function conditionFields(catalog: RecordFieldCatalog, entity: CustomEntity, custom: CustomFieldDef[], includeArchived: boolean): ConditionField[] {
  const standard: ConditionField[] = catalog[entity].map((f) => ({ key: f.key, type: f.type, ...(f.values ? { values: f.values } : {}) }))
  const own: ConditionField[] = custom
    .filter((d) => d.entity === entity && (includeArchived || d.status === 'active'))
    .map((d) => ({
      key: `custom.${d.key}`,
      type: customFieldConditionType(d.type),
      ...(d.type === 'picklist' || d.type === 'multi_picklist' ? { values: d.options.map((o) => o.code) } : {}),
    }))
  return [...standard, ...own]
}

// Pole entity pro editory pravidel a rozložení v odpovědi RecordField.
export function recordFieldViews(catalog: RecordFieldCatalog, entity: CustomEntity, custom: CustomFieldDef[]) {
  return [
    ...catalog[entity].map((f) => ({ key: f.key, source: 'standard' as const, type: f.type, ...(f.values ? { values: f.values } : {}), ...(f.ref ? { ref: f.ref } : {}), form: f.form, create_required: f.createRequired, personal: f.personal })),
    ...custom
      .filter((d) => d.entity === entity)
      .map((d) => ({
        key: `custom.${d.key}`,
        source: 'custom' as const,
        type: customFieldConditionType(d.type),
        ...(d.type === 'picklist' || d.type === 'multi_picklist' ? { values: d.options.map((o) => o.code) } : {}),
        ...(d.type === 'record' && d.refEntity ? { ref: d.refEntity } : {}),
        form: 'edit' as const,
        create_required: false,
        archived: d.status === 'archived',
        personal: d.personal,
        custom_field_id: d.id,
      })),
  ]
}

export async function ruleLimits(policies: Pick<PolicyReader, 'get'>): Promise<Limits & { maxActive: number }> {
  return {
    ...DEFAULT_LIMITS,
    maxNodes: await policies.get<number>('validation_rule_max_nodes'),
    maxActive: await policies.get<number>('validation_rules_max_active_per_entity'),
  }
}

// ---------- správa pravidel ----------

export type ValidationRuleInput = {
  entity?: CustomEntity
  name?: string
  description?: string | null
  active?: boolean
  operations?: RuleOperation[]
  condition?: Condition
  error_field?: string
  message?: string
  message_translations?: Record<string, string>
}

type Deps = { policies: Pick<PolicyReader, 'get'>; catalog: RecordFieldCatalog }

const params = (p: Record<string, string | number | string[]> | undefined): Record<string, MsgParam> | undefined => p

// Statická kontrola pravidla proti polím entity (ADR-200). Podmínka se ověřuje, jen když je nová nebo změněná, aby archivace
// pole ani snížení stropu uzlů nepůsobily zpětně na uložené pravidlo.
async function ruleErrors(tx: Tx, deps: Deps, next: ValidationRuleDef, before: ValidationRuleDef | null): Promise<FieldError[]> {
  const errors: FieldError[] = []
  const limits = await ruleLimits(deps.policies)
  const custom = await loadCustomFields(tx, next.entity)
  const fields = conditionFields(deps.catalog, next.entity, custom, false)
  const conditionChanged = !before || JSON.stringify(before.condition) !== JSON.stringify(next.condition)
  if (conditionChanged) {
    for (const e of checkCondition(next.condition, fields, limits)) errors.push({ field: e.path, message: msg(`api.validation_rules.${e.code}`, params(e.params)) })
  }
  if (!before || before.errorField !== next.errorField) {
    if (!fields.some((f) => f.key === next.errorField)) errors.push({ field: 'error_field', message: msg('api.validation_rules.unknown_field', { field: next.errorField }) })
  }
  if (next.operations.includes('transition') && next.entity !== 'lead' && next.entity !== 'deal') {
    errors.push({ field: 'operations', message: msg('api.validation_rules.transition_jen_lead_a_obchod') })
  }
  return errors
}

async function activeCount(tx: Tx, entity: CustomEntity): Promise<number> {
  const r = await tx.selectFrom('platform.validation_rules').select((eb) => eb.fn.countAll<string>().as('n')).where('entity', '=', entity).where('active', '=', true).executeTakeFirstOrThrow()
  return Number(r.n)
}

// Souběžné založení nebo aktivace se řadí zámkem entity, aby strop aktivních pravidel nepřekročily ani dvě naráz.
async function lockEntity(tx: Tx, entity: CustomEntity) {
  await sql`SELECT pg_advisory_xact_lock(815200200, ${CUSTOM_ENTITIES.indexOf(entity)})`.execute(tx)
}

export async function createValidationRule(tx: Tx, b: ValidationRuleInput, actorId: string, deps: Deps): Promise<ValidationRuleDef> {
  const entity = b.entity!
  const now = new Date()
  const draft: ValidationRuleDef = {
    id: randomUUID(),
    entity,
    name: b.name!,
    description: b.description ?? null,
    active: b.active ?? true,
    operations: b.operations!,
    condition: b.condition!,
    errorField: b.error_field!,
    message: b.message!,
    messageTranslations: b.message_translations ?? {},
    version: 1,
    createdAt: now,
    changedBy: actorId,
    changedAt: now,
  }
  const errors = await ruleErrors(tx, deps, draft, null)
  if (draft.active) {
    await lockEntity(tx, entity)
    const { maxActive } = await ruleLimits(deps.policies)
    if ((await activeCount(tx, entity)) >= maxActive) errors.push({ field: 'active', message: msg('api.validation_rules.prilis_mnoho_pravidel', { max: maxActive }) })
  }
  if (errors.length) throw problems.validation(errors)
  const row = await tx
    .insertInto('platform.validation_rules')
    .values({
      id: draft.id,
      entity,
      name: draft.name,
      description: draft.description,
      active: draft.active,
      operations: draft.operations,
      condition: JSON.stringify(draft.condition),
      error_field: draft.errorField,
      message: draft.message,
      message_translations: JSON.stringify(draft.messageTranslations),
      version: 1,
      created_by: actorId,
      changed_by: actorId,
      changed_at: now,
    })
    .returningAll()
    .executeTakeFirstOrThrow()
  return toDef(row)
}

export async function updateValidationRule(tx: Tx, id: string, b: ValidationRuleInput, ifMatch: number | null, actorId: string, deps: Deps): Promise<{ def: ValidationRuleDef; changed: string[] }> {
  const row = await tx.selectFrom('platform.validation_rules').selectAll().where('id', '=', id).forUpdate().executeTakeFirst()
  if (!row) throw problems.notFound()
  requireVersion(ifMatch, row.version)
  const before = toDef(row)
  const next: ValidationRuleDef = {
    ...before,
    ...(b.name !== undefined ? { name: b.name } : {}),
    ...(b.description !== undefined ? { description: b.description } : {}),
    ...(b.active !== undefined ? { active: b.active } : {}),
    ...(b.operations !== undefined ? { operations: b.operations } : {}),
    ...(b.condition !== undefined ? { condition: b.condition } : {}),
    ...(b.error_field !== undefined ? { errorField: b.error_field } : {}),
    ...(b.message !== undefined ? { message: b.message } : {}),
    ...(b.message_translations !== undefined ? { messageTranslations: b.message_translations } : {}),
  }
  const errors = await ruleErrors(tx, deps, next, before)
  if (!before.active && next.active) {
    await lockEntity(tx, before.entity)
    const { maxActive } = await ruleLimits(deps.policies)
    if ((await activeCount(tx, before.entity)) >= maxActive) errors.push({ field: 'active', message: msg('api.validation_rules.prilis_mnoho_pravidel', { max: maxActive }) })
  }
  if (errors.length) throw problems.validation(errors)
  const columns: [keyof ValidationRuleDef, string][] = [
    ['name', 'name'], ['description', 'description'], ['active', 'active'], ['operations', 'operations'], ['condition', 'condition'],
    ['errorField', 'error_field'], ['message', 'message'], ['messageTranslations', 'message_translations'],
  ]
  const changed = columns.filter(([k]) => JSON.stringify(before[k] ?? null) !== JSON.stringify(next[k] ?? null)).map(([, c]) => c)
  if (!changed.length) return { def: before, changed }
  const updated = await tx
    .updateTable('platform.validation_rules')
    .set({
      name: next.name,
      description: next.description,
      active: next.active,
      operations: next.operations,
      condition: JSON.stringify(next.condition),
      error_field: next.errorField,
      message: next.message,
      message_translations: JSON.stringify(next.messageTranslations),
      version: before.version + 1,
      changed_by: actorId,
      changed_at: new Date(),
    })
    .where('id', '=', id)
    .returningAll()
    .executeTakeFirstOrThrow()
  return { def: toDef(updated), changed }
}

// ---------- vyhodnocení při zápisu ----------

// Text pravidla v jazyce uživatele: překlad jazyka, jinak překlad primárního jazyka, jinak základní hodnota ve výchozím
// jazyce firmy (ADR-96). Volí se hned při chybě, protože text je konfigurace, ne klíč katalogu.
export function localizedText(base: string, translations: Record<string, string>, locale: string): string {
  if (translations[locale]) return translations[locale]
  const primary = locale.split('-')[0]
  const match = Object.keys(translations).find((k) => k.split('-')[0] === primary)
  return match ? translations[match]! : base
}

export type RecordView = Readonly<Record<string, unknown>>

export type ValidationRulesContext = {
  // Vyhodnotí aktivní pravidla entity s danou operací nad stavem po zápisu a před ním (null při založení). Porušené pravidlo
  // vyhodí 422 s cestou error_field a textem pravidla. Volá se v transakci zápisu před potvrzením.
  check(entity: CustomEntity, operation: RuleOperation, before: RecordView | null, after: RecordView): Promise<void>
  // Operace nic nezapsala (například úprava beze změny), pravidla nemají co vyhodnotit.
  unchanged(entity: CustomEntity): void
}

export type CheckDeps = {
  db: Db | Tx
  policies: Pick<PolicyReader, 'get' | 'today'>
  catalog: RecordFieldCatalog
  locale(): Promise<string>
}

export async function checkValidationRules(deps: CheckDeps, entity: CustomEntity, operation: RuleOperation, before: RecordView | null, after: RecordView): Promise<void> {
  const rules = await deps.db
    .selectFrom('platform.validation_rules')
    .selectAll()
    .where('entity', '=', entity)
    .where('active', '=', true)
    .where(sql<boolean>`${operation} = ANY (operations)`)
    .execute()
  if (!rules.length) return
  const defs = rules.map(toDef)
  const custom = await loadCustomFields(deps.db, entity)
  const fields = conditionFields(deps.catalog, entity, custom, true)
  const today = await deps.policies.today()
  const current = flattenRecord(after)
  const previous = before ? flattenRecord(before) : null
  const violated = violatedRules(
    defs.map((d) => ({ ...d, error_field: d.errorField })),
    operation,
    fields,
    current,
    previous,
    { today },
  ).sort((a, b) => a.name.localeCompare(b.name, 'cs') || a.id.localeCompare(b.id))
  if (!violated.length) return
  const locale = await deps.locale()
  // Text chyby je konfigurovaný text pravidla, ne hodnota záznamu, takže do odpovědi neprozradí osobní údaj.
  throw problems.validation(violated.map((r) => ({ field: r.errorField, message: msg('api.validation_rules.porusene_pravidlo', { message: localizedText(r.message, r.messageTranslations, locale) }) })))
}

// Aktivní pravidla entity s poli pro vyhodnocení mimo požadavek, pro přehled porušení ve zkušebním běhu importu (ADR-204).
export type RuleSet = { defs: ValidationRuleDef[]; fields: ConditionField[] }
export async function loadRuleSet(db: Db | Tx, catalog: RecordFieldCatalog, entity: CustomEntity): Promise<RuleSet> {
  const defs = await loadValidationRules(db, entity, true)
  return { defs, fields: conditionFields(catalog, entity, await loadCustomFields(db, entity), true) }
}

// Id pravidel, která by stav záznamu porušil. Nic nevyhazuje, import pravidla nevynucuje (ADR-201).
export function violatedRuleIds(set: RuleSet, operation: RuleOperation, before: RecordView | null, after: RecordView, today: string): string[] {
  if (!set.defs.length) return []
  return violatedRules(set.defs.map((d) => ({ ...d, error_field: d.errorField })), operation, set.fields, flattenRecord(after), before ? flattenRecord(before) : null, { today }).map((r) => r.id)
}

export function validationRulesContext(deps: CheckDeps, checked: Set<CustomEntity>): ValidationRulesContext {
  return {
    async check(entity, operation, before, after) {
      await checkValidationRules(deps, entity, operation, before, after)
      checked.add(entity)
    },
    unchanged(entity) {
      checked.add(entity)
    },
  }
}

// Aktuální názvy pravidel podle id, pro přehled porušení ve zkušebním běhu importu (ADR-204).
export async function validationRuleNames(db: Db | Tx, ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map()
  const rows = await db.selectFrom('platform.validation_rules').select(['id', 'name']).where('id', 'in', ids).execute()
  return new Map(rows.map((r) => [r.id, r.name]))
}

// Stabilní klíče pravidel pro balíček konfigurace (ADR-211): config_key, jinak id. Vrací id na klíč.
export async function validationRuleKeys(db: Db | Tx): Promise<Map<string, string>> {
  const rows = await db.selectFrom('platform.validation_rules').select(['id', 'config_key']).execute()
  return new Map(rows.map((r) => [r.id, r.config_key ?? r.id]))
}

// Klíč pravidla založeného importem převezme klíč ze zdrojového prostředí.
export async function setValidationRuleKey(tx: Tx, id: string, key: string): Promise<void> {
  if (key === id) return
  await tx.updateTable('platform.validation_rules').set({ config_key: key }).where('id', '=', id).execute()
}
