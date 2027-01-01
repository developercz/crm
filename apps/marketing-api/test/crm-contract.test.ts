import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'
import { ACTIVITY_DIRECTIONS, CONDITION_FIELD_TYPES, CONFIRMATION_STATUSES, DEAL_STATUSES, httpCrmClient, LOCALE_PATTERN, NOTICE_STATUSES, RECORD_TYPES, RELEASE_CAUSES } from '../src/modules/crm_connector/client.js'
import { buildCatalog, fieldValue } from '../src/modules/crm_connector/mapping.js'
import { ACTIVITY_EVENTS, DEAL_EVENTS, ERASURE_EVENTS, RECORD_EVENTS } from '../src/modules/crm_connector/index.js'

// Kontraktový test klienta CRM (ADR-256). Klient Marketingu volá CRM jen přes veřejné API, proto každá operace, parametr,
// tělo požadavku a každé pole odpovědi, které klient čte, musí existovat ve veřejné části kontraktu CRM
// docs/integrace/crm-public-api.yaml v tomto repozitáři se shodným tvarem. Náhradní CRM tu odpovídá jen tím, co dovolí
// kontrakt: odpověď se vygeneruje ze schématu odpovědi a ověří proti němu, čtení polí odpovědi klientem se zaznamená
// a porovná se schématem. Rozjetí kontraktu a klienta tak selže v CI ve stejném PR, ne až v provozu.

type Doc = Record<string, any>
const ROOT = resolve(import.meta.dirname, '../../..')
const PUBLIC = resolve(ROOT, 'docs/integrace/crm-public-api.yaml')
const doc = parse(readFileSync(PUBLIC, 'utf8')) as Doc
const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const

const ajv = new Ajv2020({ strict: false, allErrors: true })
addFormats.default(ajv)
ajv.addSchema({ $id: 'crm', $defs: JSON.parse(JSON.stringify(doc.components.schemas).replaceAll('#/components/schemas/', 'crm#/$defs/')) })
const compile = (schema: unknown): ValidateFunction => ajv.compile(JSON.parse(JSON.stringify(schema).replaceAll('#/components/schemas/', 'crm#/$defs/')))

// Schéma bez odkazu: $ref na komponentu se nahradí cílem, allOf se sloučí do jednoho objektu.
function deref(schema: Doc | undefined): Doc {
  let s = schema ?? {}
  while (s.$ref) {
    const [, kind, name] = /^#\/components\/(\w+)\/(.+)$/.exec(s.$ref)!
    s = doc.components[kind!][name!]
  }
  if (s.allOf) {
    const parts = (s.allOf as Doc[]).map(deref)
    return { ...s, type: 'object', properties: Object.assign({}, ...parts.map((p) => p.properties ?? {}), s.properties ?? {}), required: parts.flatMap((p) => p.required ?? []) }
  }
  return s
}

const typesOf = (s: Doc): string[] => (Array.isArray(s.type) ? s.type : s.type ? [s.type] : s.properties ? ['object'] : [])

// Vzorová hodnota schématu: všechna pole objektu, jedna položka pole, první hodnota výčtu, formát a vzor podle schématu.
// Nulovatelné pole dostane hodnotu, aby klient četl skutečný typ. Výsledek se vždy ověří proti schématu.
const PATTERN_SAMPLES = ['en-GB', 'cs', 'abc', 'a1', 'A', '+420123456789', '12345678', 'x_1', 'CZK', '10.00']
function sample(schema: Doc | undefined, depth = 0): unknown {
  const s = deref(schema)
  if (s.oneOf || s.anyOf) return sample((s.oneOf ?? s.anyOf).find((x: Doc) => deref(x).type !== 'null') ?? (s.oneOf ?? s.anyOf)[0], depth)
  if (s.enum) return s.enum.find((v: unknown) => v !== null) ?? null
  if (s.const !== undefined) return s.const
  const type = typesOf(s).find((t) => t !== 'null') ?? 'null'
  switch (type) {
    case 'object': {
      if (depth > 6) return {}
      return Object.fromEntries(Object.entries<Doc>(s.properties ?? {}).map(([k, v]) => [k, sample(v, depth + 1)]))
    }
    case 'array':
      return depth > 6 ? [] : [sample(s.items, depth + 1)].slice(0, Math.max(1, s.minItems ?? 1))
    case 'integer':
      return Math.max(1, s.minimum ?? 1)
    case 'number':
      return Math.max(1, s.minimum ?? 1)
    case 'boolean':
      return true
    case 'string': {
      if (s.format === 'uuid') return '3f2a9c1e-7b4d-4e8a-9c2f-1a2b3c4d5e6f'
      if (s.format === 'date-time') return '2026-12-29T10:00:00.000Z'
      if (s.format === 'date') return '2026-12-29'
      if (s.format === 'email') return 'eva@example.cz'
      if (s.format === 'uri') return 'https://example.cz/x'
      if (s.pattern) return PATTERN_SAMPLES.find((v) => new RegExp(s.pattern).test(v)) ?? 'x'
      return 'x'
    }
    default:
      return null
  }
}

type Recorded = { schema: Doc; key: string; at: string }

// Odpověď s tělem jako Proxy, které zaznamená každé čtení pole klientem spolu se schématem, ke kterému pole patří.
function tracked(value: unknown, schema: Doc, at: string, reads: Recorded[]): unknown {
  const s = deref(schema)
  if (Array.isArray(value)) {
    const items = s.items ?? {}
    return value.map((v, i) => tracked(v, items, `${at}[${i}]`, reads))
  }
  if (value === null || typeof value !== 'object') return value
  const obj = value as Record<string, unknown>
  return new Proxy(obj, {
    get(target, key) {
      // then čte await při rozbalení Promise, toJSON serializace. Nejsou to pole odpovědi.
      if (typeof key === 'symbol' || key === 'then' || key === 'toJSON') return Reflect.get(target, key)
      reads.push({ schema: s, key, at })
      const child = s.properties?.[key] ?? (typeof s.additionalProperties === 'object' ? s.additionalProperties : undefined)
      return child ? tracked(target[key], child, `${at}.${key}`, reads) : target[key]
    },
  })
}

type Operation = { path: string; method: string; op: Doc; params: Doc[] }
const operations: Operation[] = Object.entries<Doc>(doc.paths).flatMap(([path, item]) =>
  METHODS.filter((m) => item[m]).map((m) => ({ path, method: m.toUpperCase(), op: item[m], params: [...(item.parameters ?? []), ...(item[m].parameters ?? [])].map(deref) })),
)
const matcher = (path: string) => new RegExp(`^${path.replace(/\{[^}]+\}/g, '[^/]+')}$`)

type Call = { operationId: string; status: number }

// Náhradní CRM podle veřejného kontraktu. Požadavek mimo kontrakt, nedeklarovaný parametr nebo hlavička a neplatné tělo
// test zastaví. statusFor umí vrátit jiný deklarovaný stav, například 409.
function contractCrm(opts: { statusFor?: (operationId: string) => number } = {}) {
  const reads: Recorded[] = []
  const calls: Call[] = []
  const violations: string[] = []
  const fetcher = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/token')) return Response.json({ access_token: 't', expires_in: 300 })
    const method = (init?.method ?? 'GET').toUpperCase()
    const path = url.pathname.replace(/^\/api/, '')
    const found = operations.find((o) => o.method === method && matcher(o.path).test(path))
    if (!found) {
      violations.push(`${method} ${path}: operace není ve veřejném kontraktu`)
      return new Response(null, { status: 500 })
    }
    const { op, params } = found
    for (const [name, value] of url.searchParams) {
      const p = params.find((x) => x.in === 'query' && x.name === name)
      if (!p) violations.push(`${op.operationId}: parametr ${name} není v kontraktu`)
      else if (!compile({ ...deref(p.schema), ...(typesOf(deref(p.schema)).includes('integer') ? { type: 'string', pattern: '^[0-9]+$' } : {}) })(value)) violations.push(`${op.operationId}: hodnota parametru ${name} neodpovídá schématu`)
    }
    for (const name of Object.keys((init?.headers ?? {}) as Record<string, string>)) {
      if (['authorization', 'accept', 'content-type'].includes(name.toLowerCase())) continue
      if (!params.some((x) => x.in === 'header' && x.name.toLowerCase() === name.toLowerCase())) violations.push(`${op.operationId}: hlavička ${name} není v kontraktu`)
    }
    if (init?.body !== undefined) {
      const schema = op.requestBody?.content?.['application/json']?.schema
      if (!schema) violations.push(`${op.operationId}: operace nemá tělo požadavku`)
      else {
        const validate = compile(schema)
        if (!validate(JSON.parse(String(init.body)))) violations.push(`${op.operationId}: tělo neodpovídá schématu ${JSON.stringify(validate.errors)}`)
      }
    } else if (op.requestBody?.required) violations.push(`${op.operationId}: chybí povinné tělo`)
    const status = opts.statusFor?.(op.operationId) ?? Number(Object.keys(op.responses).find((c) => /^2\d\d$/.test(c)))
    const response = deref(op.responses[String(status)])
    if (!op.responses[String(status)]) violations.push(`${op.operationId}: stav ${status} není v kontraktu`)
    calls.push({ operationId: op.operationId, status })
    const schema = response.content?.['application/json']?.schema
    if (!schema) return new Response(null, { status })
    const body = sample(schema)
    const validate = compile(schema)
    if (!validate(body)) throw new Error(`Vzorová odpověď ${op.operationId} neodpovídá schématu: ${JSON.stringify(validate.errors)}`)
    const json = tracked(body, schema, op.operationId, reads)
    return { status, ok: status >= 200 && status < 300, headers: new Headers({ 'content-type': 'application/json' }), json: async () => json } as unknown as Response
  }
  const unknownReads = () =>
    reads.filter((r) => !(r.key in (r.schema.properties ?? {})) && !(typeof r.schema.additionalProperties === 'object')).map((r) => `${r.at}.${r.key}`)
  return { fetcher: fetcher as typeof fetch, reads, calls, violations, unknownReads }
}

const connection = { tenantId: 't', baseUrl: 'https://crm.example.cz/api', tokenUrl: 'https://auth.example.cz/token', clientId: 'marketing', clientSecret: 's', webhookSecrets: [], timeoutMs: 1000 }
const ID = '3f2a9c1e-7b4d-4e8a-9c2f-1a2b3c4d5e6f'
const enumOf = (s: Doc | undefined) => (deref(s).enum ?? []).filter((v: unknown) => v !== null)

describe('klient CRM proti veřejnému kontraktu CRM (ADR-256)', () => {
  it('veřejný kontrakt v repozitáři existuje a nese katalog událostí', () => {
    expect(doc.info.version).toMatch(/^1\.\d+\.\d+$/)
    expect(Object.keys(doc['x-webhook-events'] ?? {}).length).toBeGreaterThan(0)
  })

  it('každé volání klienta je operace kontraktu s deklarovanými parametry a platným tělem a čte jen pole ze schématu', async () => {
    const crm = contractCrm()
    const client = httpCrmClient(connection, crm.fetcher)
    const contact = await client.get('contact', ID)
    const lead = await client.get('lead', ID)
    const contacts = await client.listChanged('contact', { updatedSince: new Date('2026-12-01T00:00:00Z'), cursor: 'c1', limit: 100 })
    const leads = await client.listChanged('lead', { updatedSince: null, cursor: null, limit: 100 })
    const notice = await client.getErasureNotice(ID)
    const notices = await client.listErasureNotices({ updatedSince: new Date('2026-12-01T00:00:00Z'), cursor: 'c1', limit: 50 })
    await client.confirmErasure(ID, { subscribers: 1, consent_states: 2, doi_requests: 0, crm_records: 1 })
    // Katalog polí pro mapování na atributy (ADR-265).
    const recordFields = await client.getRecordFields('contact')
    const customFields = await client.getCustomFieldSchema('lead')
    // Kroky a signály řad (ADR-236, ADR-306): aktivita po události, aktivní uživatelé, úkol a poznámka s klíčem idempotence.
    const activity = await client.getActivity(ID)
    const users = await client.listUsers()
    await client.createTask({ title: 'Zavolat', dueAt: '2027-01-02T10:00:00.000Z', assigneeId: ID, leadId: ID, contactId: null }, `marketing-sequence-${ID}-ukol`)
    // Úkol ke kontaktu bez leadu (kontrakt CRM v1.57, ADR-315, ADR-316).
    await client.createTask({ title: 'Zavolat', dueAt: '2027-01-02T10:00:00.000Z', assigneeId: ID, leadId: null, contactId: ID }, `marketing-sequence-${ID}-ukol2`)
    await client.createNote({ subject: 'Řada', occurredAt: '2027-01-02T10:00:00.000Z', contactId: ID, leadId: null }, `marketing-sequence-${ID}-poznamka`)
    // Skórování a předání (ADR-313, ADR-314): obchod po události, nový lead se zdrojem marketing a zápis polí s If-Match.
    const deal = await client.getDeal(ID)
    const created = await client.createLead({ firstName: 'Eva', lastName: 'Nová', email: 'eva@example.cz', locale: 'cs', custom: { marketing_score: '60', marketing_status: 'mql' } }, `marketing-handover-${ID}-1`)
    expect(await client.writeCustom('contact', ID, { marketing_score: '60', marketing_status: 'mql' })).toBe('written')
    expect(await client.writeCustom('lead', ID, { marketing_score: '0', marketing_status: null })).toBe('written')
    expect(deal).toEqual({ id: ID, version: 1, status: 'open', primaryContactId: ID })
    expect(created).toEqual({ id: ID })
    expect(activity).toEqual({ id: ID, contactId: ID, leadId: ID, direction: 'inbound' })
    expect(users).toEqual([{ id: ID, email: 'eva@example.cz' }])
    expect(crm.violations).toEqual([])
    expect(crm.unknownReads()).toEqual([])
    expect(crm.calls.map((c) => c.operationId)).toEqual(['getContact', 'getLead', 'listContacts', 'listLeads', 'getErasureNotice', 'listErasureNotices', 'confirmErasureNotice', 'getRecordFields', 'getCustomFieldSchema', 'getActivity', 'listUsers', 'createTask', 'createTask', 'createActivity', 'getDeal', 'createLead', 'getContact', 'updateContact', 'getLead', 'updateLead'])
    expect(recordFields[0]).toMatchObject({ source: 'standard', type: 'string', archived: true })
    expect(customFields[0]).toMatchObject({ key: expect.any(String), label: expect.any(String), personal: true, ownerClientId: ID, writable: true })
    expect(buildCatalog('contact', recordFields, customFields)).toHaveLength(1)
    // Hodnoty mapovaných polí čte převod ze stejné odpovědi, standardní pole i vlastní pole pod custom.
    expect(fieldValue(contact!.raw, 'first_name')).toBe(contact!.firstName)
    expect(fieldValue(contact!.raw, 'custom.cs')).toBeUndefined()
    // Klient z odpovědi převzal hodnoty, které kontrakt nese, ne prázdné hodnoty z chybně pojmenovaných polí.
    for (const r of [contact!, lead!, contacts.items[0]!, leads.items[0]!]) {
      expect(r).toMatchObject({ id: ID, version: 1 })
      expect(r.email).not.toBeNull()
      expect(r.preferredLocale).toBe('en-GB')
    }
    expect(contact!.firstName).not.toBeNull()
    expect(lead!.status).not.toBeNull()
    expect(notice).toMatchObject({ id: ID, records: [{ record_type: expect.any(String), record_id: ID }] })
    expect(notices.items).toHaveLength(1)
    // Čtená pole skutečně prošla záznamem, test tedy nehlídá prázdnou množinu.
    expect([...new Set(crm.reads.map((r) => r.key))]).toEqual(expect.arrayContaining(['id', 'version', 'email', 'first_name', 'last_name', 'owner_id', 'legal_entity_id', 'preferred_locale', 'items', 'next_cursor', 'records', 'confirmation', 'status', 'custom', 'fields', 'key', 'source', 'type', 'archived', 'label', 'label_translations', 'personal', 'owner_client_id', 'writable']))
  })

  it('409 potvrzení dořeší čtením oznámení, obě operace jsou v kontraktu i se stavem 409', async () => {
    const crm = contractCrm({ statusFor: (id) => (id === 'confirmErasureNotice' ? 409 : 200) })
    const client = httpCrmClient(connection, crm.fetcher)
    // Vzorové oznámení má první stav potvrzení z výčtu (pending), takže klient potvrzení zopakuje později.
    await expect(client.confirmErasure(ID, { subscribers: 0, consent_states: 0, doi_requests: 0, crm_records: 0 })).rejects.toMatchObject({ code: 'crm_erasure_not_completed' })
    expect(crm.calls).toEqual([
      { operationId: 'confirmErasureNotice', status: 409 },
      { operationId: 'getErasureNotice', status: 200 },
    ])
    expect(crm.violations).toEqual([])
    expect(crm.unknownReads()).toEqual([])
  })

  it('zápis polí spravovaných integrací při 412 záznam dočte a zapíše znovu, opakovaný konflikt nechá na outboxu', async () => {
    let conflicts = 1
    const crm = contractCrm({ statusFor: (id) => (id === 'updateLead' && conflicts-- > 0 ? 412 : id === 'updateLead' ? 200 : 200) })
    const client = httpCrmClient(connection, crm.fetcher)
    expect(await client.writeCustom('lead', ID, { marketing_score: '55', marketing_status: 'mql' })).toBe('written')
    expect(crm.calls).toEqual([
      { operationId: 'getLead', status: 200 },
      { operationId: 'updateLead', status: 412 },
      { operationId: 'getLead', status: 200 },
      { operationId: 'updateLead', status: 200 },
    ])
    const always = contractCrm({ statusFor: (id) => (id === 'updateContact' ? 412 : 200) })
    await expect(httpCrmClient(connection, always.fetcher).writeCustom('contact', ID, { marketing_score: '1' })).rejects.toMatchObject({ code: 'crm_412' })
    expect(always.calls.filter((c) => c.operationId === 'updateContact')).toHaveLength(3)
    expect([...crm.violations, ...always.violations]).toEqual([])
    expect(crm.unknownReads()).toEqual([])
  })

  it('výčty a vzory, které klient přijímá, jsou stejné jako v kontraktu', () => {
    const s = doc.components.schemas
    const notice = deref(s.ErasureNotice)
    expect([...NOTICE_STATUSES].sort()).toEqual([...enumOf(notice.properties.status)].sort())
    expect([...RELEASE_CAUSES].sort()).toEqual([...enumOf(notice.properties.release_cause)].sort())
    expect([...CONFIRMATION_STATUSES].sort()).toEqual([...enumOf(deref(notice.properties.confirmation).properties.status)].sort())
    expect([...RECORD_TYPES].sort()).toEqual([...enumOf(deref(notice.properties.records).items.properties.record_type)].sort())
    expect(LOCALE_PATTERN.source).toBe(deref(s.Contact).properties.preferred_locale.pattern)
    expect(LOCALE_PATTERN.source).toBe(deref(s.Lead).properties.preferred_locale.pattern)
    // Typy polí a entity katalogu mapování (ADR-265).
    expect([...CONDITION_FIELD_TYPES].sort()).toEqual([...enumOf(s.ConditionFieldType)].sort())
    expect([...ACTIVITY_DIRECTIONS].sort()).toEqual([...enumOf(deref(s.Activity).properties.direction)].sort())
    expect([...DEAL_STATUSES].sort()).toEqual([...enumOf(deref(s.Deal).properties.status)].sort())
    // Lead z předání nese zdroj marketing a úkol jde navázat na kontakt (kontrakt CRM v1.57, ADR-316, ADR-317).
    expect(enumOf(deref(s.LeadCreate).properties.source)).toContain('marketing')
    expect(Object.keys(deref(deref(s.TaskCreate).properties.related).properties)).toContain('contact_id')
    expect(enumOf(s.CustomFieldEntity)).toEqual(expect.arrayContaining(['contact', 'lead']))
    expect(deref(s.RecordField).properties.source.enum).toEqual(['standard', 'custom'])
    expect(deref(s.CustomField).properties.status.enum).toEqual(expect.arrayContaining(['archived']))
  })

  it('každá událost, kterou konektor zpracuje, jde v CRM odebírat a události výmazu nesou oznámení výmazu', () => {
    const events = doc['x-webhook-events'] as Record<string, { record: string; permission: string }>
    expect([...RECORD_EVENTS].filter((t) => !events[t])).toEqual([])
    for (const t of ACTIVITY_EVENTS) expect(events[t]).toMatchObject({ record: 'activity', permission: 'crm:activities:read' })
    for (const t of DEAL_EVENTS) expect(events[t]).toMatchObject({ record: 'deal', permission: 'crm:deals:read' })
    for (const t of ERASURE_EVENTS) expect(events[t]).toMatchObject({ record: 'erasure_notice', permission: 'crm:privacy:participate' })
  })

  it('kontrola zachytí operaci mimo kontrakt, neznámý parametr i čtení pole, které schéma nemá', async () => {
    const crm = contractCrm()
    await crm.fetcher('https://crm.example.cz/api/v1/privacy/erasure-requests', { method: 'GET' })
    await crm.fetcher('https://crm.example.cz/api/v1/contacts?neznamy=1', { method: 'GET' })
    const res = await crm.fetcher(`https://crm.example.cz/api/v1/contacts/${ID}`, { method: 'GET' })
    const body = (await res.json()) as Record<string, unknown>
    void body.neexistujici_pole
    expect(crm.violations).toEqual(['GET /v1/privacy/erasure-requests: operace není ve veřejném kontraktu', 'listContacts: parametr neznamy není v kontraktu'])
    expect(crm.unknownReads()).toEqual(['getContact.neexistujici_pole'])
  })
})
