import type { CrmConnection } from '../../platform/config.js'
import { OutboundDeferred } from '@crm/outbound-gateway'
import { PermanentError, RetryableError } from '../../platform/problem.js'
import type { CrmType } from '../audience/index.js'

// Port klienta CRM (ADR-224, ADR-245). Marketing je pro CRM obyčejný integrační klient s client credentials (ADR-214,
// ADR-223 bod 4). Tvary podle veřejného kontraktu CRM v1.57 (docs/integrace/crm-public-api.yaml): filtr updated_since
// s řazením updated_at (ADR-234), oznámení výmazu a potvrzení účastníka (ADR-232, ADR-233), prominutí potvrzení (ADR-250)
// preferred_locale (ADR-238), příznak osobního údaje polí (ADR-281), obchod pro signály skóre, nový lead se zdrojem
// marketing a zápis polí spravovaných integrací s If-Match (ADR-313, ADR-314, ADR-317) a úkol ke kontaktu (ADR-316). Shodu operací, parametrů, těl a čtených polí s veřejným kontraktem hlídá kontraktový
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
// Úkol jde k leadu, a když odběratel lead nemá, ke kontaktu (kontrakt CRM v1.57, ADR-315, ADR-316). Právě jedna vazba.
export type CrmTaskInput = { title: string; dueAt: string; assigneeId: string; leadId: string | null; contactId: string | null }
// Obchod z GET /v1/deals/{id} pro signály skóre (ADR-314). Jen stav a hlavní kontakt, částky ani název se nečtou.
export const DEAL_STATUSES = ['open', 'won', 'lost'] as const
export type CrmDeal = { id: string; version: number; status: (typeof DEAL_STATUSES)[number]; primaryContactId: string | null }
// Nový lead při předání (ADR-313). Zdroj je vždy marketing (ADR-317), vlastníka přidělí automatizace CRM.
export type CrmLeadInput = { firstName: string | null; lastName: string; email: string; locale: string | null; custom: Record<string, unknown> }
// Zápis polí spravovaných integrací (ADR-235). not_found záznam neexistuje nebo je mimo rozsah klienta.
export type CustomWriteResult = 'written' | 'not_found'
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
  // Obchod po události deal.created nebo deal.stage_changed, null mimo rozsah klienta (404).
  getDeal(id: string): Promise<CrmDeal | null>
  // Nový lead se zdrojem marketing s klíčem idempotence z odběratele a předání. Vrací id leadu i při opakování.
  createLead(input: CrmLeadInput, idempotencyKey: string): Promise<{ id: string }>
  // Zápis vlastních polí kontaktu nebo leadu s If-Match. Při 412 záznam dočte a zapíše znovu, protože pole vlastní jen
  // Marketing a nic nepřepíše (docs/integrace/pole-spravovana-integraci.md).
  writeCustom(type: CrmType, id: string, custom: Record<string, unknown>): Promise<CustomWriteResult>
}

const WRITE_ATTEMPTS = 3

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
// observe dostane metodu a stav odpovědi (třída nebo přesně 429, error bez odpovědi) pro marketing_crm_requests_total.
export type CrmCallObserver = (method: string, status: string) => void
const statusLabel = (status: number) => (status === 429 ? '429' : `${Math.floor(status / 100)}xx`)

export function httpCrmClient(conn: CrmConnection, fetcher: typeof fetch = fetch, observe: CrmCallObserver = () => {}): CrmClient {
  let token: { value: string; until: number } | null = null

  const accessToken = async (): Promise<string> => {
    if (token && token.until > Date.now()) return token.value
    const res = await fetcher(conn.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: conn.clientId, client_secret: conn.clientSecret }),
      signal: AbortSignal.timeout(conn.timeoutMs),
    }).catch((e: unknown) => {
      if (e instanceof OutboundDeferred) throw new RetryableError(`crm_deferred_${e.reason}`, Math.max(1, Math.ceil((e.waitMs ?? 5000) / 1000)), true)
      throw new RetryableError('crm_token_unavailable')
    })
    if (!res.ok) throw new RetryableError(`crm_token_${res.status}`)
    const body = (await res.json()) as { access_token?: string; expires_in?: number }
    if (!body.access_token) throw new RetryableError('crm_token_invalid')
    token = { value: body.access_token, until: Date.now() + Math.max(10, (body.expires_in ?? 60) - 30) * 1000 }
    return token.value
  }

  // allow jsou stavy, které volající řeší sám (409 potvrzení výmazu, 412 zápisu s If-Match).
  const call = async (method: string, path: string, body?: unknown, extra: Record<string, string> = {}, retried = false, allow: number[] = []): Promise<Response | null> => {
    const res = await fetcher(conn.baseUrl + path, {
      method,
      headers: { Authorization: `Bearer ${await accessToken()}`, Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...extra },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(conn.timeoutMs),
    }).catch((e: unknown) => {
      // Brána odchozích volání volání neodeslala, protože CRM hlásí vyčerpanou kvótu klienta (ADR-324).
      if (e instanceof OutboundDeferred) throw new RetryableError(`crm_deferred_${e.reason}`, Math.max(1, Math.ceil((e.waitMs ?? 5000) / 1000)), true)
      observe(method, 'error')
      throw new RetryableError('crm_unavailable')
    })
    observe(method, statusLabel(res.status))
    if (res.status === 401 && !retried) {
      token = null
      return call(method, path, body, extra, true, allow)
    }
    if (res.status === 404) return null
    if (res.status === 429 || res.status === 503) {
      const ra = Number(res.headers.get('retry-after'))
      // 429 znamená, že CRM požadavek nezpracovalo kvůli kvótě klienta. Je to odklad, ne neúspěšný pokus, jinak by
      // trvalé omezení poslalo zprávy do dead letter. Sdílené čekání pro další volání zapsala brána (ADR-324).
      throw new RetryableError(`crm_${res.status}`, Number.isFinite(ra) && ra > 0 ? ra : null, res.status === 429)
    }
    if (res.status >= 500) throw new RetryableError(`crm_${res.status}`)
    if (allow.includes(res.status)) return res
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
      const related = input.leadId ? { lead_id: input.leadId } : input.contactId ? { contact_id: input.contactId } : null
      if (!related) throw new PermanentError('crm_task_without_record')
      const res = await call('POST', '/v1/tasks', { title: input.title, due_at: input.dueAt, assignee_id: input.assigneeId, related }, { 'Idempotency-Key': idempotencyKey })
      if (!res) throw new PermanentError('crm_404')
    },
    async getDeal(id) {
      const res = await call('GET', `/v1/deals/${encodeURIComponent(id)}`)
      if (!res) return null
      const r = (await res.json()) as Record<string, unknown>
      if (typeof r.id !== 'string' || typeof r.version !== 'number' || !(DEAL_STATUSES as readonly unknown[]).includes(r.status)) throw new PermanentError('crm_invalid_deal')
      return { id: r.id, version: r.version, status: r.status as CrmDeal['status'], primaryContactId: typeof r.primary_contact_id === 'string' ? r.primary_contact_id : null }
    },
    async createLead(input, idempotencyKey) {
      const body: Record<string, unknown> = { last_name: input.lastName, email: input.email, source: 'marketing', custom: input.custom }
      if (input.firstName) body.first_name = input.firstName
      if (input.locale && LOCALE_PATTERN.test(input.locale)) body.preferred_locale = input.locale
      const res = await call('POST', '/v1/leads', body, { 'Idempotency-Key': idempotencyKey })
      if (!res) throw new PermanentError('crm_404')
      const r = (await res.json()) as { lead?: { id?: unknown } }
      if (typeof r.lead?.id !== 'string') throw new PermanentError('crm_invalid_lead')
      return { id: r.lead.id }
    },
    async writeCustom(type, id, custom) {
      for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
        const current = await call('GET', `${PATHS[type]}/${encodeURIComponent(id)}`)
        if (!current) return 'not_found'
        const r = (await current.json()) as { version?: unknown }
        if (typeof r.version !== 'number') throw new PermanentError('crm_invalid_record')
        const res = await call('PATCH', `${PATHS[type]}/${encodeURIComponent(id)}`, { custom }, { 'If-Match': `"${r.version}"` }, false, [412])
        if (!res) return 'not_found'
        if (res.status !== 412) return 'written'
      }
      // Záznam se mezi čtením a zápisem měnil pořád dokola. Outbox zápis zopakuje s odstupem.
      throw new RetryableError('crm_412')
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
      const res = await call('POST', `/v1/erasure-notices/${encodeURIComponent(requestId)}/confirmation`, { counts }, { 'Idempotency-Key': requestId }, false, [409])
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
