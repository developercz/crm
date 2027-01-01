import { readFileSync } from 'node:fs'
import { parse } from 'yaml'
import { Ajv2020, type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'
import { msg, type FieldError, type Msg } from './problem.js'

// Kontrakt Marketingu je jediný zdroj tras, validace a oprávnění (ADR-222, ADR-240). Porušení pravidel zastaví start.

export type Method = 'get' | 'head' | 'post' | 'put' | 'patch' | 'delete' | 'options'
export const PROCESSES = ['api', 'public', 'inbound'] as const
export type RouteProcess = (typeof PROCESSES)[number]
// Proces worker nemá trasy, zpracovává frontu a úlohy.
export type ProcessRole = RouteProcess | 'worker'
export const PROCESS_ROLES: readonly ProcessRole[] = [...PROCESSES, 'worker']

export type Parameter = { name: string; in: 'path' | 'query' | 'header'; required: boolean }

export type Operation = {
  operationId: string
  method: Method
  path: string
  routePath: string
  process: RouteProcess
  requiredPermissions: string[]
  inboundSource: 'crm' | 'provider' | null
  publicCors: 'form' | null
  publicFormat: 'json' | 'html' | 'text' | 'auto'
  parameters: Parameter[]
  // Typy obsahu těla požadavku podle kontraktu, prázdné bez těla.
  bodyTypes: string[]
  bodyRequired: boolean
  responses: string[]
}

export type PermissionSpec = { roles: string[]; sensitive: boolean }

export type Contract = {
  version: string
  operations: Map<string, Operation>
  roles: string[]
  permissions: Map<string, PermissionSpec>
  authenticatedOnly: Set<string>
  policyDefaults: Record<string, unknown>
  validateBody(operationId: string, contentType: string, body: unknown): FieldError[]
  validateParams(operationId: string, location: 'path' | 'query' | 'header', values: Record<string, unknown>): FieldError[]
  validatePolicies(values: Record<string, unknown>): FieldError[]
}

// HEAD jen výslovně v kontraktu, automatické trasy HEAD aplikace nevytváří (exposeHeadRoutes false). Přesměrování měření
// ji potřebuje kvůli skenerům, které odkaz ověřují bez stažení (ADR-294).
const METHODS: Method[] = ['get', 'head', 'post', 'put', 'patch', 'delete', 'options']
// Rozšíření operace, která vrstva kontraktu zná. Jiné x-* na operaci zastaví start, aby neznámé pravidlo nebylo tiše ignorováno.
const KNOWN_OP_EXTENSIONS = new Set(['x-process', 'x-required-permissions', 'x-inbound-source', 'x-public-cors', 'x-public-format'])
const BODY_TYPES = new Set(['application/json', 'application/x-www-form-urlencoded', 'multipart/form-data'])

type Doc = Record<string, any>

function resolveRef(doc: Doc, ref: string): any {
  if (!ref.startsWith('#/')) throw new Error(`Nepodporovaný odkaz ${ref}`)
  return ref
    .slice(2)
    .split('/')
    .reduce((node: any, key) => node?.[key.replaceAll('~1', '/').replaceAll('~0', '~')], doc)
}

const toRoutePath = (path: string) => path.replace(/\{([^}]+)\}/g, ':$1')

// Chyby validace jako klíče api.schema.<keyword> s parametry z Ajv (ADR-110).
const SCHEMA_KEYWORDS = new Set(['required', 'type', 'enum', 'const', 'format', 'pattern', 'minLength', 'maxLength', 'minimum', 'maximum', 'minItems', 'maxItems', 'uniqueItems', 'additionalProperties', 'minProperties', 'maxProperties', 'oneOf', 'anyOf'])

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

// Pravidla kontraktu Marketingu (ADR-94, ADR-240). Vrací seznam porušení, prázdný seznam znamená platný kontrakt.
export function checkContractRules(doc: Doc): string[] {
  const errors: string[] = []
  const catalog = doc['x-permission-catalog']
  const roles: string[] = Array.isArray(catalog?.roles) ? catalog.roles : []
  if (!roles.length) errors.push('x-permission-catalog nemá roles')
  const permissions: Doc = catalog?.permissions ?? {}
  for (const [name, spec] of Object.entries<Doc>(permissions)) {
    if (!/^mk:[a-z_]+:[a-z_]+$/.test(name)) errors.push(`oprávnění ${name} nemá tvar mk:<oblast>:<akce>`)
    if (typeof spec?.sensitive !== 'boolean') errors.push(`oprávnění ${name} nemá sensitive`)
    for (const r of spec?.roles ?? []) if (!roles.includes(r)) errors.push(`oprávnění ${name} má neznámou roli ${r}`)
  }
  const allow = new Set<string>(doc['x-permission-rules']?.['x-authenticated-only'] ?? [])
  const seen = new Set<string>()
  const globalSecure = Array.isArray(doc.security) && doc.security.length > 0
  for (const [path, item] of Object.entries<Doc>(doc.paths ?? {})) {
    for (const method of METHODS) {
      const op = item[method]
      if (!op) continue
      const id = op.operationId as string
      if (!id) {
        errors.push(`${method.toUpperCase()} ${path}: chybí operationId`)
        continue
      }
      if (seen.has(id)) errors.push(`${id}: duplicitní operationId`)
      seen.add(id)
      for (const key of Object.keys(op)) if (key.startsWith('x-') && !KNOWN_OP_EXTENSIONS.has(key)) errors.push(`${id}: neznámé rozšíření ${key}`)
      const proc = op['x-process']
      if (!PROCESSES.includes(proc)) {
        errors.push(`${id}: x-process musí být ${PROCESSES.join(', ')}`)
        continue
      }
      const open = Array.isArray(op.security) && op.security.length === 0
      if (proc === 'api') {
        if (open || !globalSecure) errors.push(`${id}: operace procesu api musí vyžadovat přihlášení`)
        const required = op['x-required-permissions']
        if (!Array.isArray(required)) errors.push(`${id}: chybí x-required-permissions`)
        else {
          if (required.length === 0 && !allow.has(id)) errors.push(`${id}: prázdná oprávnění mimo x-authenticated-only`)
          for (const p of required) if (!(p in permissions)) errors.push(`${id}: oprávnění ${p} není v katalogu`)
        }
        for (const k of ['x-inbound-source', 'x-public-cors', 'x-public-format']) if (op[k] !== undefined) errors.push(`${id}: operace api s ${k}`)
      } else {
        if (!open) errors.push(`${id}: operace procesu ${proc} musí mít security prázdné`)
        if (op['x-required-permissions'] !== undefined) errors.push(`${id}: veřejná operace s oprávněními`)
        if (allow.has(id)) errors.push(`${id}: veřejná operace v x-authenticated-only`)
        if (proc === 'inbound') {
          if (!['crm', 'provider'].includes(op['x-inbound-source'])) errors.push(`${id}: inbound operace bez platného x-inbound-source`)
          if (method !== 'post') errors.push(`${id}: inbound operace musí být POST`)
          for (const k of ['x-public-cors', 'x-public-format']) if (op[k] !== undefined) errors.push(`${id}: inbound operace s ${k}`)
        } else {
          if (op['x-inbound-source'] !== undefined) errors.push(`${id}: veřejná operace s x-inbound-source`)
          if (op['x-public-cors'] !== undefined && op['x-public-cors'] !== 'form') errors.push(`${id}: neznámá hodnota x-public-cors`)
          if (op['x-public-format'] !== undefined && !['json', 'html', 'text', 'auto'].includes(op['x-public-format'])) errors.push(`${id}: neznámá hodnota x-public-format`)
          if (method === 'options' && op['x-public-cors'] !== 'form') errors.push(`${id}: OPTIONS jen pro CORS formulářů`)
          if (method === 'head' && !item.get) errors.push(`${id}: HEAD jen u cesty s GET`)
        }
      }
      if (method === 'options' && proc !== 'public') errors.push(`${id}: OPTIONS jen na veřejném hostu`)
      if (method === 'head' && proc !== 'public') errors.push(`${id}: HEAD jen na veřejném hostu`)
      // text/plain jen u příjmu webhooků, Amazon SNS posílá JSON s tímto typem (ADR-275). Tělo čte až ověřovač podpisu.
      for (const ct of Object.keys(op.requestBody?.content ?? {})) if (!BODY_TYPES.has(ct) && !(proc === 'inbound' && ct === 'text/plain')) errors.push(`${id}: nepodporovaný typ těla ${ct}`)
    }
  }
  for (const id of allow) if (!seen.has(id)) errors.push(`x-authenticated-only: neznámá operace ${id}`)
  return errors
}

// Discriminator s mapping je v kontraktu kvůli OpenAPI (bez mapping by hodnotou byl název schématu), Ajv mapping
// nepodporuje a odvodí ho z const ve větvích. Mapping se proto ověří proti const každé větve a pro Ajv odebere. Rozpor
// zastaví start (ADR-258).
export function checkDiscriminators(doc: Doc): string[] {
  const errors: string[] = []
  const walk = (node: any, path: string) => {
    if (Array.isArray(node)) return node.forEach((n, i) => walk(n, `${path}/${i}`))
    if (!node || typeof node !== 'object') return
    const d = node.discriminator
    if (d) {
      const branches: string[] = (node.oneOf ?? []).map((b: Doc) => b.$ref)
      const mapping: Record<string, string> = d.mapping ?? {}
      if (!d.mapping) errors.push(`${path}: discriminator bez mapping`)
      for (const [value, ref] of Object.entries(mapping)) {
        if (!branches.includes(ref)) errors.push(`${path}: mapping ${value} nevede na větev oneOf`)
        else if (resolveRef(doc, ref)?.properties?.[d.propertyName]?.const !== value) errors.push(`${path}: mapping ${value} neodpovídá const větve ${ref}`)
      }
      if (branches.length !== Object.keys(mapping).length) errors.push(`${path}: mapping nepokrývá všechny větve`)
    }
    for (const [k, v] of Object.entries(node)) if (k !== 'discriminator') walk(v, `${path}/${k}`)
  }
  walk(doc.components?.schemas ?? {}, '#/components/schemas')
  walk(doc.paths ?? {}, '#/paths')
  return errors
}

function stripMappings(doc: Doc, node: any): any {
  if (Array.isArray(node)) return node.map((n) => stripMappings(doc, n))
  if (!node || typeof node !== 'object') return node
  const out: Doc = {}
  for (const [k, v] of Object.entries(node)) out[k] = k === 'discriminator' ? { propertyName: (v as Doc).propertyName } : stripMappings(doc, v)
  return out
}

// Required u polí jen pro čtení platí jen pro odpovědi (OpenAPI 3.1), v těle požadavku se nevyžadují.
function forRequest(node: any): any {
  if (Array.isArray(node)) return node.map(forRequest)
  if (!node || typeof node !== 'object') return node
  const out: Doc = {}
  for (const [k, v] of Object.entries(node)) out[k] = forRequest(v)
  if (out.properties && Array.isArray(out.required)) {
    out.required = out.required.filter((r: string) => !(out.properties[r] && out.properties[r].readOnly))
  }
  return out
}

export function loadContract(path: string): Contract {
  return contractFromDoc(parse(readFileSync(path, 'utf8')) as Doc)
}

export function contractFromDoc(doc: Doc): Contract {
  const ruleErrors = [...checkContractRules(doc), ...checkDiscriminators(doc)]
  if (ruleErrors.length) throw new Error(`Kontrakt Marketingu porušuje pravidla (ADR-94, ADR-240):\n${ruleErrors.join('\n')}`)

  const rewrite = (schema: unknown) => JSON.parse(JSON.stringify(stripMappings(doc, schema)).replaceAll('#/components/schemas/', 'contract#/$defs/'))
  const defs = rewrite(doc.components?.schemas ?? {})
  const makeAjv = (coerce: boolean, schemas: unknown) => {
    // Výchozí hodnoty jen do parametrů, do těla ne, aby PATCH nepřepsal neuvedená pole.
    const ajv = new Ajv2020({ strict: false, discriminator: true, allErrors: true, coerceTypes: coerce ? 'array' : false, useDefaults: coerce })
    addFormats.default(ajv)
    ajv.addSchema({ $id: 'contract', $defs: schemas })
    return ajv
  }
  const bodyAjv = makeAjv(false, forRequest(defs))
  const paramAjv = makeAjv(true, defs)

  const operations = new Map<string, Operation>()
  const bodyValidators = new Map<string, ValidateFunction>()
  const paramValidators = new Map<string, ValidateFunction>()
  for (const [path, item] of Object.entries<Doc>(doc.paths)) {
    const common: Doc[] = item.parameters ?? []
    for (const method of METHODS) {
      const op = item[method]
      if (!op) continue
      const params = [...common, ...(op.parameters ?? [])].map((p: Doc) => (p.$ref ? resolveRef(doc, p.$ref) : p)) as Doc[]
      const content: Doc = op.requestBody?.content ?? {}
      const operation: Operation = {
        operationId: op.operationId,
        method,
        path,
        routePath: toRoutePath(path),
        process: op['x-process'],
        requiredPermissions: op['x-required-permissions'] ?? [],
        inboundSource: op['x-inbound-source'] ?? null,
        publicCors: op['x-public-cors'] ?? null,
        publicFormat: op['x-public-format'] ?? 'json',
        parameters: params.map((p) => ({ name: p.name, in: p.in, required: !!p.required })),
        bodyTypes: Object.keys(content),
        bodyRequired: op.requestBody ? op.requestBody.required !== false : false,
        responses: Object.keys(op.responses ?? {}),
      }
      operations.set(operation.operationId, operation)
      for (const [ct, media] of Object.entries<Doc>(content)) {
        if (media.schema) bodyValidators.set(`${operation.operationId}:${ct}`, bodyAjv.compile(forRequest(rewrite(media.schema))))
      }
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

  const permissions = new Map<string, PermissionSpec>()
  for (const [name, v] of Object.entries<Doc>(doc['x-permission-catalog'].permissions)) permissions.set(name, { roles: v.roles ?? [], sensitive: v.sensitive === true })

  // Výchozí hodnoty politik z x-default musí projít schématem politiky, jinak start skončí.
  const policyProps: Doc = doc.components.schemas.PolicySet?.properties ?? {}
  const policyDefaults: Record<string, unknown> = {}
  for (const [key, spec] of Object.entries<Doc>(policyProps)) {
    if (!('x-default' in spec)) throw new Error(`Politika ${key} nemá x-default`)
    if (spec['x-policy-evaluation']?.mode !== 'current') throw new Error(`Politika ${key} nemá x-policy-evaluation current`)
    policyDefaults[key] = spec['x-default']
  }
  const policyValidator = bodyAjv.compile({ $ref: 'contract#/$defs/PolicySet' })
  if (!policyValidator(policyDefaults)) throw new Error(`Výchozí hodnoty politik neodpovídají schématu: ${JSON.stringify(policyValidator.errors)}`)

  return {
    version: doc.info.version,
    operations,
    roles: doc['x-permission-catalog'].roles,
    permissions,
    authenticatedOnly: new Set(doc['x-permission-rules']?.['x-authenticated-only'] ?? []),
    policyDefaults,
    validateBody(operationId, contentType, body) {
      const v = bodyValidators.get(`${operationId}:${contentType}`)
      if (!v) return [{ field: '(tělo)', message: msg('api.platform.nepodporovany_typ_tela') }]
      return v(body) ? [] : formatErrors(v.errors)
    },
    validateParams(operationId, location, values) {
      const v = paramValidators.get(`${operationId}:${location}`)
      if (!v) return []
      return v(values) ? [] : formatErrors(v.errors)
    },
    validatePolicies(values) {
      return policyValidator(values) ? [] : formatErrors(policyValidator.errors, 'values')
    },
  }
}
