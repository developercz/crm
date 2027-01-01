import type { CrmConnection } from '../../platform/config.js'
import { PermanentError, RetryableError } from '../../platform/problem.js'
import type { CrmType } from '../audience/index.js'

// Port klienta CRM (ADR-224, ADR-245). Marketing je pro CRM obyčejný integrační klient s client credentials (ADR-214,
// ADR-223 bod 4). Tvary podle veřejného kontraktu CRM v1.56 (docs/integrace/crm-public-api.yaml): filtr updated_since
// s řazením updated_at (ADR-234), oznámení výmazu a potvrzení účastníka (ADR-232, ADR-233), prominutí potvrzení (ADR-250)
// preferred_locale (ADR-238) a příznak osobního údaje polí (ADR-281). Shodu operací, parametrů, těl a čtených polí s veřejným kontraktem hlídá kontraktový
// test test/crm-contract.test.ts (ADR-256).

// Výčty, které klient z CRM přijímá. Kontraktový test je porovná s výčty veřejného kontraktu.
export const NOTICE_STATUSES = ['locked', 'released', 'completed'] as const
export const RELEASE_CAUSES = ['rejected', 'withdrawn'] as const
export const CONFIRMATION_STATUSES = ['pending', 'due', 'confirmed', 'not_required', 'waived'] as const
export const RECORD_TYPES = ['contact', 'lead'] as const
export const LOCALE_PATTERN = /^[a-z]{2,3}(-[A-Z]{2})?$/

export type CrmRecord = {
  type: CrmType
  id: string
  version: number
  email: string | null
  firstName: string | null
  lastName: string | null
  ownerId: string | null
  legalEntityId: string | null
  status: string | null
  mergedIntoId: string | null
  anonymized: boolean
  // Jazyk komunikace z CRM jako kód BCP 47, null neuvedeno (ADR-238).
  preferredLocale: string | null
  // Pole odpovědi pro mapování na atributy včetně custom (ADR-266). Drží se jen v paměti zpracování, neukládá se,
  // uloží se jen převedené hodnoty aktivních mapování.
  raw: Record<string, unknown>
}

// Typy pole v jazyce podmínek CRM (ConditionFieldType ve veřejném kontraktu). Kontraktový test je porovná.
export const CONDITION_FIELD_TYPES = ['string', 'enum', 'boolean', 'ref', 'user', 'number', 'money', 'date', 'datetime', 'multi_enum'] as const
export type ConditionFieldType = (typeof CONDITION_FIELD_TYPES)[number]

// Pole entity z GET /v1/record-fields/{entity} (ADR-200). Neznámý typ se přenese jako null a pole nejde mapovat.
// personal je příznak osobního údaje z CRM (kontrakt CRM v1.56, ADR-281), chybějící příznak je osobní údaj (fail-closed).
export type RecordFieldInfo = { key: string; source: 'standard' | 'custom'; type: ConditionFieldType | null; archived: boolean; personal: boolean }
// Metadata vlastního pole z GET /v1/custom-fields/schemas/{entity} (ADR-196, ADR-235).
export type CustomFieldInfo = { key: string; type: string; label: string; labelTranslations: Record<string, string>; personal: boolean; archived: boolean; ownerClientId: string | null; writable: boolean }

// Aktivita z GET /v1/activities/{id} po události activity.created (ADR-236). Jen vazby a směr, předmět ani úryvek se
// nečtou, zastavení a spouštěče řad je nepotřebují.
export const ACTIVITY_DIRECTIONS = ['inbound', 'outbound'] as const
export type CrmActivity = { id: string; contactId: string | null; leadId: string | null; direction: (typeof ACTIVITY_DIRECTIONS)[number] | null }
// Aktivní uživatel CRM z GET /v1/users pro Reply-To na vlastníka záznamu (ADR-306).
export type CrmUser = { id: string; email: string | null }
// Úkol a poznámka z kroku řady (ADR-306). Klíč idempotence je odvozený z id běhu a kroku, opakování nezaloží druhý záznam.
export type CrmTaskInput = { title: string; dueAt: string; assigneeId: string; leadId: string }
export type CrmNoteInput = { subject: string; occurredAt: string; contactId: string | null; leadId: string | null }

export type ErasureConfirmation = { subscribers: number; consent_states: number; doi_requests: number; crm_records: number }

// Oznámení výmazu pro účastníka (GET /v1/erasure-notices/{id}). Nese jen id zahrnutých záznamů bez osobních údajů.
export type ErasureNotice = {
  id: string
  status: (typeof NOTICE_STATUSES)[number]
  releaseCause: (typeof RELEASE_CAUSES)[number] | null
  records: { record_type: (typeof RECORD_TYPES)[number]; record_id: string }[]
  // waived: správce CRM potvrzení prominul. Potvrzení se přesto pošle, CRM ho přijme a stav bude confirmed (ADR-250).
  confirmationStatus: (typeof CONFIRMATION_STATUSES)[number]
  updatedAt: string
}

export interface CrmClient {
  // Záznam v rozsahu dat klienta, null když neexistuje nebo je mimo rozsah (404).
  get(type: CrmType, id: string): Promise<CrmRecord | null>
  // Záznamy změněné od času, řazené podle updated_at s kurzorem (ADR-234).
  listChanged(type: CrmType, opts: { updatedSince: Date | null; cursor: string | null; limit: number }): Promise<{ items: CrmRecord[]; nextCursor: string | null }>
  // Oznámení výmazu, null když účastník žádost nezná (404). Rozhoduje vždy stav oznámení, ne pořadí událostí.
  getErasureNotice(id: string): Promise<ErasureNotice | null>
  // Oznámení změněná od času, k dohledání událostí, které webhook nedoručil (ADR-232).
  listErasureNotices(opts: { updatedSince: Date | null; cursor: string | null; limit: number }): Promise<{ items: ErasureNotice[]; nextCursor: string | null }>
  // Potvrzení výmazu účastníkem s počty bez osobních údajů, jen u completed a jen jednou (ADR-233).
  confirmErasure(requestId: string, counts: ErasureConfirmation): Promise<void>
  // Standardní a vlastní pole entity s typem jazyka podmínek pro katalog mapování (ADR-265).
  getRecordFields(type: CrmType): Promise<RecordFieldInfo[]>
  // Metadata vlastních polí entity: popisek, příznak osobního údaje, vlastník a zapisovatelnost (ADR-265).
  getCustomFieldSchema(type: CrmType): Promise<CustomFieldInfo[]>
  // Aktivita po události activity.created, null mimo rozsah klienta (404).
  getActivity(id: string): Promise<CrmActivity | null>
  // Aktivní uživatelé v dosahu oprávnění klienta.
  listUsers(): Promise<CrmUser[]>
  createTask(input: CrmTaskInput, idempotencyKey: string): Promise<void>
  createNote(input: CrmNoteInput, idempotencyKey: string): Promise<void>
}

export function recordFieldFromApi(r: Record<string, unknown>): RecordFieldInfo {
  if (typeof r.key !== 'string' || (r.source !== 'standard' && r.source !== 'custom')) throw new PermanentError('crm_invalid_record_field')
  return { key: r.key, source: r.source, type: (CONDITION_FIELD_TYPES as readonly unknown[]).includes(r.type) ? (r.type as ConditionFieldType) : null, archived: r.archived === true, personal: r.personal !== false }
}

export function customFieldFromApi(r: Record<string, unknown>): CustomFieldInfo {
  if (typeof r.key !== 'string' || typeof r.type !== 'string' || typeof r.label !== 'string') throw new PermanentError('crm_invalid_custom_field')
  const translations = r.label_translations && typeof r.label_translations === 'object' ? Object.fromEntries(Object.entries(r.label_translations as Record<string, unknown>).filter(([, v]) => typeof v === 'string')) : {}
  return {
    key: r.key,
    type: r.type,
    label: r.label,
    labelTranslations: translations as Record<string, string>,
    // Chybějící příznak je osobní údaj, aby se pole bez klasifikace nepřeneslo bez potvrzení.
    personal: r.personal !== false,
    archived: r.status === 'archived',
    ownerClientId: typeof r.owner_client_id === 'string' ? r.owner_client_id : null,
    writable: r.writable === true,
  }
}

export function noticeFromApi(r: Record<string, unknown>): ErasureNotice {
  const status = r.status
  const conf = (r.confirmation ?? {}) as { status?: unknown }
  if (typeof r.id !== 'string' || !(NOTICE_STATUSES as readonly unknown[]).includes(status) || !Array.isArray(r.records)) throw new PermanentError('crm_invalid_notice')
  const records = (r.records as Record<string, unknown>[]).filter((x) => (RECORD_TYPES as readonly unknown[]).includes(x.record_type) && typeof x.record_id === 'string') as ErasureNotice['records']
  return {
    id: r.id,
    status: status as ErasureNotice['status'],
    releaseCause: (RELEASE_CAUSES as readonly unknown[]).includes(r.release_cause) ? (r.release_cause as ErasureNotice['releaseCause']) : null,
    records,
    confirmationStatus: ((CONFIRMATION_STATUSES as readonly unknown[]).includes(conf.status) ? conf.status : 'pending') as ErasureNotice['confirmationStatus'],
    updatedAt: typeof r.updated_at === 'string' ? r.updated_at : '',
  }
}

export function recordFromApi(type: CrmType, r: Record<string, unknown>): CrmRecord {
  const s = (k: string) => (typeof r[k] === 'string' ? (r[k] as string) : null)
  if (typeof r.id !== 'string' || typeof r.version !== 'number') throw new PermanentError('crm_invalid_record')
  return {
    type,
    id: r.id,
    version: r.version,
    email: s('email'),
    firstName: s('first_name'),
    lastName: s('last_name'),
    ownerId: s('owner_id'),
    legalEntityId: s('legal_entity_id'),
    status: s('status'),
    mergedIntoId: s('merged_into_id'),
    anonymized: r.anonymized_at !== null && r.anonymized_at !== undefined,
    preferredLocale: typeof r.preferred_locale === 'string' && LOCALE_PATTERN.test(r.preferred_locale) ? r.preferred_locale : null,
    raw: rawFields(r),
  }
}

// Mělká kopie polí odpovědi a vlastních polí pro převod hodnot podle mapování.
function rawFields(r: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...r }
  if (r.custom && typeof r.custom === 'object' && !Array.isArray(r.custom)) out.custom = { ...(r.custom as Record<string, unknown>) }
  return out
}

const PATHS: Record<CrmType, string> = { contact: '/v1/contacts', lead: '/v1/leads' }

// Klient veřejného API CRM přes HTTP. Token client credentials platí nejvýš 5 minut a obnoví se před vypršením.
// 429 a 503 respektují Retry-After, 5xx a chyba spojení se zopakují, 404 je záznam mimo rozsah.
export function httpCrmClient(conn: CrmConnection, fetcher: typeof fetch = fetch): CrmClient {
  let token: { value: string; until: number } | null = null

  const accessToken = async (): Promise<string> => {
    if (token && token.until > Date.now()) return token.value
    const res = await fetcher(conn.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: conn.clientId, client_secret: conn.clientSecret }),
      signal: AbortSignal.timeout(conn.timeoutMs),
    }).catch(() => {
      throw new RetryableError('crm_token_unavailable')
    })
    if (!res.ok) throw new RetryableError(`crm_token_${res.status}`)
    const body = (await res.json()) as { access_token?: string; expires_in?: number }
    if (!body.access_token) throw new RetryableError('crm_token_invalid')
    token = { value: body.access_token, until: Date.now() + Math.max(10, (body.expires_in ?? 60) - 30) * 1000 }
    return token.value
  }

  const call = async (method: string, path: string, body?: unknown, extra: Record<string, string> = {}, retried = false, opts409 = false): Promise<Response | null> => {
    const res = await fetcher(conn.baseUrl + path, {
      method,
      headers: { Authorization: `Bearer ${await accessToken()}`, Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...extra },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(conn.timeoutMs),
    }).catch(() => {
      throw new RetryableError('crm_unavailable')
    })
    if (res.status === 401 && !retried) {
      token = null
      return call(method, path, body, extra, true, opts409)
    }
    if (res.status === 404) return null
    if (res.status === 429 || res.status === 503) {
      const ra = Number(res.headers.get('retry-after'))
      throw new RetryableError(`crm_${res.status}`, Number.isFinite(ra) && ra > 0 ? ra : null)
    }
    if (res.status >= 500) throw new RetryableError(`crm_${res.status}`)
    if (res.status === 409 && opts409) return res
    if (!res.ok) throw new PermanentError(`crm_${res.status}`)
    return res
  }

  const client: CrmClient = {
    async get(type, id) {
      const res = await call('GET', `${PATHS[type]}/${encodeURIComponent(id)}`)
      return res ? recordFromApi(type, (await res.json()) as Record<string, unknown>) : null
    },
    async listChanged(type, opts) {
      const q = new URLSearchParams({ limit: String(opts.limit), sort: 'updated_at' })
      if (opts.updatedSince) q.set('updated_since', opts.updatedSince.toISOString())
      if (opts.cursor) q.set('cursor', opts.cursor)
      const res = await call('GET', `${PATHS[type]}?${q}`)
      if (!res) throw new PermanentError('crm_list_not_found')
      const body = (await res.json()) as { items: Record<string, unknown>[]; next_cursor: string | null }
      return { items: body.items.map((r) => recordFromApi(type, r)), nextCursor: body.next_cursor ?? null }
    },
    async getErasureNotice(id) {
      const res = await call('GET', `/v1/erasure-notices/${encodeURIComponent(id)}`)
      return res ? noticeFromApi((await res.json()) as Record<string, unknown>) : null
    },
    async listErasureNotices(opts) {
      const q = new URLSearchParams({ limit: String(opts.limit) })
      if (opts.updatedSince) q.set('updated_since', opts.updatedSince.toISOString())
      if (opts.cursor) q.set('cursor', opts.cursor)
      const res = await call('GET', `/v1/erasure-notices?${q}`)
      if (!res) throw new PermanentError('crm_list_not_found')
      const body = (await res.json()) as { items: Record<string, unknown>[]; next_cursor: string | null }
      return { items: body.items.map(noticeFromApi), nextCursor: body.next_cursor ?? null }
    },
    async getRecordFields(type) {
      const res = await call('GET', `/v1/record-fields/${type}`)
      if (!res) throw new PermanentError('crm_record_fields_not_found')
      const body = (await res.json()) as { fields: Record<string, unknown>[] }
      return body.fields.map(recordFieldFromApi)
    },
    async getCustomFieldSchema(type) {
      const res = await call('GET', `/v1/custom-fields/schemas/${type}`)
      if (!res) throw new PermanentError('crm_custom_field_schema_not_found')
      const body = (await res.json()) as { fields: Record<string, unknown>[] }
      return body.fields.map(customFieldFromApi)
    },
    async getActivity(id) {
      const res = await call('GET', `/v1/activities/${encodeURIComponent(id)}`)
      if (!res) return null
      const r = (await res.json()) as Record<string, unknown>
      if (typeof r.id !== 'string') throw new PermanentError('crm_invalid_activity')
      return {
        id: r.id,
        contactId: typeof r.contact_id === 'string' ? r.contact_id : null,
        leadId: typeof r.lead_id === 'string' ? r.lead_id : null,
        direction: (ACTIVITY_DIRECTIONS as readonly unknown[]).includes(r.direction) ? (r.direction as CrmActivity['direction']) : null,
      }
    },
    async listUsers() {
      const res = await call('GET', '/v1/users')
      if (!res) throw new PermanentError('crm_users_not_found')
      const body = (await res.json()) as { items?: Record<string, unknown>[] }
      return (body.items ?? []).filter((u) => typeof u.id === 'string').map((u) => ({ id: u.id as string, email: typeof u.email === 'string' ? u.email : null }))
    },
    async createTask(input, idempotencyKey) {
      const res = await call('POST', '/v1/tasks', { title: input.title, due_at: input.dueAt, assignee_id: input.assigneeId, related: { lead_id: input.leadId } }, { 'Idempotency-Key': idempotencyKey })
      if (!res) throw new PermanentError('crm_404')
    },
    async createNote(input, idempotencyKey) {
      const body: Record<string, unknown> = { kind: 'note', occurred_at: input.occurredAt, subject: input.subject }
      if (input.contactId) body.contact_id = input.contactId
      if (input.leadId) body.lead_id = input.leadId
      const res = await call('POST', '/v1/activities', body, { 'Idempotency-Key': idempotencyKey })
      if (!res) throw new PermanentError('crm_404')
    },
    async confirmErasure(requestId, counts) {
      // Klíč idempotence je id žádosti, opakování nezaloží druhé potvrzení (docs/integrace/idempotence.md). 409 znamená,
      // že oznámení už potvrzené je nebo ještě není dokončené, rozhodne stav oznámení.
      const res = await call('POST', `/v1/erasure-notices/${encodeURIComponent(requestId)}/confirmation`, { counts }, { 'Idempotency-Key': requestId }, false, true)
      if (!res) throw new PermanentError('crm_erasure_notice_not_found')
      if (res.status === 409) {
        const notice = await client.getErasureNotice(requestId)
        if (notice?.confirmationStatus === 'confirmed' || notice?.confirmationStatus === 'not_required') return
        throw new RetryableError('crm_erasure_not_completed')
      }
    },
  }
  return client
}
