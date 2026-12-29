import type { Selectable } from 'kysely'
import { implement, type ModuleDefinition, type PortResolver, type ReplayRef, type RequestContext } from '../../platform/modules.js'
import { policyStorePort, type PolicyStore } from '../../platform/policies.js'
import { QUOTA_BURST_POLICIES } from '../../platform/contract.js'
import type { Database, Db, Tx } from '../../platform/db.js'
import { msg, problems } from '../../platform/problem.js'
import { etag, requireVersion } from '../../platform/http.js'
import { enabledLocales, registeredLocales } from '../i18n/index.js'
import { isActiveTeam } from '../org/index.js'
import { writeAudit } from '../../platform/audit.js'
import { settingsChanged } from '../../platform/settings-version.js'
import { listFeatureFlags, writeFeatureFlag } from '../../platform/features.js'
import { allSettingsPorts, currencyCatalogPort } from './ports.js'
import type { ReportLookup } from '../../platform/reports.js'
import { canWriteField, createCustomField, customFieldView, customLimits, customValuesSchema, getCustomField, loadCustomFields, updateCustomField, type CustomEntity, type CustomFieldDef, type CustomFieldChange } from '../../platform/custom-fields.js'
import { integrationClientsPort } from '../../platform/integration-clients.js'
import { replayById } from '../../platform/modules.js'
import { listCustomValueHistory } from '../../platform/custom-value-history.js'
import { createValidationRule, getValidationRule, loadValidationRules, recordFieldViews, ruleLimits, updateValidationRule, validationRuleView, type ValidationRuleDef } from '../../platform/validation-rules.js'
import { loadMapping, mappingView, replaceMapping } from '../../platform/conversion-mapping.js'
import { settingsConfigKinds } from './config.js'
import { createPageLayout, effectiveLayout, getPageLayout, listPageLayouts, pageLayoutView, updatePageLayout, type PageLayoutDef } from './layouts.js'

type ReasonCode = Selectable<Database['settings.reason_codes']>
export type ReasonList = 'lead_disqualification' | 'deal_loss'

function toReasonCode(r: ReasonCode) {
  return {
    list: r.list,
    code: r.code,
    label: r.label,
    label_translations: r.label_translations ?? {},
    active: r.active,
    order: r.order,
    version: r.version,
    changed_by: r.changed_by ?? null,
    changed_at: r.changed_at ? new Date(r.changed_at).toISOString() : null,
  }
}

// Položka číselníku ke čtení mimo nastavení (ADR-220): bez verze a údajů o změnách, které patří jen správě.
function toReasonCodeOption(r: ReasonCode) {
  return {
    list: r.list,
    code: r.code,
    label: r.label,
    label_translations: r.label_translations ?? {},
    active: r.active,
    order: r.order,
  }
}

async function selectReasonCodes(db: Db | Tx, list: string | undefined, includeInactive: boolean) {
  let q = db.selectFrom('settings.reason_codes').selectAll()
  if (list) q = q.where('list', '=', list)
  if (!includeInactive) q = q.where('active', '=', true)
  return q.orderBy('list').orderBy('order').orderBy('code').execute()
}

// Veřejné API modulu pro ostatní moduly. Do schématu settings jiné moduly přímo nepřistupují (ADR-35).
export async function isActiveReasonCode(db: Db | Tx, list: ReasonList, code: string): Promise<boolean> {
  const row = await db.selectFrom('settings.reason_codes').select('active').where('list', '=', list).where('code', '=', code).executeTakeFirst()
  return row?.active === true
}

// Popisky důvodů z číselníků pro reporty (ADR-47, ADR-183). Neaktivní důvod se ukáže také, protože ho záznamy nesou dál.
const reasonLookup = (list: ReasonList): ReportLookup => ({
  kind: `reason:${list}`,
  permission: null,
  async labels(db, ids) {
    const rows = await db.selectFrom('settings.reason_codes').select(['code', 'label', 'label_translations']).where('list', '=', list).where('code', 'in', ids).execute()
    return new Map(rows.map((r) => [r.code, { label: r.label, translations: (r.label_translations ?? {}) as Record<string, string> }]))
  },
})

// Klíče překladů musí být registrované jazyky, jinak 422 (LocalizedTexts, ADR-96).
export async function checkTranslations(ctx: RequestContext, field: string, value: Record<string, string> | undefined) {
  if (!value) return
  const known = await registeredLocales(ctx.db)
  const unknown = Object.keys(value).filter((k) => !known.includes(k))
  if (unknown.length) throw problems.validation(unknown.map((k) => ({ field: `${field}.${k}`, message: msg('api.settings.jazyk_neni_registrovany') })))
}

// Pevný identifikátor agregátu náhledu e-mailů pro scope company (katalog událostí).
const MAIL_VISIBILITY_COMPANY = '6f1c2a00-0000-4000-8000-000000000002'

type MailVisibilityRow = Selectable<Database['settings.mail_visibility']>

function toMailVisibility(r: MailVisibilityRow) {
  return {
    scope_type: r.scope_type,
    scope_id: r.scope_id,
    manager_metadata_visible: r.manager_metadata_visible,
    ...(r.reason !== null ? { reason: r.reason } : {}),
    changed_by: r.changed_by,
    changed_at: new Date(r.changed_at).toISOString(),
    version: r.version,
  }
}

// Vidí manažer metadata e-mailů podřízeného z daného týmu? Nastavení týmu má přednost před firmou,
// bez nastavení platí vypnuto (ADR-42). Čte se přímo z databáze, změna platí hned.
export async function mailMetadataVisible(db: Db | Tx, teamIds: (string | null)[]): Promise<Map<string | null, boolean>> {
  const rows = await db.selectFrom('settings.mail_visibility').select(['scope_type', 'scope_id', 'manager_metadata_visible']).execute()
  const company = rows.find((r) => r.scope_type === 'company')?.manager_metadata_visible ?? false
  const teams = new Map(rows.filter((r) => r.scope_type === 'team').map((r) => [r.scope_id, r.manager_metadata_visible]))
  return new Map(teamIds.map((t) => [t, (t !== null ? teams.get(t) : undefined) ?? company]))
}

// Pevný identifikátor agregátu politik (ADR-75, katalog událostí).
const POLICIES_AGGREGATE = '6f1c2a00-0000-4000-8000-000000000001'

// Pevný identifikátor agregátu feature flagů (ADR-75, ADR-137, katalog událostí).
const FEATURE_FLAGS_AGGREGATE = '6f1c2a00-0000-4000-8000-000000000003'
// Pevný identifikátor záznamu auditu mapování konverze, konfigurace má jediný řádek (ADR-203).
const CONVERSION_MAPPING_ID = '6f1c2a00-0000-4000-8000-000000000004'

// Oprávnění ke čtení entity, jejíž schéma vlastních polí nebo popisky odkazů se čtou (ADR-198).
const ENTITY_READ: Record<CustomEntity, string> = { account: 'crm:accounts:read', contact: 'crm:contacts:read', lead: 'crm:leads:read', deal: 'crm:deals:read' }

function requireEntityRead(ctx: RequestContext, entity: CustomEntity) {
  const permission = ENTITY_READ[entity]
  if (!ctx.principal.has(permission)) throw problems.forbidden([permission])
}

// Vlastník pole spravovaného integrací musí být integrační klient z registru (ADR-235). Registr čte port modulu integrations,
// vypnutý modul vlastníka ověřit nedovolí, proto změna vlastníka vrací 503 module-disabled.
async function checkOwnerClient(ctx: RequestContext, ports: PortResolver, clientId: string | null | undefined) {
  if (!clientId) return
  const module = ports.implementer(integrationClientsPort)
  if (!(await ctx.features.moduleEnabled(module))) throw problems.moduleDisabled(module)
  if (!(await ports.get(integrationClientsPort).get(ctx.db, clientId))) throw problems.validation([{ field: 'owner_client_id', message: msg('api.custom_fields.klient_neexistuje') }])
}

// Událost a audit změny metadat vlastního pole. Událost nenese popisky, volby ani výchozí hodnotu, jen klíč, typ a názvy
// změněných vlastností, protože odběratel si schéma přečte z API (ADR-198).
async function recordFieldChange(ctx: RequestContext, d: CustomFieldDef, change: CustomFieldChange, changed: string[]) {
  const tx = ctx.db as Tx
  await ctx.events.write(tx, {
    type: 'settings.custom_field_changed',
    aggregateType: 'custom_field',
    aggregateId: d.id,
    aggregateVersion: d.version,
    actor: { type: 'user', id: ctx.principal.id },
    correlationId: ctx.correlationId,
    data: { field_id: d.id, entity: d.entity, key: d.key, type: d.type, change, status: d.status, changed_properties: changed },
  })
  await writeAudit(tx, { actorType: 'user', actorId: ctx.principal.id, action: `settings.custom_field_${change}`, entityType: 'custom_field', entityId: d.id, changedFields: changed, correlationId: ctx.correlationId })
}

// Audit změny validačního pravidla, rozložení a mapování konverze. Nese jen názvy změněných vlastností, ne podmínky ani texty.
async function auditSettings(ctx: RequestContext, action: string, entityType: string, entityId: string, changed: string[]) {
  await writeAudit(ctx.db as Tx, { actorType: 'user', actorId: ctx.principal.id, action, entityType, entityId, changedFields: changed, correlationId: ctx.correlationId })
}

async function checkSectionTranslations(ctx: RequestContext, sections: { label_translations?: Record<string, string> }[] | undefined) {
  for (const [i, s] of (sections ?? []).entries()) await checkTranslations(ctx, `sections.${i}.label_translations`, s.label_translations)
}

const ruleBody = (d: ValidationRuleDef) => ({ body: validationRuleView(d), headers: { ETag: etag(d.version) } })
const layoutBody = (d: PageLayoutDef) => ({ body: pageLayoutView(d), headers: { ETag: etag(d.version) } })

async function checkFieldTranslations(ctx: RequestContext, b: { label_translations?: Record<string, string>; help_text_translations?: Record<string, string>; options?: { label_translations?: Record<string, string> }[] }) {
  await checkTranslations(ctx, 'label_translations', b.label_translations)
  await checkTranslations(ctx, 'help_text_translations', b.help_text_translations)
  for (const [i, o] of (b.options ?? []).entries()) await checkTranslations(ctx, `options.${i}.label_translations`, o.label_translations)
}

async function policiesBody(ctx: RequestContext) {
  const row = await ctx.db.selectFrom('settings.policies').selectAll().where('id', '=', 1).executeTakeFirstOrThrow()
  const values: Record<string, unknown> = {}
  const defaults: Record<string, unknown> = {}
  for (const key of ctx.policyCatalog.keys) {
    defaults[key] = ctx.policyCatalog.defaultOf(key)
    values[key] = key in (row.values as object) ? (row.values as Record<string, unknown>)[key] : defaults[key]
  }
  return {
    row,
    body: {
      values,
      defaults,
      changed_by: row.changed_by,
      changed_at: row.changed_at ? new Date(row.changed_at).toISOString() : null,
      version: row.version,
    },
  }
}

const isTimeZone = (tz: string) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

// Uložené hodnoty politik firmy pro platformu, bez výchozích hodnot (port platform.policy_store, ADR-139).
const policyStore: PolicyStore = async (db) => {
  const row = await db.selectFrom('settings.policies').select('values').where('id', '=', 1).executeTakeFirst()
  return (row?.values ?? {}) as Record<string, unknown>
}

// Opakování založení důvodu a nastavení náhledu metadat e-mailů (ADR-142). Kontrakt nemá čtení jedné položky.
// Obě operace jsou jen pro správce, oprávnění ověřila platforma u zápisu. Odkaz je kód důvodu se seznamem
// a klíč scope s typem scope, oba bez osobních údajů.
async function readReasonCode(ctx: RequestContext, ref: ReplayRef) {
  const row = await ctx.db.selectFrom('settings.reason_codes').selectAll().where('list', '=', String(ref.resultIds!.list)).where('code', '=', ref.resourceId!).executeTakeFirst()
  if (!row) throw problems.notFound()
  return { status: 200, body: toReasonCode(row), headers: { ETag: etag(row.version) } }
}

async function readMailVisibility(ctx: RequestContext, ref: ReplayRef) {
  const row = await ctx.db.selectFrom('settings.mail_visibility').selectAll().where('scope_type', '=', ref.resultIds!.scope_type as 'company' | 'team').where('scope_key', '=', ref.resourceId!).executeTakeFirst()
  if (!row) throw problems.notFound()
  return { status: 200, body: toMailVisibility(row), headers: { ETag: etag(row.version) } }
}

// Měny politik musí jít přepočítat kurzem ČNB (ADR-177, ADR-181): CZK nebo měna posledního lístku z konektoru fx přes volitelný
// port. Ověřují se jen nově přidané kódy, takže měna, která z lístku mezitím zmizela, nezablokuje změnu ostatních politik
// a odebrání měny projde vždy. Vypnutý konektor nebo nestažený lístek dovolí přidat jen CZK.
const CURRENCY_POLICIES = ['allowed_currencies', 'group_currency'] as const

async function currencyErrors(ctx: RequestContext, ports: PortResolver, incoming: Record<string, unknown>, effective: (k: string) => unknown) {
  const codes = (v: unknown) => (Array.isArray(v) ? v.map(String) : [String(v)])
  const added = CURRENCY_POLICIES.filter((k) => k in incoming).map((k) => ({ key: k, codes: codes(incoming[k]).filter((c) => c !== 'CZK' && !codes(effective(k)).includes(c)) }))
  if (!added.some((a) => a.codes.length)) return []
  const enabled = await ctx.features.moduleEnabled(ports.implementer(currencyCatalogPort))
  const known = enabled ? await ports.get(currencyCatalogPort)(ctx.db) : null
  return added.flatMap(({ key, codes: list }) => {
    const unknown = list.filter((c) => !known?.includes(c))
    if (!unknown.length) return []
    return [{ field: `values.${key}`, message: msg(known === null ? 'api.settings.kurzy_vypnute_jen_czk' : 'api.settings.mena_neni_v_listku', { currencies: unknown }) }]
  })
}

export function createSettingsModule(ports: PortResolver): ModuleDefinition {
  const module: ModuleDefinition = {
    id: 'settings',
    category: 'platform',
    dependsOn: ['platform', 'i18n', 'org'],
    migrations: 'settings',
    ports: allSettingsPorts,
    implements: [implement(policyStorePort, policyStore)],
    reportLookups: [reasonLookup('deal_loss'), reasonLookup('lead_disqualification')],
    personalData: false,
    erasurePhase: null,
    // Klasifikace sloupců pro anonymizaci kopie databáze v sandboxu (ADR-213).
    anonymization: {
      personal: {},
      safe: [
        'settings.mail_visibility.reason',
        'settings.mail_visibility.scope_type',
        'settings.page_layout_roles.entity',
        'settings.page_layout_roles.role',
        'settings.page_layouts.config_key',
        'settings.page_layouts.entity',
        'settings.page_layouts.name',
        'settings.page_layouts.roles',
        'settings.page_layouts.sections',
        'settings.page_layouts.status',
        'settings.policies.values',
        'settings.reason_codes.code',
        'settings.reason_codes.label',
        'settings.reason_codes.label_translations',
        'settings.reason_codes.list',
      ],
    },
    replays: {
      createCustomField: replayById('getCustomField'),
      createValidationRule: replayById('getValidationRule'),
      createPageLayout: replayById('getPageLayout'),
      createReasonCode: { ref: (body) => ({ resourceId: body.code, resultIds: { list: body.list } }), read: readReasonCode },
      setMailVisibility: {
        ref: (body) => ({ resourceId: body.scope_type === 'company' ? MAIL_VISIBILITY_COMPANY : body.scope_id, resultIds: { scope_type: body.scope_type } }),
        read: readMailVisibility,
      },
    },
    operations: {
      // ---------- vlastní pole (ADR-196 až ADR-198) ----------
      async listCustomFields(ctx) {
        let defs = await loadCustomFields(ctx.db, ctx.query.entity as CustomEntity | undefined)
        if (ctx.query.include_archived === false) defs = defs.filter((d) => d.status === 'active')
        return { status: 200, body: { items: defs.map(customFieldView) } }
      },

      async getCustomField(ctx) {
        const d = await getCustomField(ctx.db, ctx.params.id)
        if (!d) throw problems.notFound()
        return { status: 200, body: customFieldView(d), headers: { ETag: etag(d.version) } }
      },

      async createCustomField(ctx) {
        await checkFieldTranslations(ctx, ctx.body)
        await checkOwnerClient(ctx, ports, ctx.body.owner_client_id)
        const d = await createCustomField(ctx.db as Tx, ctx.body, ctx.principal.id, ctx.policies)
        await recordFieldChange(ctx, d, 'created', Object.keys(ctx.body))
        return { status: 201, body: customFieldView(d), headers: { ETag: etag(d.version) } }
      },

      async updateCustomField(ctx) {
        await checkFieldTranslations(ctx, ctx.body)
        await checkOwnerClient(ctx, ports, ctx.body.owner_client_id)
        const r = await updateCustomField(ctx.db as Tx, ctx.params.id, ctx.body, ctx.ifMatch, ctx.principal.id, ctx.policies)
        if (r.changed.length) await recordFieldChange(ctx, r.def, r.change, r.changed)
        return { status: 200, body: customFieldView(r.def), headers: { ETag: etag(r.def.version) } }
      },

      // Schéma pro web a integrace z cache instance (ADR-136, ADR-196).
      async getCustomFieldSchema(ctx) {
        const entity = ctx.params.entity as CustomEntity
        requireEntityRead(ctx, entity)
        const defs = await ctx.customFields.definitions(entity)
        const limits = await customLimits(ctx.policies)
        // Pole spravovaná integrací zapíše jen jejich klient, ostatním je schéma nenabídne (ADR-235).
        const writer = ctx.principal.kind === 'client' ? ctx.principal.id : null
        return {
          status: 200,
          body: {
            entity,
            fields: defs.map((d) => ({ ...customFieldView(d), writable: canWriteField(d, writer) })),
            values_schema: customValuesSchema(defs, limits, writer),
            limits: { values_max_bytes: limits.valuesMaxBytes, text_max_length: limits.textMax, long_text_max_length: limits.longTextMax },
          },
        }
      },

      // Popisky odkazů vlastních polí v rozsahu dat, jinak restricted (ADR-192, ADR-198).
      async getCustomFieldRefLabels(ctx) {
        const kind = ctx.query.kind as CustomEntity
        const raw = String(ctx.query.ids).split(',').map((x) => x.toLowerCase())
        const labels = await ctx.customFields.refLabels(kind, [...new Set(raw)])
        const items = raw.map((id) => {
          const l = labels.get(id)
          if (!l || l.restricted) return { id, label: null, restricted: true }
          return { id, label: l.label, ...(l.anonymized ? { anonymized: true } : {}) }
        })
        return { status: 200, headers: { 'Cache-Control': 'no-store' }, body: { items } }
      },

      // Historie změn hodnot vlastních polí záznamu (ADR-207). Oprávnění ke čtení entity a rozsah dat jako čtení záznamu,
      // záznam mimo rozsah nebo neexistující vrací 404. Hodnoty polí s osobním údajem jen s crm:custom_fields:history_personal.
      async listCustomFieldHistory(ctx) {
        const entity = ctx.params.entity as CustomEntity
        requireEntityRead(ctx, entity)
        const id = String(ctx.params.id).toLowerCase()
        const label = (await ctx.customFields.refLabels(entity, [id])).get(id)
        if (!label || label.restricted) throw problems.notFound()
        const page = await listCustomValueHistory(ctx.db, entity, id, ctx.query.limit, ctx.query.cursor)
        if (!page) throw problems.validation([{ field: 'cursor', message: msg('api.platform.neplatny_kurzor') }])
        const personal = new Set((await loadCustomFields(ctx.db, entity)).filter((d) => d.personal).map((d) => d.key))
        const seePersonal = ctx.principal.has('crm:custom_fields:history_personal')
        const items = page.items.map((r) => {
          const restricted = personal.has(r.fieldKey) && !seePersonal && !r.anonymized
          return {
            id: r.id,
            field_key: r.fieldKey,
            old_value: restricted ? null : r.oldValue,
            new_value: restricted ? null : r.newValue,
            value_restricted: restricted,
            anonymized: r.anonymized,
            source: r.source,
            actor_type: r.actorType,
            actor_id: r.actorId,
            changed_at: r.changedAt.toISOString(),
          }
        })
        return { status: 200, headers: { 'Cache-Control': 'no-store' }, body: { items, next_cursor: page.nextCursor } }
      },

      // ---------- validační pravidla (ADR-200, ADR-201) ----------
      async listValidationRules(ctx) {
        const rules = await loadValidationRules(ctx.db, ctx.query.entity as CustomEntity | undefined)
        return { status: 200, body: { items: rules.map(validationRuleView) } }
      },

      async getValidationRule(ctx) {
        const d = await getValidationRule(ctx.db, ctx.params.id)
        if (!d) throw problems.notFound()
        return { status: 200, ...ruleBody(d) }
      },

      async createValidationRule(ctx) {
        await checkTranslations(ctx, 'message_translations', ctx.body.message_translations)
        const d = await createValidationRule(ctx.db as Tx, ctx.body, ctx.principal.id, { policies: ctx.policies, catalog: ctx.recordFields })
        await auditSettings(ctx, 'settings.validation_rule_created', 'validation_rule', d.id, Object.keys(ctx.body))
        return { status: 201, ...ruleBody(d) }
      },

      async updateValidationRule(ctx) {
        await checkTranslations(ctx, 'message_translations', ctx.body.message_translations)
        const r = await updateValidationRule(ctx.db as Tx, ctx.params.id, ctx.body, ctx.ifMatch, ctx.principal.id, { policies: ctx.policies, catalog: ctx.recordFields })
        if (r.changed.length) await auditSettings(ctx, 'settings.validation_rule_updated', 'validation_rule', r.def.id, r.changed)
        return { status: 200, ...ruleBody(r.def) }
      },

      // Aktivní pravidla pro okamžitou zpětnou vazbu ve formuláři (ADR-200).
      async getValidationRuleSet(ctx) {
        const entity = ctx.params.entity as CustomEntity
        requireEntityRead(ctx, entity)
        const rules = await loadValidationRules(ctx.db, entity, true)
        const limits = await ruleLimits(ctx.policies)
        return {
          status: 200,
          body: {
            entity,
            today: await ctx.policies.today(),
            rules: rules.map((r) => ({ id: r.id, operations: r.operations, condition: r.condition, error_field: r.errorField, message: r.message, message_translations: r.messageTranslations })),
            limits: { max_nodes: limits.maxNodes, max_depth: limits.maxDepth, max_list: limits.maxList },
          },
        }
      },

      async getRecordFields(ctx) {
        const entity = ctx.params.entity as CustomEntity
        requireEntityRead(ctx, entity)
        return { status: 200, body: { entity, fields: recordFieldViews(ctx.recordFields, entity, await ctx.customFields.definitions(entity)) } }
      },

      // ---------- rozložení stránek (ADR-202) ----------
      async listPageLayouts(ctx) {
        return { status: 200, body: { items: (await listPageLayouts(ctx.db, ctx.query.entity as CustomEntity | undefined)).map(pageLayoutView) } }
      },

      async getPageLayout(ctx) {
        const d = await getPageLayout(ctx.db, ctx.params.id)
        if (!d) throw problems.notFound()
        return { status: 200, ...layoutBody(d) }
      },

      async createPageLayout(ctx) {
        await checkSectionTranslations(ctx, ctx.body.sections)
        const r = await createPageLayout(ctx.db as Tx, ctx.body, ctx.principal.id, { policies: ctx.policies, catalog: ctx.recordFields })
        await auditSettings(ctx, 'settings.page_layout_created', 'page_layout', r.def.id, Object.keys(ctx.body))
        for (const id of r.undefaulted) await auditSettings(ctx, 'settings.page_layout_updated', 'page_layout', id, ['is_default'])
        return { status: 201, ...layoutBody(r.def) }
      },

      async updatePageLayout(ctx) {
        await checkSectionTranslations(ctx, ctx.body.sections)
        const r = await updatePageLayout(ctx.db as Tx, ctx.params.id, ctx.body, ctx.ifMatch, ctx.principal.id, { policies: ctx.policies, catalog: ctx.recordFields })
        if (r.changed.length) await auditSettings(ctx, 'settings.page_layout_updated', 'page_layout', r.def.id, r.changed)
        for (const id of r.undefaulted) await auditSettings(ctx, 'settings.page_layout_updated', 'page_layout', id, ['is_default'])
        return { status: 200, ...layoutBody(r.def) }
      },

      async getEffectivePageLayout(ctx) {
        const entity = ctx.params.entity as CustomEntity
        requireEntityRead(ctx, entity)
        const t = await ctx.localization.translator(await ctx.localization.locale(ctx.principal.id))
        return { status: 200, body: await effectiveLayout(ctx.db, ctx.recordFields, entity, ctx.principal.roles, t(msg('api.page_layouts.vychozi_sekce'))) }
      },

      // ---------- přenos vlastních polí při konverzi leadu (ADR-203) ----------
      async getLeadConversionMapping(ctx) {
        const m = await loadMapping(ctx.db)
        return { status: 200, body: mappingView(m), headers: { ETag: etag(m.version) } }
      },

      async replaceLeadConversionMapping(ctx) {
        const r = await replaceMapping(ctx.db as Tx, ctx.body.items, ctx.ifMatch, ctx.principal.id)
        if (r.changed) await auditSettings(ctx, 'settings.lead_conversion_mapping_updated', 'lead_conversion_mapping', CONVERSION_MAPPING_ID, ['items'])
        return { status: 200, body: mappingView(r.mapping), headers: { ETag: etag(r.mapping.version) } }
      },

      async getPolicies(ctx) {
        const { body } = await policiesBody(ctx)
        return { status: 200, body, headers: { ETag: etag(body.version) } }
      },

      // Změna nepůsobí zpětně a projeví se do 60 sekund (ADR-62), běžně do několika sekund (ADR-136). Audituje se s důvodem.
      async updatePolicies(ctx) {
        const tx = ctx.db as Tx
        const row = await tx.selectFrom('settings.policies').selectAll().where('id', '=', 1).forUpdate().executeTakeFirstOrThrow()
        requireVersion(ctx.ifMatch, row.version)
        const incoming = ctx.body.values as Record<string, unknown>
        const current = row.values as Record<string, unknown>
        const effective = (k: string) => (k in current ? current[k] : ctx.policyCatalog.defaultOf(k))
        const errors = []
        if ('company_timezone' in incoming && !isTimeZone(String(incoming.company_timezone))) {
          errors.push({ field: 'values.company_timezone', message: msg('api.settings.pasmo_neni_v_databazi') })
        }
        if ('default_locale' in incoming && !(await enabledLocales(ctx.db)).includes(String(incoming.default_locale))) {
          errors.push({ field: 'values.default_locale', message: msg('api.settings.jazyk_neni_zapnuty') })
        }
        // Kapacita bucketu poolu musí pojmout nejdražší operaci, jinak by ji uživatel nikdy neprovedl (ADR-163).
        for (const key of QUOTA_BURST_POLICIES) {
          if (key in incoming && Number(incoming[key]) < ctx.policyCatalog.maxQuotaCost) {
            errors.push({ field: `values.${key}`, message: msg('api.settings.kapacita_pod_cenou_operace', { cost: ctx.policyCatalog.maxQuotaCost }) })
          }
        }
        errors.push(...(await currencyErrors(ctx, ports, incoming, effective)))
        if (errors.length) throw problems.validation(errors)
        const changed = Object.keys(incoming).filter((k) => JSON.stringify(incoming[k]) !== JSON.stringify(effective(k)))
        if (!changed.length) return { status: 200, body: (await policiesBody(ctx)).body, headers: { ETag: etag(row.version) } }
        const version = row.version + 1
        await tx
          .updateTable('settings.policies')
          .set({ values: JSON.stringify({ ...current, ...incoming }), version, changed_by: ctx.principal.id, changed_at: new Date() })
          .where('id', '=', 1)
          .execute()
        await ctx.events.write(tx, {
          type: 'settings.policies_changed',
          aggregateType: 'policies',
          aggregateId: POLICIES_AGGREGATE,
          aggregateVersion: version,
          actor: { type: 'user', id: ctx.principal.id },
          correlationId: ctx.correlationId,
          data: { version, changed_keys: changed },
        })
        await writeAudit(tx, { actorType: 'user', actorId: ctx.principal.id, action: 'settings.policies_changed', entityType: 'policies', entityId: POLICIES_AGGREGATE, changedFields: changed, reason: ctx.body.reason, correlationId: ctx.correlationId })
        // Zneplatnění cache ve všech podech až po commitu přes pg_notify, i ve vlastním podu (ADR-136).
        await settingsChanged(tx, 'policies')
        const { body } = await policiesBody(ctx)
        return { status: 200, body, headers: { ETag: etag(version) } }
      },

      // Kill switch každého modulu a funkční flagy (ADR-137). Čte každý přihlášený, podle flagů se chová UI.
      async listFeatureFlags(ctx) {
        return { status: 200, body: { items: await listFeatureFlags(ctx.db, ctx.features.definitions) } }
      },

      // Zapnutí nebo vypnutí modulu nebo funkce s důvodem a auditem (ADR-137). Zápis, verzi nastavení a pg_notify
      // dělá platforma (ADR-136, ADR-139), modul nastavení publikuje událost a zapíše audit s důvodem.
      async setFeatureFlag(ctx) {
        const tx = ctx.db as Tx
        const b = ctx.body as { enabled: boolean; reason: string }
        const r = await writeFeatureFlag(tx, ctx.features.definitions, { key: ctx.params.key, enabled: b.enabled, ifMatch: ctx.ifMatch, actorId: ctx.principal.id })
        if (r.changed) {
          await ctx.events.write(tx, {
            type: 'settings.feature_flag_changed',
            aggregateType: 'feature_flags',
            aggregateId: FEATURE_FLAGS_AGGREGATE,
            aggregateVersion: r.settingsVersion!,
            actor: { type: 'user', id: ctx.principal.id },
            correlationId: ctx.correlationId,
            data: { key: r.flag.key, kind: r.flag.kind, enabled: r.flag.enabled, settings_version: r.settingsVersion! },
          })
          await writeAudit(tx, { actorType: 'user', actorId: ctx.principal.id, action: 'settings.feature_flag_changed', entityType: 'feature_flag', entityId: r.flag.key, changedFields: ['enabled'], reason: b.reason, correlationId: ctx.correlationId })
        }
        return { status: 200, body: r.flag, headers: { ETag: etag(r.flag.version) } }
      },

      async listMailVisibilitySettings(ctx) {
        const rows = await ctx.db.selectFrom('settings.mail_visibility').selectAll().orderBy('scope_type').orderBy('changed_at').execute()
        return { status: 200, body: { items: rows.map(toMailVisibility) } }
      },

      // První nastavení scope bez If-Match, změna existujícího s If-Match (ADR-42). Každá změna se audituje.
      async setMailVisibility(ctx) {
        const tx = ctx.db as Tx
        const b = ctx.body as { scope_type: 'company' | 'team'; scope_id: string | null; manager_metadata_visible: boolean; reason?: string }
        if (b.scope_type === 'company' && b.scope_id !== null) throw problems.validation([{ field: 'scope_id', message: msg('api.settings.scope_company_nema_scope') }])
        if (b.scope_type === 'team' && (b.scope_id === null || !(await isActiveTeam(tx, b.scope_id)))) throw problems.validation([{ field: 'scope_id', message: msg('api.settings.tym_neexistuje_nebo_neni') }])
        const key = b.scope_type === 'company' ? MAIL_VISIBILITY_COMPANY : b.scope_id!
        const current = await tx.selectFrom('settings.mail_visibility').selectAll().where('scope_type', '=', b.scope_type).where('scope_key', '=', key).forUpdate().executeTakeFirst()
        if (current) {
          if (ctx.ifMatch === null) throw problems.preconditionRequired()
          requireVersion(ctx.ifMatch, current.version)
          if (current.manager_metadata_visible === b.manager_metadata_visible) return { status: 200, body: toMailVisibility(current), headers: { ETag: etag(current.version) } }
        }
        const version = (current?.version ?? 0) + 1
        const values = { manager_metadata_visible: b.manager_metadata_visible, reason: b.reason ?? null, changed_by: ctx.principal.id, changed_at: new Date(), version }
        const row = await tx
          .insertInto('settings.mail_visibility')
          .values({ scope_type: b.scope_type, scope_key: key, scope_id: b.scope_id, ...values })
          .onConflict((oc) => oc.columns(['scope_type', 'scope_key']).doUpdateSet(values))
          .returningAll()
          .executeTakeFirstOrThrow()
        await ctx.events.write(tx, {
          type: 'settings.mail_visibility_changed',
          aggregateType: 'mail_visibility',
          aggregateId: key,
          aggregateVersion: version,
          actor: { type: 'user', id: ctx.principal.id },
          correlationId: ctx.correlationId,
          data: { scope_type: b.scope_type, scope_id: b.scope_id, manager_metadata_visible: b.manager_metadata_visible },
        })
        await writeAudit(tx, { actorType: 'user', actorId: ctx.principal.id, action: 'settings.mail_visibility_changed', entityType: 'mail_visibility', entityId: key, changedFields: ['manager_metadata_visible'], reason: b.reason ?? null, correlationId: ctx.correlationId })
        return { status: 200, body: toMailVisibility(row), headers: { ETag: etag(version) } }
      },

      async listReasonCodes(ctx) {
        const rows = await selectReasonCodes(ctx.db, ctx.query.list, ctx.query.include_inactive === true)
        return { status: 200, body: { items: rows.map(toReasonCode) } }
      },

      // Čtení číselníků pro každého přihlášeného a integrační klienty mimo /v1/settings (ADR-220).
      async listReasonCodeOptions(ctx) {
        const rows = await selectReasonCodes(ctx.db, ctx.query.list, ctx.query.include_inactive === true)
        return { status: 200, body: { items: rows.map(toReasonCodeOption) } }
      },

      async createReasonCode(ctx) {
        const tx = ctx.db as Tx
        const b = ctx.body
        await checkTranslations(ctx, 'label_translations', b.label_translations)
        const row = await tx
          .insertInto('settings.reason_codes')
          .values({
            list: b.list,
            code: b.code,
            label: b.label,
            label_translations: JSON.stringify(b.label_translations ?? {}),
            active: b.active ?? true,
            order: b.order ?? 0,
            version: 1,
            changed_by: ctx.principal.id,
            changed_at: new Date(),
          })
          .returningAll()
          .executeTakeFirstOrThrow()
          .catch((e) => {
            // Kód je neměnný a nelze ho znovu použít ani po deaktivaci (ADR-47).
            if (e?.code === '23505') throw problems.conflict(msg('api.settings.kod_v_ciselniku_uz'))
            throw e
          })
        await writeAudit(tx, {
          actorType: 'user',
          actorId: ctx.principal.id,
          action: 'settings.reason_code_created',
          entityType: 'reason_code',
          entityId: `${row.list}/${row.code}`,
          changedFields: Object.keys(b),
          correlationId: ctx.correlationId,
        })
        return { status: 201, body: toReasonCode(row), headers: { ETag: etag(1) } }
      },

      async updateReasonCode(ctx) {
        const tx = ctx.db as Tx
        const row = await tx
          .selectFrom('settings.reason_codes')
          .selectAll()
          .where('list', '=', ctx.params.list)
          .where('code', '=', ctx.params.code)
          .forUpdate()
          .executeTakeFirst()
        if (!row) throw problems.notFound()
        requireVersion(ctx.ifMatch, row.version)
        const b = ctx.body
        await checkTranslations(ctx, 'label_translations', b.label_translations)
        const changes: Record<string, unknown> = {}
        if (b.label !== undefined && b.label !== row.label) changes.label = b.label
        if (b.active !== undefined && b.active !== row.active) changes.active = b.active
        if (b.order !== undefined && b.order !== row.order) changes.order = b.order
        if (b.label_translations !== undefined) changes.label_translations = JSON.stringify(b.label_translations)
        const changed = Object.keys(changes)
        if (!changed.length) return { status: 200, body: toReasonCode(row), headers: { ETag: etag(row.version) } }
        const updated = await tx
          .updateTable('settings.reason_codes')
          .set({ ...changes, version: row.version + 1, changed_by: ctx.principal.id, changed_at: new Date() })
          .where('list', '=', row.list)
          .where('code', '=', row.code)
          .returningAll()
          .executeTakeFirstOrThrow()
        await writeAudit(tx, {
          actorType: 'user',
          actorId: ctx.principal.id,
          action: 'settings.reason_code_updated',
          entityType: 'reason_code',
          entityId: `${row.list}/${row.code}`,
          changedFields: changed,
          correlationId: ctx.correlationId,
        })
        return { status: 200, body: toReasonCode(updated), headers: { ETag: etag(updated.version) } }
      },
    },
  }
  // Druhy položek balíčku konfigurace zapisují přes operace modulu (ADR-211).
  module.configKinds = settingsConfigKinds(module.operations)
  return module
}
