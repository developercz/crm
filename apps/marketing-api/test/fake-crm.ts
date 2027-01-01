import { RetryableError } from '../src/platform/problem.js'
import { PermanentError } from '../src/platform/problem.js'
import type { CrmActivity, CrmClient, CrmDeal, CrmLeadInput, CrmNoteInput, CrmRecord, CrmTaskInput, CrmUser, CustomFieldInfo, CustomWriteResult, ErasureConfirmation, ErasureNotice, RecordFieldInfo } from '../src/modules/crm_connector/client.js'
import type { CrmType } from '../src/modules/audience/index.js'

// Náhradní CRM pro testy portu klienta podle veřejného kontraktu CRM v1.57. Drží záznamy a oznámení výmazu, umí výpadek
// a stránkování podle updated_since (ADR-232 až ADR-234).
export class FakeCrm implements CrmClient {
  readonly records = new Map<string, CrmRecord & { updatedAt: Date }>()
  readonly confirmations: { requestId: string; counts: ErasureConfirmation }[] = []
  readonly notices = new Map<string, ErasureNotice>()
  readonly listCalls: { type: CrmType; updatedSince: Date | null; cursor: string | null }[] = []
  down = false
  // Potvrzení výmazu selže jako při výpadku CRM, ostatní volání projdou.
  failConfirm = false
  pageSize = 2

  // Pole entit a metadata vlastních polí pro katalog mapování (ADR-265). failCatalog simuluje výpadek čtení katalogu.
  readonly recordFields: Record<CrmType, RecordFieldInfo[]> = { contact: [], lead: [] }
  readonly customFields: Record<CrmType, CustomFieldInfo[]> = { contact: [], lead: [] }
  failCatalog = false

  put(r: Omit<CrmRecord, 'firstName' | 'lastName' | 'ownerId' | 'legalEntityId' | 'status' | 'mergedIntoId' | 'anonymized' | 'preferredLocale' | 'raw'> & Partial<CrmRecord>, updatedAt = new Date()) {
    const full: CrmRecord & { updatedAt: Date } = { firstName: null, lastName: null, ownerId: null, legalEntityId: 'e0000000-0000-4000-8000-000000000001', status: 'active', mergedIntoId: null, anonymized: false, preferredLocale: null, raw: {}, ...r, updatedAt }
    this.records.set(`${r.type}:${r.id}`, full)
    return full
  }

  private check() {
    if (this.down) throw new RetryableError('crm_unavailable')
  }

  async get(type: CrmType, id: string) {
    this.check()
    const r = this.records.get(`${type}:${id}`)
    if (!r) return null
    const { updatedAt: _u, ...rest } = r
    return rest
  }

  async listChanged(type: CrmType, opts: { updatedSince: Date | null; cursor: string | null; limit: number }) {
    this.check()
    this.listCalls.push({ type, updatedSince: opts.updatedSince, cursor: opts.cursor })
    const all = [...this.records.values()].filter((r) => r.type === type && (!opts.updatedSince || r.updatedAt >= opts.updatedSince)).sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime() || a.id.localeCompare(b.id))
    const start = opts.cursor ? Number(opts.cursor) : 0
    const items = all.slice(start, start + this.pageSize).map(({ updatedAt: _u, ...rest }) => rest)
    return { items, nextCursor: start + this.pageSize < all.length ? String(start + this.pageSize) : null }
  }

  notice(id: string, status: ErasureNotice['status'], records: ErasureNotice['records'], extra: Partial<ErasureNotice> = {}) {
    const n: ErasureNotice = { id, status, releaseCause: null, records, confirmationStatus: status === 'released' ? 'not_required' : 'pending', updatedAt: new Date().toISOString(), ...extra }
    this.notices.set(id, n)
    return n
  }

  async getErasureNotice(id: string) {
    this.check()
    return this.notices.get(id) ?? null
  }

  async listErasureNotices(opts: { updatedSince: Date | null; cursor: string | null; limit: number }) {
    this.check()
    const all = [...this.notices.values()].filter((n) => !opts.updatedSince || new Date(n.updatedAt) >= opts.updatedSince)
    return { items: all, nextCursor: null }
  }

  async getRecordFields(type: CrmType) {
    this.check()
    if (this.failCatalog) throw new RetryableError('crm_503')
    return structuredClone(this.recordFields[type])
  }

  async getCustomFieldSchema(type: CrmType) {
    this.check()
    if (this.failCatalog) throw new RetryableError('crm_503')
    return structuredClone(this.customFields[type])
  }

  // Potvrzení jen u completed a jen jednou jako v CRM (ADR-233).
  async confirmErasure(requestId: string, counts: ErasureConfirmation) {
    this.check()
    if (this.failConfirm) throw new RetryableError('crm_unavailable')
    const n = this.notices.get(requestId)
    if (!n || n.status !== 'completed') throw new Error('crm_409')
    if (n.confirmationStatus === 'confirmed') return
    n.confirmationStatus = 'confirmed'
    this.confirmations.push({ requestId, counts })
  }

  // Aktivity, uživatelé a zápisy úkolů a poznámek z kroků řad (ADR-306). Idempotence podle klíče jako v CRM: opakovaný
  // požadavek se stejným klíčem nezaloží druhý záznam. failWrites simuluje trvalé odmítnutí (422).
  readonly activities = new Map<string, CrmActivity>()
  users: CrmUser[] = []
  readonly tasks = new Map<string, CrmTaskInput>()
  readonly notes = new Map<string, CrmNoteInput>()
  writeCalls = 0
  failWrites = false

  async getActivity(id: string) {
    this.check()
    return this.activities.get(id) ?? null
  }

  async listUsers() {
    this.check()
    return structuredClone(this.users)
  }

  async createTask(input: CrmTaskInput, key: string) {
    this.writeCalls++
    this.check()
    if (this.failWrites) throw new PermanentError('crm_422')
    if (!this.tasks.has(key)) this.tasks.set(key, input)
  }

  async createNote(input: CrmNoteInput, key: string) {
    this.writeCalls++
    this.check()
    if (this.failWrites) throw new PermanentError('crm_422')
    if (!this.notes.has(key)) this.notes.set(key, input)
  }

  // Obchody, nové leady z předání a zápisy polí spravovaných integrací (ADR-313, ADR-314). Nový lead se stejným klíčem
  // idempotence vrátí stejné id. failCustom simuluje trvalé odmítnutí zápisu (409).
  readonly deals = new Map<string, CrmDeal>()
  readonly createdLeads = new Map<string, { id: string; input: CrmLeadInput }>()
  readonly customWrites: { type: CrmType; id: string; custom: Record<string, unknown> }[] = []
  failCustom = false

  async getDeal(id: string) {
    this.check()
    return this.deals.get(id) ?? null
  }

  async createLead(input: CrmLeadInput, key: string) {
    this.writeCalls++
    this.check()
    if (this.failWrites) throw new PermanentError('crm_422')
    const existing = this.createdLeads.get(key)
    if (existing) return { id: existing.id }
    const id = crypto.randomUUID()
    this.createdLeads.set(key, { id, input: structuredClone(input) })
    this.put({ type: 'lead', id, version: 1, email: input.email, lastName: input.lastName, firstName: input.firstName, status: 'new', raw: { custom: input.custom } })
    return { id }
  }

  async writeCustom(type: CrmType, id: string, custom: Record<string, unknown>): Promise<CustomWriteResult> {
    this.writeCalls++
    this.check()
    if (this.failCustom) throw new PermanentError('crm_409')
    const r = this.records.get(`${type}:${id}`)
    if (!r) return 'not_found'
    r.version++
    r.raw = { ...r.raw, custom: { ...((r.raw.custom as Record<string, unknown>) ?? {}), ...custom } }
    this.customWrites.push({ type, id, custom: structuredClone(custom) })
    return 'written'
  }
}
