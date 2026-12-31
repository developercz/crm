import { readFileSync } from 'node:fs'
import { parse } from 'yaml'
import { Ajv2020, type ValidateFunction, type ErrorObject } from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'
import { msg, type FieldError, type Msg } from './problem.js'
import { readReportCatalog, type ReportCatalog } from './reports.js'

export type Method = 'get' | 'post' | 'put' | 'patch' | 'delete'

export type Parameter = { name: string; in: 'path' | 'query' | 'header'; required: boolean; schema: unknown }

export type Operation = {
  operationId: string
  method: Method
  path: string
  routePath: string
  inbound: boolean
  requiredPermissions: string[]
  anyPermissions: string[] | null
  conditionalPermissions: { permission: string; when: string }[]
  scopeException: boolean
  // Cena operace v tokenech příchozí kvóty z x-quota-cost, výchozí 1 (ADR-163).
  quotaCost: number
  // Operace s povinným auditem odmítnutí (x-audit-denied, ADR-149).
  auditDenied: { action: string; entityType: string; entityParam: string } | null
  parameters: Parameter[]
  bodySchema: unknown | null
  // Tělo je povinné, pokud requestBody neuvádí required false, například volby spuštění reportu (ADR-185).
  bodyRequired: boolean
  // Dokumentované kódy odpovědí, například pro kontrolu 503 module-disabled (ADR-137).
  responses: string[]
  // Zápis vlastních polí (x-custom-fields, ADR-196). Platforma po operaci ověří, že obsluha hodnoty ověřila.
  customFields: { entity: 'account' | 'contact' | 'lead' | 'deal'; mode: 'create' | 'update' } | null
  // Uživatelský zápis entity s validačními pravidly (x-validation-rules, ADR-201). Platforma po operaci ověří, že obsluha pravidla vyhodnotila.
  validationRules: { entity: RecordEntity; operation: 'create' | 'update' | 'transition' } | null
  // Názvy hlaviček odpovědi podle stavového kódu. Klíč idempotence ukládá jen deklarované hlavičky (ADR-142).
  responseHeaders: Record<string, string[]>
  // Operace, kterou smí volat integrační klient (x-integration-access, ADR-215).
  integrationAccess: boolean
}

// Událost odebíratelná odchozím webhookem z x-webhook-events (ADR-217, ADR-219).
// Záznam activity má rozsah podle autora aktivity, erasure_notice je oznámení výmazu pro účastníky výmazu (ADR-232, ADR-236).
export const WEBHOOK_RECORDS = ['account', 'contact', 'lead', 'deal', 'activity', 'erasure_notice'] as const
export type WebhookRecord = (typeof WEBHOOK_RECORDS)[number]
export type WebhookEventSpec = { type: string; version: number; record: WebhookRecord; permission: string }

// Funkční flag z x-feature-catalog (ADR-137). Kill switch modulů v katalogu není, má ho každý registrovaný modul.
// requiresCapability je schopnost, kterou musí dodávat zapnutý modul, aby šel flag zapnout (ADR-155).
export type FeatureCatalogEntry = { key: string; module: string; defaultEnabled: boolean; requiresCapability: string | null }

export type Contract = {
  version: string
  operations: Map<string, Operation>
  permissions: Map<string, { roles: string[]; sensitive: boolean; clientOnly?: boolean }>
  authenticatedOnly: Set<string>
  featureCatalog: FeatureCatalogEntry[]
  // Známé schopnosti modulů z x-feature-catalog, například nákupní ceny z ERP (ADR-155).
  capabilities: string[]
  policyDefault(key: string): unknown
  snapshotPolicies(processType: string): string[]
  policyKeys(): string[]
  // Nejvyšší cena operace v tokenech kvóty (ADR-163). Kapacita bucketu poolu nesmí být menší.
  maxQuotaCost: number
  // Sémantická vrstva reportů z x-report-catalog (ADR-183).
  reportCatalog: ReportCatalog
  // Standardní pole entit pro podmínky pravidel a rozložení z x-record-fields (ADR-200, ADR-202).
  recordFields: RecordFieldCatalog
  // Necitlivá oprávnění operací pro integrace, která lze přiřadit integračnímu klientovi (ADR-215).
  integrationPermissions: string[]
  // Odebíratelné události webhooků podle typu (ADR-217).
  webhookEvents: Map<string, WebhookEventSpec>
  validateBody(operationId: string, body: unknown): FieldError[]
  validateParams(operationId: string, location: 'path' | 'query' | 'header', values: Record<string, unknown>): FieldError[]
  validateSchema(ref: string, value: unknown): FieldError[]
}

const METHODS: Method[] = ['get', 'post', 'put', 'patch', 'delete']
const KNOWN_PERMISSION_KEYS = new Set([
  'x-required-permissions',
  'x-required-permissions-any',
  'x-conditional-permissions',
  'x-scope-exception',
])
const GUARDED_PREFIXES = ['x-required-permissions', 'x-conditional-permissions', 'x-authenticated-only', 'x-scope-exception']

type Doc = Record<string, any>

function resolveRef(doc: Doc, ref: string): any {
  if (!ref.startsWith('#/')) throw new Error(`Nepodporovaný odkaz ${ref}`)
  return ref.slice(2).split('/').reduce((node: any, key) => node?.[key], doc)
}

function toRoutePath(path: string): string {
  return path.replace(/\{([^}]+)\}/g, ':$1')
}

// Chyby validace schématu jako klíče api.schema.<keyword> s parametry z Ajv, aby šly přeložit (ADR-110).
const SCHEMA_KEYWORDS = new Set(['required', 'type', 'enum', 'const', 'format', 'pattern', 'minLength', 'maxLength', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'minItems', 'maxItems', 'uniqueItems', 'additionalProperties', 'minProperties', 'maxProperties', 'multipleOf', 'anyOf', 'oneOf'])

function schemaMessage(e: ErrorObject): Msg {
  if (!SCHEMA_KEYWORDS.has(e.keyword)) return msg('api.schema.invalid')
  const params: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(e.params as Record<string, unknown>)) params[k] = Array.isArray(v) ? v.map(String) : v
  if (e.keyword === 'const') params.allowedValue = String(params.allowedValue)
  return msg(`api.schema.${e.keyword.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)}`, params)
}

export function formatErrors(errors: ErrorObject[] | null | undefined, prefix = ''): FieldError[] {
  return (errors ?? []).map((e) => {
    const missing = e.keyword === 'required' ? `/${(e.params as { missingProperty: string }).missingProperty}` : ''
    const field = (prefix + e.instancePath + missing).replace(/^\//, '').replace(/\//g, '.') || prefix || '(tělo)'
    return { field, message: schemaMessage(e) }
  })
}

// Ověří pravidla vyhodnocení oprávnění z kontraktu (ADR-94). Porušení zastaví start aplikace.
export function checkPermissionRules(doc: Doc): string[] {
  const errors: string[] = []
  const catalog = doc['x-permission-catalog']?.permissions ?? {}
  const allow = new Set<string>(doc['x-permission-rules']?.['x-authenticated-only'] ?? [])
  const seen = new Set<string>()
  for (const [path, item] of Object.entries<Doc>(doc.paths ?? {})) {
    for (const method of METHODS) {
      const op = item[method]
      if (!op) continue
      const id = op.operationId as string
      seen.add(id)
      for (const key of Object.keys(op)) {
        if (GUARDED_PREFIXES.some((p) => key.startsWith(p)) && !KNOWN_PERMISSION_KEYS.has(key)) {
          errors.push(`${id}: neznámé rozšíření oprávnění ${key}`)
        }
      }
      const denied = op['x-audit-denied']
      if (denied !== undefined) {
        const given = (denied && typeof denied === 'object' ? denied : {}) as Doc
        for (const k of ['action', 'entity_type', 'entity_param']) {
          if (typeof given[k] !== 'string' || !given[k]) errors.push(`${id}: x-audit-denied nemá položku ${k}`)
        }
        for (const k of Object.keys(given)) if (!['action', 'entity_type', 'entity_param'].includes(k)) errors.push(`${id}: x-audit-denied má neznámou položku ${k}`)
        const pathParams = [...(item.parameters ?? []), ...(op.parameters ?? [])]
          .map((p: Doc) => (p.$ref ? resolveRef(doc, p.$ref) : p))
          .filter((p: Doc) => p?.in === 'path')
          .map((p: Doc) => p.name)
        if (typeof given.entity_param === 'string' && !pathParams.includes(given.entity_param)) {
          errors.push(`${id}: x-audit-denied odkazuje na neexistující parametr cesty ${given.entity_param}`)
        }
      }
      const inbound = Array.isArray(op.security) && op.security.length === 0
      if (inbound) {
        if (op['x-required-permissions'] !== undefined) errors.push(`${id}: veřejná operace s oprávněními`)
        for (const key of ['x-required-permissions-any', 'x-conditional-permissions', 'x-scope-exception']) {
          if (op[key] !== undefined) errors.push(`${id}: inbound operace s rozšířením ${key}`)
        }
        if (allow.has(id)) errors.push(`${id}: inbound operace v x-authenticated-only`)
        continue
      }
      const required = op['x-required-permissions']
      if (!Array.isArray(required)) {
        errors.push(`${id}: chybí x-required-permissions`)
        continue
      }
      const any = op['x-required-permissions-any']
      if (required.length === 0 && !allow.has(id) && !(Array.isArray(any) && any.length > 0)) {
        errors.push(`${id}: prázdná oprávnění mimo x-authenticated-only`)
      }
      const all = [
        ...required,
        ...(Array.isArray(any) ? any : []),
        ...((op['x-conditional-permissions'] ?? []) as { permission: string }[]).map((c) => c.permission),
      ]
      for (const p of all) if (!(p in catalog)) errors.push(`${id}: oprávnění ${p} není v katalogu`)
    }
  }
  for (const id of allow) if (!seen.has(id)) errors.push(`x-authenticated-only: neznámá operace ${id}`)
  return errors
}

const CUSTOM_ENTITIES = ['account', 'contact', 'lead', 'deal']

export type RecordEntity = 'account' | 'contact' | 'lead' | 'deal'
// Druh odkazovaného záznamu u pole typu ref pro výběr záznamu v editoru pravidel (ADR-209).
export const RECORD_REF_KINDS = ['account', 'contact', 'lead', 'deal', 'stage', 'pipeline', 'legal_entity'] as const
export type RecordRefKind = (typeof RECORD_REF_KINDS)[number]
export type StandardRecordField = { key: string; type: 'string' | 'enum' | 'boolean' | 'ref' | 'user' | 'number' | 'money' | 'date' | 'datetime'; values?: string[]; ref?: RecordRefKind; form: 'edit' | 'create' | 'none'; createRequired: boolean; personal: boolean }
export type RecordFieldCatalog = Record<RecordEntity, StandardRecordField[]>

const RECORD_FIELD_TYPES = ['string', 'enum', 'boolean', 'ref', 'user', 'number', 'money', 'date', 'datetime']
const RULE_OPERATIONS = ['create', 'update', 'transition']

// Standardní pole entit z x-record-fields (ADR-200, ADR-202). Neplatná položka zastaví start aplikace.
export function readRecordFields(doc: Doc): RecordFieldCatalog {
  const root = doc['x-record-fields']?.entities
  if (!root || typeof root !== 'object') throw new Error('Kontrakt nemá x-record-fields.entities')
  const out = {} as RecordFieldCatalog
  for (const entity of CUSTOM_ENTITIES as RecordEntity[]) {
    const fields = root[entity]?.fields
    if (!fields || typeof fields !== 'object') throw new Error(`x-record-fields: chybí entita ${entity}`)
    out[entity] = Object.entries<Doc>(fields).map(([key, f]) => {
      if (!/^[a-z][a-z0-9_]{0,59}$/.test(key)) throw new Error(`x-record-fields.${entity}: neplatný klíč ${key}`)
      for (const k of Object.keys(f)) if (!['type', 'values', 'ref', 'form', 'create_required', 'personal'].includes(k)) throw new Error(`x-record-fields.${entity}.${key}: neznámá položka ${k}`)
      if (!RECORD_FIELD_TYPES.includes(f.type)) throw new Error(`x-record-fields.${entity}.${key}: neznámý typ ${String(f.type)}`)
      if ((f.type === 'enum') !== Array.isArray(f.values)) throw new Error(`x-record-fields.${entity}.${key}: values jen a vždy u enum`)
      if ((f.type === 'ref') !== (f.ref !== undefined)) throw new Error(`x-record-fields.${entity}.${key}: ref jen a vždy u typu ref`)
      if (f.ref !== undefined && !(RECORD_REF_KINDS as readonly string[]).includes(f.ref)) throw new Error(`x-record-fields.${entity}.${key}: neznámý druh odkazu ${String(f.ref)}`)
      if (!['edit', 'create', 'none'].includes(f.form)) throw new Error(`x-record-fields.${entity}.${key}: neznámý form ${String(f.form)}`)
      if (f.create_required && f.form === 'none') throw new Error(`x-record-fields.${entity}.${key}: povinné při založení musí jít zadat`)
      // Příznak osobního údaje je povinný, nové pole nesmí vzniknout bez rozhodnutí (ADR-281).
      if (typeof f.personal !== 'boolean') throw new Error(`x-record-fields.${entity}.${key}: chybí příznak personal`)
      return { key, type: f.type, ...(f.values ? { values: f.values.map(String) } : {}), ...(f.ref ? { ref: f.ref as RecordRefKind } : {}), form: f.form, createRequired: f.create_required === true, personal: f.personal }
    })
  }
  for (const k of Object.keys(root)) if (!CUSTOM_ENTITIES.includes(k)) throw new Error(`x-record-fields: neznámá entita ${k}`)
  return out
}

// Ověří rozšíření x-validation-rules (ADR-201). Každá operace se zápisem custom musí pravidla vyhodnotit pro tutéž entitu
// a operaci, rozšíření nesmí mít neznámou položku ani hodnotu a transition patří jen leadu a obchodu. Porušení zastaví start.
export function checkValidationRuleOps(doc: Doc): string[] {
  const errors: string[] = []
  for (const item of Object.values<Doc>(doc.paths ?? {})) {
    for (const method of METHODS) {
      const op = item[method]
      if (!op) continue
      const id = op.operationId as string
      for (const key of Object.keys(op)) if (key.startsWith('x-validation') && key !== 'x-validation-rules') errors.push(`${id}: neznámé rozšíření ${key}`)
      const ext = op['x-validation-rules'] as Doc | undefined
      const custom = op['x-custom-fields'] as Doc | undefined
      if (ext === undefined) {
        if (custom) errors.push(`${id}: zápis custom bez x-validation-rules`)
        continue
      }
      if (method === 'get') errors.push(`${id}: x-validation-rules u čtení`)
      const given = (ext && typeof ext === 'object' ? ext : {}) as Doc
      for (const k of Object.keys(given)) if (!['entity', 'operation'].includes(k)) errors.push(`${id}: x-validation-rules má neznámou položku ${k}`)
      if (!CUSTOM_ENTITIES.includes(given.entity)) errors.push(`${id}: x-validation-rules má neznámou entitu ${String(given.entity)}`)
      if (!RULE_OPERATIONS.includes(given.operation)) errors.push(`${id}: x-validation-rules má neznámou operaci ${String(given.operation)}`)
      if (given.operation === 'transition' && !['lead', 'deal'].includes(given.entity)) errors.push(`${id}: transition jen u leadu a obchodu`)
      if (custom && (custom.entity !== given.entity || custom.mode !== given.operation)) errors.push(`${id}: x-validation-rules neodpovídá x-custom-fields`)
    }
  }
  return errors
}

// Ověří rozšíření x-custom-fields (ADR-196). Operace s vlastností custom v těle musí rozšíření mít a rozšíření smí mít jen
// operace s custom v těle, jinak by API mohlo uložit hodnoty bez ověření podle metadat. Porušení zastaví start aplikace.
export function checkCustomFieldRules(doc: Doc): string[] {
  const errors: string[] = []
  for (const item of Object.values<Doc>(doc.paths ?? {})) {
    for (const method of METHODS) {
      const op = item[method]
      if (!op) continue
      const id = op.operationId as string
      for (const key of Object.keys(op)) if (key.startsWith('x-custom') && key !== 'x-custom-fields') errors.push(`${id}: neznámé rozšíření ${key}`)
      let body = op.requestBody?.content?.['application/json']?.schema
      if (body?.$ref) body = resolveRef(doc, body.$ref)
      const hasCustom = !!body?.properties?.custom
      const ext = op['x-custom-fields']
      if (ext === undefined) {
        if (hasCustom) errors.push(`${id}: tělo má custom bez x-custom-fields`)
        continue
      }
      if (!hasCustom) errors.push(`${id}: x-custom-fields bez custom v těle`)
      const given = (ext && typeof ext === 'object' ? ext : {}) as Doc
      for (const k of Object.keys(given)) if (!['entity', 'mode'].includes(k)) errors.push(`${id}: x-custom-fields má neznámou položku ${k}`)
      if (!CUSTOM_ENTITIES.includes(given.entity)) errors.push(`${id}: x-custom-fields má neznámou entitu ${String(given.entity)}`)
      if (!['create', 'update'].includes(given.mode)) errors.push(`${id}: x-custom-fields má neznámý režim ${String(given.mode)}`)
      const ref = body?.properties?.custom?.$ref
      if (hasCustom && ref !== '#/components/schemas/CustomValuesInput') errors.push(`${id}: custom v těle musí být CustomValuesInput`)
    }
  }
  return errors
}

// Politiky kapacity bucketů poolů příchozí kvóty (ADR-163) a bucketu integračního klienta (ADR-216).
export const QUOTA_BURST_POLICIES = ['api_quota_realtime_burst', 'api_quota_bulk_burst', 'integration_quota_burst'] as const

// Cesty, pod kterými operace pro integrace nikdy nejsou (ADR-215): nastavení, soukromí, audit, import, reporty a texty UI.
export const INTEGRATION_FORBIDDEN_PREFIXES = ['/v1/settings', '/v1/privacy', '/v1/audit', '/v1/import', '/v1/reports', '/v1/dashboards', '/v1/i18n']

// Ověří rozšíření x-integration-access (ADR-215). Porušení zastaví start aplikace, protože by integračnímu klientovi
// otevřelo operaci, kterou mít nesmí. Vrací chyby a necitlivá oprávnění, která lze klientovi přiřadit.
export function checkIntegrationRules(doc: Doc): { errors: string[]; permissions: string[] } {
  const errors: string[] = []
  const catalog = (doc['x-permission-catalog']?.permissions ?? {}) as Record<string, { sensitive?: boolean }>
  const sensitive = (p: string) => catalog[p]?.sensitive === true
  const assignable = new Set<string>()
  for (const [path, item] of Object.entries<Doc>(doc.paths ?? {})) {
    for (const method of METHODS) {
      const op = item[method]
      if (!op) continue
      const id = op.operationId as string
      for (const key of Object.keys(op)) if (key.startsWith('x-integration') && key !== 'x-integration-access') errors.push(`${id}: neznámé rozšíření ${key}`)
      const ext = op['x-integration-access']
      if (ext === undefined) continue
      if (ext !== true) {
        errors.push(`${id}: x-integration-access smí mít jen hodnotu true`)
        continue
      }
      if (Array.isArray(op.security) && op.security.length === 0) errors.push(`${id}: inbound operace pro integrace`)
      if (op['x-audit-denied'] !== undefined) errors.push(`${id}: operace pro integrace s x-audit-denied`)
      if (INTEGRATION_FORBIDDEN_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`))) errors.push(`${id}: operace pro integrace pod zakázanou cestou ${path}`)
      const required: string[] = Array.isArray(op['x-required-permissions']) ? op['x-required-permissions'] : []
      const any: string[] = Array.isArray(op['x-required-permissions-any']) ? op['x-required-permissions-any'] : []
      for (const p of required) {
        if (sensitive(p)) errors.push(`${id}: operace pro integrace vyžaduje citlivé oprávnění ${p}`)
        else assignable.add(p)
      }
      if (any.length) {
        const plain = any.filter((p) => !sensitive(p))
        if (!plain.length) errors.push(`${id}: x-required-permissions-any nejde splnit necitlivým oprávněním`)
        for (const p of plain) assignable.add(p)
      }
    }
  }
  return { errors, permissions: [...assignable].sort() }
}

// Položky katalogu oprávnění (ADR-56, ADR-252). Neznámá vlastnost zastaví start. Oprávnění s x-client-only true dostává jen
// integrační klient z registru: nemá výchozí roli, není citlivé (klientovi jde přiřadit jen necitlivé, ADR-215) a každá
// operace, která ho vyžaduje, má x-integration-access, jinak by ji nemohl splnit nikdo.
export const PERMISSION_KEYS = ['description', 'roles', 'sensitive', 'x-client-only'] as const
export function checkPermissionCatalog(doc: Doc): string[] {
  const errors: string[] = []
  const catalog = (doc['x-permission-catalog']?.permissions ?? {}) as Record<string, Doc>
  const clientOnly = new Set<string>()
  for (const [name, v] of Object.entries(catalog)) {
    for (const k of Object.keys(v ?? {})) if (!(PERMISSION_KEYS as readonly string[]).includes(k)) errors.push(`${name}: neznámá vlastnost ${k}`)
    const flag = v?.['x-client-only']
    if (flag === undefined) continue
    if (flag !== true) {
      errors.push(`${name}: x-client-only smí mít jen hodnotu true`)
      continue
    }
    clientOnly.add(name)
    if ((v.roles ?? []).length) errors.push(`${name}: oprávnění jen pro klienty nesmí mít výchozí role`)
    if (v.sensitive === true) errors.push(`${name}: oprávnění jen pro klienty nesmí být citlivé`)
  }
  for (const item of Object.values<Doc>(doc.paths ?? {})) {
    for (const method of METHODS) {
      const op = item[method]
      if (!op) continue
      const needed = [...(op['x-required-permissions'] ?? []), ...(op['x-required-permissions-any'] ?? [])] as string[]
      for (const p of needed) if (clientOnly.has(p) && op['x-integration-access'] !== true) errors.push(`${op.operationId}: oprávnění jen pro klienty ${p} bez x-integration-access`)
    }
  }
  return errors
}

// Katalog odebíratelných událostí x-webhook-events (ADR-217). Neplatná položka zastaví start.
export function readWebhookEvents(doc: Doc): Map<string, WebhookEventSpec> {
  const events = doc['x-webhook-events']?.events ?? {}
  const catalog = doc['x-permission-catalog']?.permissions ?? {}
  const out = new Map<string, WebhookEventSpec>()
  for (const [type, e] of Object.entries<Doc>(events)) {
    if (!/^[a-z_]+\.[a-z_]+$/.test(type)) throw new Error(`x-webhook-events: neplatný typ ${type}`)
    for (const k of Object.keys(e ?? {})) if (!['version', 'record', 'permission'].includes(k)) throw new Error(`x-webhook-events.${type}: neznámá položka ${k}`)
    if (!Number.isInteger(e.version) || e.version < 1) throw new Error(`x-webhook-events.${type}: neplatná verze`)
    if (!(WEBHOOK_RECORDS as readonly string[]).includes(e.record)) throw new Error(`x-webhook-events.${type}: neznámý záznam ${String(e.record)}`)
    // Oznámení výmazu nesou jen události výmazu a jen s oprávněním účastníka, protože se doručují bez rozsahu dat (ADR-232).
    if ((e.record === 'erasure_notice') !== type.startsWith('privacy.erasure_') || (e.record === 'erasure_notice') !== (e.permission === 'crm:privacy:participate')) {
      throw new Error(`x-webhook-events.${type}: oznámení výmazu jen pro události výmazu s oprávněním crm:privacy:participate`)
    }
    if (!(e.permission in catalog) || catalog[e.permission].sensitive === true) throw new Error(`x-webhook-events.${type}: oprávnění ${String(e.permission)} chybí v katalogu nebo je citlivé`)
    out.set(type, { type, version: e.version, record: e.record, permission: e.permission })
  }
  return out
}

// Ověří ceny operací v x-quota-cost (ADR-163). Cena je kladné celé číslo a inbound operace ji nemá, protože se nekvótuje.
// Cena nesmí být vyšší než nejmenší povolená kapacita bucketu (minimum politik kapacity), jinak by operace při platné
// hodnotě politiky nikdy neprošla. Porušení zastaví start aplikace stejně jako neznámé rozšíření oprávnění (ADR-94).
export function checkQuotaRules(doc: Doc): string[] {
  const errors: string[] = []
  const policies = doc.components?.schemas?.PolicySet?.properties ?? {}
  const minima: number[] = []
  for (const key of QUOTA_BURST_POLICIES) {
    const p = policies[key]
    if (!p || !Number.isInteger(p.minimum)) errors.push(`politika ${key} chybí nebo nemá celočíselné minimum`)
    else minima.push(p.minimum)
  }
  const ceiling = minima.length ? Math.min(...minima) : 0
  for (const item of Object.values<Doc>(doc.paths ?? {})) {
    for (const method of METHODS) {
      const op = item[method]
      if (!op) continue
      const id = op.operationId as string
      for (const key of Object.keys(op)) if (key.startsWith('x-quota') && key !== 'x-quota-cost') errors.push(`${id}: neznámé rozšíření kvóty ${key}`)
      const cost = op['x-quota-cost']
      if (cost === undefined) continue
      if (Array.isArray(op.security) && op.security.length === 0) errors.push(`${id}: inbound operace s x-quota-cost`)
      if (!Number.isInteger(cost) || cost < 1) errors.push(`${id}: x-quota-cost musí být kladné celé číslo`)
      else if (cost > ceiling) errors.push(`${id}: x-quota-cost ${cost} je vyšší než nejmenší povolená kapacita bucketu ${ceiling}`)
    }
  }
  return errors
}

// Kopie schématu, ve které required nevyžaduje vlastnosti s readOnly.
function forRequest<T>(schema: T): T {
  if (Array.isArray(schema)) return schema.map(forRequest) as T
  if (!schema || typeof schema !== 'object') return schema
  const out: Doc = Object.fromEntries(Object.entries(schema).map(([k, v]) => [k, forRequest(v)]))
  if (Array.isArray(out.required) && out.properties && typeof out.properties === 'object') {
    out.required = out.required.filter((k: string) => out.properties[k]?.readOnly !== true)
  }
  return out as T
}

// Katalog funkčních flagů. Položka bez klíče, modulu nebo logické výchozí hodnoty zastaví start,
// protože flag bez výchozí hodnoty by nešlo vyhodnotit.
function readFeatureCatalog(doc: Doc): FeatureCatalogEntry[] {
  const flags = doc['x-feature-catalog']?.flags ?? []
  if (!Array.isArray(flags)) throw new Error('x-feature-catalog.flags musí být seznam')
  return flags.map((f: Doc, i: number) => {
    if (typeof f?.key !== 'string' || !/^[a-z][a-z0-9_]*$/.test(f.key)) throw new Error(`x-feature-catalog: položka ${i} nemá platný klíč`)
    if (typeof f.module !== 'string' || !f.module) throw new Error(`x-feature-catalog: flag ${f.key} nemá modul`)
    if (typeof f['x-default'] !== 'boolean') throw new Error(`x-feature-catalog: flag ${f.key} nemá logickou výchozí hodnotu x-default`)
    const requires = f['x-requires-capability']
    if (requires !== undefined && typeof requires !== 'string') throw new Error(`x-feature-catalog: flag ${f.key} má neplatné x-requires-capability`)
    return { key: f.key, module: f.module, defaultEnabled: f['x-default'], requiresCapability: requires ?? null }
  })
}

// Známé schopnosti modulů. Modul smí deklarovat jen známou schopnost a flag smí vyžadovat jen známou (ADR-155).
function readCapabilities(doc: Doc): string[] {
  const caps = doc['x-feature-catalog']?.capabilities ?? []
  if (!Array.isArray(caps)) throw new Error('x-feature-catalog.capabilities musí být seznam')
  return caps.map((c: Doc, i: number) => {
    if (typeof c?.key !== 'string' || !/^[a-z][a-z0-9_]*$/.test(c.key)) throw new Error(`x-feature-catalog: schopnost ${i} nemá platný klíč`)
    return c.key
  })
}

export function loadContract(path: string): Contract {
  const doc = parse(readFileSync(path, 'utf8')) as Doc
  const ruleErrors = checkPermissionRules(doc)
  if (ruleErrors.length) throw new Error(`Kontrakt porušuje pravidla oprávnění (ADR-94):\n${ruleErrors.join('\n')}`)
  const quotaErrors = checkQuotaRules(doc)
  if (quotaErrors.length) throw new Error(`Kontrakt porušuje pravidla kvót (ADR-163):\n${quotaErrors.join('\n')}`)
  const customErrors = checkCustomFieldRules(doc)
  if (customErrors.length) throw new Error(`Kontrakt porušuje pravidla vlastních polí (ADR-196):\n${customErrors.join('\n')}`)
  const ruleOpErrors = checkValidationRuleOps(doc)
  if (ruleOpErrors.length) throw new Error(`Kontrakt porušuje pravidla validačních pravidel (ADR-201):\n${ruleOpErrors.join('\n')}`)
  const recordFields = readRecordFields(doc)
  const catalogErrors = checkPermissionCatalog(doc)
  if (catalogErrors.length) throw new Error(`Kontrakt porušuje pravidla katalogu oprávnění (ADR-252):\n${catalogErrors.join('\n')}`)
  const integration = checkIntegrationRules(doc)
  if (integration.errors.length) throw new Error(`Kontrakt porušuje pravidla operací pro integrace (ADR-215):\n${integration.errors.join('\n')}`)
  const webhookEvents = readWebhookEvents(doc)

  // Schémata komponent jako jeden dokument JSON Schema 2020-12, odkazy přesměrované do $defs.
  const defs = JSON.parse(
    JSON.stringify(doc.components.schemas).replaceAll('#/components/schemas/', 'contract#/$defs/'),
  )
  const makeAjv = (coerce: boolean, schemas: unknown = defs) => {
    // Výchozí hodnoty se doplňují jen do parametrů. Do těla ne, aby PATCH nepřepsal neuvedená pole (ADR-74).
    const ajv = new Ajv2020({
      strict: false,
      allErrors: true,
      coerceTypes: coerce ? 'array' : false,
      useDefaults: coerce,
    })
    addFormats.default(ajv)
    ajv.addSchema({ $id: 'contract', $defs: schemas })
    return ajv
  }
  // V těle požadavku se pole jen pro čtení nevyžadují, required u nich platí jen pro odpovědi (OpenAPI 3.1).
  const bodyAjv = makeAjv(false, forRequest(defs))
  const paramAjv = makeAjv(true)
  const rewrite = (schema: unknown) =>
    JSON.parse(JSON.stringify(schema).replaceAll('#/components/schemas/', 'contract#/$defs/'))

  const operations = new Map<string, Operation>()
  const bodyValidators = new Map<string, ValidateFunction>()
  const paramValidators = new Map<string, ValidateFunction>()

  for (const [path, item] of Object.entries<Doc>(doc.paths)) {
    const common: Doc[] = item.parameters ?? []
    for (const method of METHODS) {
      const op = item[method]
      if (!op) continue
      const params: Parameter[] = [...common, ...(op.parameters ?? [])].map((p: Doc) => {
        const resolved = p.$ref ? resolveRef(doc, p.$ref) : p
        return { name: resolved.name, in: resolved.in, required: !!resolved.required, schema: resolved.schema }
      })
      const bodySchema = op.requestBody?.content?.['application/json']?.schema ?? null
      const operation: Operation = {
        operationId: op.operationId,
        method,
        path,
        routePath: toRoutePath(path),
        inbound: Array.isArray(op.security) && op.security.length === 0,
        requiredPermissions: op['x-required-permissions'] ?? [],
        anyPermissions: op['x-required-permissions-any'] ?? null,
        conditionalPermissions: op['x-conditional-permissions'] ?? [],
        scopeException: op['x-scope-exception'] !== undefined,
        quotaCost: op['x-quota-cost'] ?? 1,
        auditDenied: op['x-audit-denied']
          ? { action: op['x-audit-denied'].action, entityType: op['x-audit-denied'].entity_type, entityParam: op['x-audit-denied'].entity_param }
          : null,
        parameters: params,
        bodySchema,
        bodyRequired: op.requestBody?.required !== false,
        responses: Object.keys(op.responses ?? {}),
        customFields: op['x-custom-fields'] ? { entity: op['x-custom-fields'].entity, mode: op['x-custom-fields'].mode } : null,
        validationRules: op['x-validation-rules'] ? { entity: op['x-validation-rules'].entity, operation: op['x-validation-rules'].operation } : null,
        integrationAccess: op['x-integration-access'] === true,
        responseHeaders: Object.fromEntries(
          Object.entries<Doc>(op.responses ?? {}).map(([code, r]) => [code, Object.keys((r.$ref ? resolveRef(doc, r.$ref) : r).headers ?? {})]),
        ),
      }
      operations.set(operation.operationId, operation)
      if (bodySchema) bodyValidators.set(operation.operationId, bodyAjv.compile(forRequest(rewrite(bodySchema))))
      // Hlavičky se ověřují schématem stejně jako cesta a dotaz. Povinnost hlavičky hlásí aplikace vlastním textem.
      for (const loc of ['path', 'query', 'header'] as const) {
        const ps = params.filter((p) => p.in === loc)
        paramValidators.set(
          `${operation.operationId}:${loc}`,
          paramAjv.compile({
            type: 'object',
            properties: Object.fromEntries(ps.map((p) => [p.name, rewrite(p.schema)])),
            required: loc === 'header' ? [] : ps.filter((p) => p.required).map((p) => p.name),
          }),
        )
      }
    }
  }

  const permissions = new Map<string, { roles: string[]; sensitive: boolean; clientOnly?: boolean }>()
  for (const [name, v] of Object.entries<Doc>(doc['x-permission-catalog'].permissions)) {
    // Příznak jen pro integrační klienty nesou jen oprávnění s x-client-only (ADR-252).
    permissions.set(name, { roles: v.roles ?? [], sensitive: v.sensitive === true, ...(v['x-client-only'] === true ? { clientOnly: true } : {}) })
  }
  const schemaValidators = new Map<string, ValidateFunction>()
  const featureCatalog = readFeatureCatalog(doc)
  const reportCatalog = readReportCatalog(doc, new Set(permissions.keys()))
  const capabilities = readCapabilities(doc)

  return {
    version: doc.info.version,
    operations,
    maxQuotaCost: Math.max(1, ...[...operations.values()].filter((o) => !o.inbound).map((o) => o.quotaCost)),
    permissions,
    authenticatedOnly: new Set(doc['x-permission-rules']?.['x-authenticated-only'] ?? []),
    featureCatalog,
    capabilities,
    reportCatalog,
    recordFields,
    integrationPermissions: integration.permissions,
    webhookEvents,
    // Politiky zachycené v policy_snapshot podprocesu daného typu (x-policy-evaluation, ADR-74).
    snapshotPolicies(processType) {
      return Object.entries<Doc>(doc.components.schemas.PolicySet?.properties ?? {})
        .filter(([, p]) => p['x-policy-evaluation']?.mode === 'snapshot' && p['x-policy-evaluation'].process_types?.includes(processType))
        .map(([k]) => k)
    },
    policyKeys() {
      return Object.keys(doc.components.schemas.PolicySet?.properties ?? {})
    },
    policyDefault(key) {
      const p = doc.components.schemas.PolicySet?.properties?.[key]
      if (!p || !('x-default' in p)) throw new Error(`Politika ${key} není v kontraktu`)
      return p['x-default']
    },
    validateBody(operationId, body) {
      const v = bodyValidators.get(operationId)
      if (!v) return []
      return v(body) ? [] : formatErrors(v.errors)
    },
    validateParams(operationId, location, values) {
      const v = paramValidators.get(`${operationId}:${location}`)
      if (!v) return []
      return v(values) ? [] : formatErrors(v.errors)
    },
    validateSchema(ref, value) {
      let v = schemaValidators.get(ref)
      if (!v) {
        v = bodyAjv.compile({ $ref: `contract#/$defs/${ref}` })
        schemaValidators.set(ref, v)
      }
      return v(value) ? [] : formatErrors(v.errors)
    },
  }
}
