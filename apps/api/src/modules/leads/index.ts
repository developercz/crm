import { randomUUID } from 'node:crypto'
import type { Selectable } from 'kysely'
import { implement, replayById, type ModuleDefinition, type PortResolver, type RequestContext } from '../../platform/modules.js'
import type { Database, Db, Tx } from '../../platform/db.js'
import { msg, problems } from '../../platform/problem.js'
import { etag, requireVersion } from '../../platform/http.js'
import { sortedPage, type SortSpec } from '../../platform/sort.js'
import { recordChange } from '../../platform/change.js'
import { writeAudit } from '../../platform/audit.js'
import { ownerInactiveCondition, requireActiveUsers, userTimeZone } from '../../platform/users.js'
import { auditImported, originColumns, originOf, type ImportWriter, type RecordOrigin } from '../../platform/origin.js'
import type { Handler } from '../../platform/events.js'
import { isActiveReasonCode } from '../settings/index.js'
import { CORE_ERASURE_PHASE, accountForWrite, accountNames, contactForWrite, insertAccount, insertContact, legalEntityCalendar, resolveLegalEntity } from '../core/index.js'
import { deadlineAt, type TimeBasis } from '../../platform/business-time.js'
import type { PolicyReader } from '../../platform/policies.js'
import { requireAllowedCurrency } from '../../platform/money.js'
import { mergeCustomValues, withCustomFields, type MergeChoice } from '../../platform/custom-fields.js'
import { changesBetween, recordCustomValueChanges } from '../../platform/custom-value-history.js'
import { mappedCustomValues } from '../../platform/conversion-mapping.js'
import { firstOpenStage, insertDeal, teamPipeline } from '../deals/index.js'
import { convertedDealsPort } from '../deals/ports.js'
import { currentTeam } from '../org/index.js'
import { allLeadPorts, leadDuplicatesPort, leadProcessesPort } from './ports.js'
import { convertedDealIds, eraseLeads } from './erasure.js'
import { leadSearch } from './search.js'
import { leadLookup, leadReport } from './report.js'

// Sloupce, podle kterých jde seznam řadit (ADR-125).
export const LEAD_SORT: SortSpec = { columns: {
    last_name: { ref: 'last_name', type: 'text', nullable: false },
    company_name: { ref: 'company_name', type: 'text', nullable: true },
    first_response_due_at: { ref: 'first_response_due_at', type: 'timestamptz', nullable: false },
    created_at: { ref: 'created_at', type: 'timestamptz', nullable: false },
    // Synchronizace integrací s filtrem updated_since (ADR-234).
    updated_at: { ref: 'updated_at', type: 'timestamptz', nullable: false },
  }, default: '-created_at' }

type Row = Selectable<Database['leads.leads']>
type Status = 'new' | 'contacted' | 'qualified' | 'disqualified' | 'converted'

// Povolené přechody (ADR-31, ADR-44, ADR-69). Do converted vede jen /convert.
const TRANSITIONS: Record<Status, Status[]> = {
  new: ['contacted', 'qualified', 'disqualified'],
  contacted: ['qualified', 'disqualified'],
  qualified: ['disqualified'],
  disqualified: ['new'],
  converted: [],
}

const OPEN_STATUSES: Status[] = ['new', 'contacted', 'qualified']

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null)
const opt = <K extends string>(key: K, value: string | null) => (value !== null ? { [key]: value } : {})

function toLead(r: Row) {
  return {
    id: r.id,
    ...opt('first_name', r.first_name),
    last_name: r.last_name,
    ...opt('company_name', r.company_name),
    email: r.email,
    phone: r.phone,
    source: r.source,
    status: r.status,
    legal_entity_id: r.legal_entity_id,
    owner_id: r.owner_id,
    disqualification_reason_code: r.disqualification_reason_code,
    disqualification_note: r.disqualification_note,
    first_response_due_at: iso(r.first_response_due_at),
    merged_into_id: r.merged_into_id,
    anonymized_at: iso(r.anonymized_at),
    erasure_pending: r.erasure_pending,
    converted_account_id: r.converted_account_id,
    converted_contact_id: r.converted_contact_id,
    converted_deal_id: r.converted_deal_id,
    preferred_locale: r.preferred_locale ?? null,
    custom: (r.custom ?? {}) as Record<string, unknown>,
    origin: originOf(r),
    updated_at: iso(r.updated_at),
    version: r.version,
  }
}

// Lead bez vlastníka vidí všichni s crm:leads:read, aby si ho mohli převzít (ADR-104).
async function inScope(ctx: RequestContext, ownerId: string | null) {
  if (ownerId === null) return true
  const owners = await ctx.visibleOwners()
  return owners === null || owners.includes(ownerId)
}

async function loadVisible(ctx: RequestContext, id: string, forUpdate: boolean): Promise<Row> {
  let q = ctx.db.selectFrom('leads.leads').selectAll().where('id', '=', id)
  if (forUpdate) q = q.forUpdate()
  const row = await q.executeTakeFirst()
  if (!row) throw problems.notFound()
  if (!(await inScope(ctx, row.owner_id)) && !(await ctx.scopeAllowed('lead', row.id))) throw problems.notFound()
  return row
}

function assertWritable(row: Row) {
  if (row.erasure_pending) throw problems.conflict(msg('api.leads.na_lead_bezi_zadost'))
  if (row.anonymized_at) throw problems.subjectAnonymized(msg('api.leads.lead_je_anonymizovany'))
  if (row.merged_into_id) throw problems.conflict(msg('api.leads.lead_je_slouceny_do'))
  if (row.status === 'converted') throw problems.invalidTransition(msg('api.leads.konvertovany_lead_nelze_menit'))
}

// Veřejné API leadů pro modul podprocesů (ADR-35).
// locked je zámek běžící žádosti o výmaz (ADR-83), anonymized dokončená anonymizace (ADR-59). mergedIntoId je lead, do kterého
// byl tento sloučen (ADR-68). Na sloučený lead nová data nevznikají a volající zápis odmítne s 409 conflict (ADR-172).
// legalEntityId určuje kalendář lhůt podprocesů leadu (ADR-178).
export type ParentInfo = { ownerId: string | null; locked: boolean; anonymized: boolean; mergedIntoId: string | null; closed: boolean; name: string | null; legalEntityId: string }

async function readLeadInfo(db: Db | Tx, id: string, forShare: boolean): Promise<ParentInfo | null> {
  let q = db.selectFrom('leads.leads').select(['owner_id', 'erasure_pending', 'anonymized_at', 'merged_into_id', 'status', 'first_name', 'last_name', 'legal_entity_id']).where('id', '=', id)
  if (forShare) q = q.forShare()
  const r = await q.executeTakeFirst()
  if (!r) return null
  // Jméno pro zobrazení ve frontě podprocesů. Anonymizovaný lead jméno nemá (ADR-59, ADR-115).
  const name = r.anonymized_at ? null : [r.first_name, r.last_name].filter(Boolean).join(' ')
  return { ownerId: r.owner_id, locked: r.erasure_pending, anonymized: !!r.anonymized_at, mergedIntoId: r.merged_into_id, closed: r.status === 'converted' || !!r.anonymized_at || !!r.merged_into_id, name, legalEntityId: r.legal_entity_id }
}

export async function leadInfo(db: Db | Tx, id: string): Promise<ParentInfo | null> {
  return readLeadInfo(db, id, false)
}

// Stav leadu pro zápis navázaných dat (aktivita, příloha, úkol, podproces, vazba, ADR-89, ADR-170). Sdílený zámek řádku
// platí do konce transakce zápisu, takže zámek výmazu, anonymizace i sloučení počkají na jeho konec a souběžný zápis
// uvidí jejich výsledek (ADR-172).
export async function leadForWrite(tx: Tx, id: string): Promise<ParentInfo | null> {
  return readLeadInfo(tx, id, true)
}

// Lead z běhu importu (ADR-143). Zdroj leadu je import a stav určuje mapování fází zdroje. Do converted lead nevzniká,
// konverze patří jen /convert. Kvalifikovaný lead musí mít vlastníka a diskvalifikovaný aktivní důvod z číselníku (ADR-47).
// first_response_due_at je okamžik založení plus lead_first_response_hours jako u leadu z API (ADR-105).
// Lead se stejným původem se nezakládá znovu. Nepublikuje lead.created (ADR-143).
// Lhůta první reakce (ADR-105, ADR-178): lead_first_response_hours od založení podle lead_first_response_time_basis.
// Pracovní čas se počítá podle kalendáře subjektu leadu v pásmu vlastníka, bez vlastníka nebo bez jeho volby v pásmu subjektu.
// Obě politiky se čtou při založení a lhůta se pak nemění, takže změna politiky ani kalendáře nepůsobí zpětně.
async function firstResponseDue(tx: Tx, policies: Pick<PolicyReader, 'get'>, now: Date, legalEntityId: string, ownerId: string | null): Promise<Date> {
  const hours = await policies.get<number>('lead_first_response_hours')
  const basis = await policies.get<TimeBasis>('lead_first_response_time_basis')
  if (basis === 'elapsed') return deadlineAt(now, hours, basis, null)
  const zone = ownerId ? await userTimeZone(tx, ownerId) : null
  return deadlineAt(now, hours, basis, await legalEntityCalendar(tx, legalEntityId), zone)
}

export type ImportedLeadStatus = 'new' | 'contacted' | 'qualified' | 'disqualified'
export async function importLead(
  w: ImportWriter,
  b: { first_name: string | null; last_name: string; company_name: string | null; email: string | null; phone: string | null; owner_id: string | null; status: ImportedLeadStatus; disqualification_reason_code: string | null; custom?: Record<string, unknown>; preferred_locale?: string | null },
  origin: RecordOrigin,
): Promise<{ result: 'created'; id: string; view: () => Promise<Record<string, unknown>> } | { result: 'existing'; id: string }> {
  const existing = await w.tx.selectFrom('leads.leads').select('id').where('origin_system', '=', origin.system).where('origin_object', '=', origin.object).where('origin_id', '=', origin.id).executeTakeFirst()
  if (existing) return { result: 'existing', id: existing.id }
  if (b.owner_id) await requireActiveUsers(w.tx, [{ field: 'owner_id', id: b.owner_id }])
  if (b.status === 'qualified' && !b.owner_id) throw problems.invalidTransition(msg('api.leads.kvalifikace_vyzaduje_vlastnika_leadu'))
  if (b.status === 'disqualified' && !(b.disqualification_reason_code && (await isActiveReasonCode(w.tx, 'lead_disqualification', b.disqualification_reason_code)))) {
    throw problems.validation([{ field: 'disqualification_reason_code', message: msg('api.leads.neznamy_nebo_neaktivni_kod') }])
  }
  const now = new Date()
  const id = randomUUID()
  const row = await w.tx
    .insertInto('leads.leads')
    .values({
      id,
      first_name: b.first_name,
      last_name: b.last_name,
      company_name: b.company_name,
      email: b.email,
      phone: b.phone,
      source: 'import',
      status: b.status,
      legal_entity_id: w.legalEntityId,
      owner_id: b.owner_id,
      disqualification_reason_code: b.status === 'disqualified' ? b.disqualification_reason_code : null,
      disqualification_note: null,
      first_response_due_at: await firstResponseDue(w.tx, w.policies, now, w.legalEntityId, b.owner_id),
      merged_into_id: null,
      anonymized_at: null,
      erasure_pending: false,
      converted_account_id: null,
      converted_contact_id: null,
      converted_deal_id: null,
      preferred_locale: b.preferred_locale ?? null,
      custom: JSON.stringify(b.custom ?? {}),
      version: 1,
      created_at: now,
      updated_at: now,
      ...originColumns(origin),
    })
    .returningAll()
    .executeTakeFirstOrThrow()
  await auditImported(w, 'lead.imported', 'lead', id, withCustomFields(Object.keys(b).filter((k) => b[k as keyof typeof b] !== null), Object.keys(b.custom ?? {})))
  return { result: 'created', id, view: async () => toLead(row) }
}

// Leady podle původu ve zdroji, sloučené převedené na přeživší (ADR-68).
export async function leadsByOrigin(tx: Tx, system: string, object: string, ids: string[]): Promise<Map<string, { id: string; active: boolean; locked: boolean; anonymized: boolean }>> {
  const out = new Map<string, { id: string; active: boolean; locked: boolean; anonymized: boolean }>()
  if (!ids.length) return out
  const cols = ['id', 'merged_into_id', 'status', 'erasure_pending', 'anonymized_at'] as const
  const rows = await tx.selectFrom('leads.leads').select([...cols, 'origin_id']).where('origin_system', '=', system).where('origin_object', '=', object).where('origin_id', 'in', ids).execute()
  for (const r of rows) {
    let current: Pick<Row, (typeof cols)[number]> = r
    for (let hops = 0; current.merged_into_id && hops < 10; hops++) {
      current = await tx.selectFrom('leads.leads').select([...cols]).where('id', '=', current.merged_into_id).executeTakeFirstOrThrow()
    }
    out.set(r.origin_id!, { id: current.id, active: current.status !== 'converted' && !current.merged_into_id && !current.anonymized_at, locked: current.erasure_pending, anonymized: !!current.anonymized_at })
  }
  return out
}

// Původ zahrnutých leadů pro výmaz v modulu import (ADR-107).
export async function leadOrigins(tx: Tx, ids: string[]): Promise<RecordOrigin[]> {
  if (!ids.length) return []
  const rows = await tx.selectFrom('leads.leads').select(['origin_system', 'origin_object', 'origin_id']).where('id', 'in', ids).where('origin_system', 'is not', null).execute()
  return rows.map((r) => originOf(r)!)
}

export { leadNode, leadsMergedInto, leadsConvertedTo, erasureDealIds, setLeadsErasurePending, type LeadNode } from './erasure.js'

// ---------- vyhledávání pro deduplikaci (ADR-68) ----------

export async function leadSnapshot(db: Db | Tx, id: string) {
  return db.selectFrom('leads.leads').select(['id', 'first_name', 'last_name', 'company_name', 'email', 'phone', 'owner_id']).where('id', '=', id).executeTakeFirst()
}

export async function leadMatches(db: Db | Tx, id: string): Promise<{ id: string; score: number }[]> {
  const l = await leadSnapshot(db, id)
  if (!l || (!l.email && !l.phone)) return []
  const rows = await db
    .selectFrom('leads.leads')
    .select(['id', 'email', 'phone'])
    .where('status', '!=', 'converted')
    .where('merged_into_id', 'is', null)
    .where('anonymized_at', 'is', null)
    .where('id', '!=', id)
    .where((eb) => eb.or([...(l.email ? [eb(eb.fn('lower', ['email']), '=', l.email.toLowerCase())] : []), ...(l.phone ? [eb('phone', '=', l.phone)] : [])]))
    .execute()
  return rows.map((r) => ({ id: r.id, score: l.email && r.email?.toLowerCase() === l.email.toLowerCase() ? 1 : 0.9 }))
}

// Sloučení leadů (ADR-68, ADR-82). Konvertovaný, anonymizovaný, sloučený nebo zamčený lead sloučit nelze (ADR-171).
// Přeživší si ponechá stav a vlastníka, prázdná pole doplní ze sloučeného.
export async function mergeLeads(ctx: RequestContext, survivorId: string, mergedId: string, choices?: Record<string, MergeChoice>) {
  const tx = ctx.db as Tx
  const ids = survivorId < mergedId ? [survivorId, mergedId] : [mergedId, survivorId]
  const rows = []
  for (const id of ids) rows.push(await tx.selectFrom('leads.leads').selectAll().where('id', '=', id).forUpdate().executeTakeFirst())
  const s = rows.find((r) => r?.id === survivorId)
  const m = rows.find((r) => r?.id === mergedId)
  if (!s || !m) throw problems.notFound()
  for (const r of [s, m]) {
    if (r.erasure_pending) throw problems.conflict(msg('api.leads.lead_je_zamceny_zadosti'))
    // Anonymizovaný lead vrací 409 subject-anonymized jako každý zápis k němu (ADR-170, ADR-171).
    if (r.anonymized_at) throw problems.subjectAnonymized(msg('api.leads.anonymizovany_lead_nelze_sloucit'))
    if (r.status === 'converted' || r.merged_into_id) throw problems.conflict(msg('api.leads.lead_je_konvertovany_nebo_slouceny'))
  }
  await tx.updateTable('leads.leads').set({ merged_into_id: s.id, version: m.version + 1, updated_at: new Date() }).where('id', '=', m.id).execute()
  const fills: Record<string, unknown> = {}
  for (const k of ['first_name', 'company_name', 'email', 'phone', 'owner_id', 'preferred_locale'] as const) if (s[k] === null && m[k] !== null) fills[k] = m[k]
  // Vlastní pole přeživšího a historie se zdrojem merge (ADR-205, ADR-207).
  const before = (s.custom ?? {}) as Record<string, unknown>
  const custom = await mergeCustomValues(tx, ctx.policies, 'lead', before, (m.custom ?? {}) as Record<string, unknown>, choices)
  await recordCustomValueChanges(tx, { entity: 'lead', recordId: s.id, changes: changesBetween(before, custom.values, custom.changed), source: 'merge', actorId: ctx.principal.id })
  if (custom.changed.length) fills.custom = JSON.stringify(custom.values)
  const version = s.version + 1
  await tx.updateTable('leads.leads').set({ ...fills, version, updated_at: new Date() }).where('id', '=', s.id).execute()
  await ctx.events.write(tx, { type: 'lead.merged', aggregateType: 'lead', aggregateId: s.id, aggregateVersion: version, actor: { type: 'user', id: ctx.principal.id }, correlationId: ctx.correlationId, data: { survivor_id: s.id, merged_id: m.id } })
}

// První zaznamenaný kontakt přepne nový lead do contacted (ADR-44). Poznámka se za kontakt nepočítá.
const firstContact: Handler = {
  name: 'leads.first_contact',
  types: ['activity.created'],
  async handle(event, { db, events }) {
    const data = event.data as { lead_id: string | null; kind: string }
    if (!data.lead_id || !['call', 'email', 'meeting'].includes(data.kind)) return
    await db.transaction().execute(async (tx) => {
      const lead = await tx.selectFrom('leads.leads').selectAll().where('id', '=', data.lead_id!).forUpdate().executeTakeFirst()
      if (!lead || lead.status !== 'new' || lead.erasure_pending || lead.anonymized_at || lead.merged_into_id) return
      const version = lead.version + 1
      await tx.updateTable('leads.leads').set({ status: 'contacted', version, updated_at: new Date() }).where('id', '=', lead.id).execute()
      await events.write(tx, {
        type: 'lead.status_changed',
        aggregateType: 'lead',
        aggregateId: lead.id,
        aggregateVersion: version,
        actor: { type: 'system', id: null },
        correlationId: event.correlation_id,
        causationId: event.event_id,
        data: { lead_id: lead.id, from_status: 'new', to_status: 'contacted', reason_code: null },
      })
      await writeAudit(tx, { actorType: 'system', actorId: null, action: 'lead.status_changed', entityType: 'lead', entityId: lead.id, changedFields: ['status'], reason: 'první kontakt (ADR-44)', correlationId: event.correlation_id })
    })
  },
}

export function createLeadsModule(ports: PortResolver): ModuleDefinition {
  return {
    id: 'leads',
    category: 'domain',
    dependsOn: ['platform', 'org', 'settings', 'core', 'deals'],
    migrations: 'leads',
    ports: allLeadPorts,
    implements: [implement(convertedDealsPort, convertedDealIds)],
    search: [leadSearch],
    reportSources: [leadReport],
    reportLookups: [leadLookup],
    personalData: true,
    // Modul vlastní subjekt lead, proto poslední fáze výmazu spolu s jádrem (ADR-67).
    erasurePhase: CORE_ERASURE_PHASE,
    // Klasifikace sloupců pro anonymizaci kopie databáze v sandboxu (ADR-213).
    anonymization: {
      personal: {
        'leads.leads.company_name': 'company',
        'leads.leads.custom': { custom: 'lead' },
        'leads.leads.disqualification_note': 'text',
        'leads.leads.email': 'email',
        'leads.leads.first_name': 'first_name',
        'leads.leads.last_name': 'last_name',
        'leads.leads.phone': 'phone',
      },
      safe: [
        'leads.leads.disqualification_reason_code',
        'leads.leads.origin_id',
        'leads.leads.origin_object',
        'leads.leads.origin_system',
        'leads.leads.preferred_locale',
        'leads.leads.source',
        'leads.leads.status',
      ],
    },
    erase: eraseLeads,
    eventHandlers: [firstContact],
    // Odkazy z konverze na sloučenou firmu nebo kontakt se přepojí na přeživší (ADR-82).
    async mergeParticipant(ctx, entity, mergedId, survivorId) {
      const tx = ctx.db as Tx
      // Změna odkazu je změna leadu, updated_at ji ukáže synchronizaci integrací (ADR-234).
      if (entity === 'account') await tx.updateTable('leads.leads').set({ converted_account_id: survivorId, updated_at: new Date() }).where('converted_account_id', '=', mergedId).execute()
      if (entity === 'contact') await tx.updateTable('leads.leads').set({ converted_contact_id: survivorId, updated_at: new Date() }).where('converted_contact_id', '=', mergedId).execute()
    },
    // Opakování podle klíče idempotence čte aktuální stav leadu (ADR-142). Identifikátory složených odpovědí jdou z result_ids,
    // takže opakování vrátí stejné identifikátory jako první odpověď.
    replays: {
      createLead: {
        ref: (body) => ({ resourceId: body.lead.id, resultIds: { duplicate_candidate_ids: body.duplicate_candidate_ids } }),
        read: 'getLead',
        compose: (lead, ref) => ({ lead, duplicate_candidate_ids: ref.resultIds!.duplicate_candidate_ids }),
      },
      changeLeadStatus: replayById('getLead'),
      convertLead: {
        ref: (body) => ({
          resourceId: body.lead.id,
          resultIds: {
            account_id: body.account_id,
            contact_id: body.contact_id,
            deal_id: body.deal_id,
            transferred_process_ids: body.transferred_process_ids,
            cancelled_process_ids: body.cancelled_process_ids,
            // Opakování vrátí stejný seznam nepřenesených polí jako první odpověď, uložený jako kódy entita:klíč.
            custom_fields_not_transferred: (body.custom_fields_not_transferred as { entity: string; key: string }[]).map((n) => `${n.entity}:${n.key}`),
          },
        }),
        read: 'getLead',
        compose: (lead, ref) => {
          const { custom_fields_not_transferred: codes, ...ids } = ref.resultIds ?? {}
          return { lead, ...ids, custom_fields_not_transferred: ((codes as string[] | undefined) ?? []).map((c) => ({ entity: c.split(':')[0], key: c.split(':')[1] })) }
        },
      },
    },
    operations: {
      async listLeads(ctx) {
        const limit: number = ctx.query.limit
        const owners = await ctx.visibleOwners()
        let q = ctx.db.selectFrom('leads.leads').selectAll()
        if (owners) q = q.where((eb) => eb.or([eb('owner_id', 'in', owners), eb('owner_id', 'is', null)]))
        // Filtry pohledu Leady (ADR-114). Otevřený lead je ve stavu, ze kterého může ještě přejít dál.
        if (ctx.query.status) q = q.where('status', '=', ctx.query.status)
        // Leady z konverze pro stránku firmy (ADR-124).
        if (ctx.query.converted_account_id) q = q.where('converted_account_id', '=', ctx.query.converted_account_id)
        // Změny od času pro rekonciliaci integrací (ADR-234).
        if (ctx.query.updated_since) q = q.where('updated_at', '>=', new Date(ctx.query.updated_since))
        if (ctx.query.active !== undefined) q = q.where('status', ctx.query.active ? 'in' : 'not in', OPEN_STATUSES)
        // Fronta záznamů neaktivních vlastníků k přeřazení (ADR-150).
        if (ctx.query.owner_inactive !== undefined) q = q.where(await ownerInactiveCondition(ctx.db, 'owner_id', ctx.query.owner_inactive))
        const { page, next_cursor } = await sortedPage(q, { spec: LEAD_SORT, sort: ctx.query.sort, cursor: ctx.query.cursor, limit, idRef: 'id', ctx })
        return { status: 200, body: { items: page.map(toLead), next_cursor } }
      },

      async createLead(ctx) {
        const tx = ctx.db as Tx
        const b = ctx.body
        // Vlastník leadu je nepovinný, zadaný musí být známý aktivní uživatel (ADR-138).
        if (b.owner_id) await requireActiveUsers(tx, [{ field: 'owner_id', id: b.owner_id }])
        // Bez zadaného subjektu patří lead do výchozího právního subjektu (ADR-176).
        const legalEntityId = await resolveLegalEntity(tx, b.legal_entity_id, null)
        const custom = await ctx.customFields.prepare('lead', 'create', b.custom, {})
        const now = new Date()
        const id = randomUUID()
        const row = await tx
          .insertInto('leads.leads')
          .values({
            id,
            first_name: b.first_name ?? null,
            last_name: b.last_name,
            company_name: b.company_name ?? null,
            email: b.email ?? null,
            phone: b.phone ?? null,
            source: b.source,
            status: 'new',
            legal_entity_id: legalEntityId,
            owner_id: b.owner_id ?? null,
            disqualification_reason_code: null,
            disqualification_note: null,
            first_response_due_at: await firstResponseDue(tx, ctx.policies, now, legalEntityId, b.owner_id ?? null),
            merged_into_id: null,
            anonymized_at: null,
            erasure_pending: false,
            converted_account_id: null,
            converted_contact_id: null,
            converted_deal_id: null,
            preferred_locale: b.preferred_locale ?? null,
            custom: JSON.stringify(custom.values),
            version: 1,
            created_at: now,
            updated_at: now,
          })
          .returningAll()
          .executeTakeFirstOrThrow()
        await recordChange(ctx, {
          event: { type: 'lead.created', aggregateType: 'lead', aggregateId: id, aggregateVersion: 1, data: { lead_id: id, source: row.source, owner_id: row.owner_id, legal_entity_id: row.legal_entity_id } },
          audit: { action: 'lead.created', entityType: 'lead', entityId: id, changedFields: withCustomFields(Object.keys(b), custom.changed) },
        })
        // Validační pravidla uživatelského zápisu v téže transakci (ADR-201).
        await ctx.validationRules.check('lead', 'create', null, toLead(row))
        // Kandidáti duplicit jen v rozsahu dat uživatele a bez příchozích údajů (ADR-83).
        return { status: 201, body: { lead: toLead(row), duplicate_candidate_ids: await ports.get(leadDuplicatesPort)(ctx, id) }, headers: { ETag: etag(1) } }
      },

      async getLead(ctx) {
        const row = await loadVisible(ctx, ctx.params.id, false)
        // Lead mimo rozsah dat je vidět jen výjimkou řešitele. Klient podle access ukáže jen detail (ADR-99, ADR-175).
        const access = (await inScope(ctx, row.owner_id)) ? 'scope' : 'resolver'
        return { status: 200, body: { ...toLead(row), access }, headers: { ETag: etag(row.version) } }
      },

      async updateLead(ctx) {
        const tx = ctx.db as Tx
        const row = await loadVisible(ctx, ctx.params.id, true)
        requireVersion(ctx.ifMatch, row.version)
        assertWritable(row)
        const b = ctx.body
        if (b.owner_id === null && row.status === 'qualified') {
          throw problems.invalidTransition(msg('api.leads.kvalifikovany_lead_musi_mit'))
        }
        const changes: Record<string, unknown> = {}
        for (const k of ['first_name', 'last_name', 'company_name', 'email', 'phone', 'owner_id', 'preferred_locale'] as const) {
          if (b[k] !== undefined && b[k] !== row[k]) changes[k] = b[k]
        }
        // Ověřuje se jen nový vlastník, null vlastníka neověřuje nic (ADR-138, ADR-150).
        if (changes.owner_id) await requireActiveUsers(tx, [{ field: 'owner_id', id: b.owner_id }])
        let customChanged: string[] = []
        if (b.custom !== undefined) {
          const custom = await ctx.customFields.prepare('lead', 'update', b.custom, (row.custom ?? {}) as Record<string, unknown>, { recordId: row.id })
          if (custom.changed.length) {
            changes.custom = JSON.stringify(custom.values)
            customChanged = custom.changed
          }
        }
        const changed = Object.keys(changes)
        if (!changed.length) {
          ctx.validationRules.unchanged('lead')
          return { status: 200, body: toLead(row), headers: { ETag: etag(row.version) } }
        }
        const updated = await tx
          .updateTable('leads.leads')
          .set({ ...changes, version: row.version + 1, updated_at: new Date() })
          .where('id', '=', row.id)
          .returningAll()
          .executeTakeFirstOrThrow()
        await ctx.validationRules.check('lead', 'update', toLead(row), toLead(updated))
        // Katalog nemá událost úpravy leadu, změna se jen audituje.
        await recordChange(ctx, {
          event: null,
          audit: { action: 'lead.updated', entityType: 'lead', entityId: row.id, changedFields: withCustomFields(changed, customChanged) },
        })
        return { status: 200, body: toLead(updated), headers: { ETag: etag(updated.version) } }
      },

      async changeLeadStatus(ctx) {
        const tx = ctx.db as Tx
        const row = await loadVisible(ctx, ctx.params.id, true)
        requireVersion(ctx.ifMatch, row.version)
        assertWritable(row)
        const from = row.status as Status
        const to = ctx.body.status as Status
        if (!TRANSITIONS[from].includes(to)) throw problems.invalidTransition(msg('api.leads.prechod_neni_povolen', { from, to }))
        if (from === 'disqualified' && to === 'new' && !ctx.principal.has('crm:leads:reopen')) {
          throw problems.forbidden(['crm:leads:reopen'])
        }
        if (to === 'qualified' && !row.owner_id) throw problems.invalidTransition(msg('api.leads.kvalifikace_vyzaduje_vlastnika_leadu'))
        let reasonCode: string | null = null
        if (to === 'disqualified') {
          reasonCode = ctx.body.reason_code ?? null
          if (!reasonCode) throw problems.validation([{ field: 'reason_code', message: msg('api.leads.povinne_pro_disqualified') }])
          if (!(await isActiveReasonCode(tx, 'lead_disqualification', reasonCode))) {
            throw problems.validation([{ field: 'reason_code', message: msg('api.leads.neznamy_nebo_neaktivni_kod') }])
          }
        }
        const version = row.version + 1
        const updated = await tx
          .updateTable('leads.leads')
          .set({
            status: to,
            disqualification_reason_code: to === 'disqualified' ? reasonCode : null,
            disqualification_note: to === 'disqualified' ? (ctx.body.reason ?? null) : null,
            version,
            updated_at: new Date(),
          })
          .where('id', '=', row.id)
          .returningAll()
          .executeTakeFirstOrThrow()
        await recordChange(ctx, {
          event: {
            type: 'lead.status_changed',
            aggregateType: 'lead',
            aggregateId: row.id,
            aggregateVersion: version,
            data: { lead_id: row.id, from_status: from, to_status: to, reason_code: reasonCode },
          },
          audit: { action: 'lead.status_changed', entityType: 'lead', entityId: row.id, changedFields: ['status'], reason: ctx.body.reason ?? null },
        })
        await ctx.validationRules.check('lead', 'transition', toLead(row), toLead(updated))
        return { status: 200, body: toLead(updated), headers: { ETag: etag(version) } }
      },

      async convertLead(ctx) {
        const tx = ctx.db as Tx
        const lead = await loadVisible(ctx, ctx.params.id, true)
        requireVersion(ctx.ifMatch, lead.version)
        assertWritable(lead)
        if (lead.status !== 'qualified') throw problems.invalidTransition(msg('api.leads.konvertovat_lze_jen_kvalifikovany'))
        const b = ctx.body
        const createDeal: boolean = b.create_deal ?? true
        const missing = [
          ...(!b.account_id && !ctx.principal.has('crm:accounts:write') ? ['crm:accounts:write'] : []),
          ...(!b.contact_id && !ctx.principal.has('crm:contacts:write') ? ['crm:contacts:write'] : []),
          ...(createDeal && !ctx.principal.has('crm:deals:write') ? ['crm:deals:write'] : []),
        ]
        if (missing.length) throw problems.forbidden(missing)
        // Konverze zapisuje vlastníka leadu do nové firmy, kontaktu nebo obchodu, proto musí být aktivní (ADR-138).
        // Neaktivní vlastník vrací 422 u owner_id a uživatel nejdřív změní vlastníka leadu.
        if (!b.account_id || !b.contact_id || createDeal) await requireActiveUsers(tx, [{ field: 'owner_id', id: lead.owner_id! }])
        const today = await ctx.policies.today()
        const owners = await ctx.visibleOwners()
        const visible = (ownerId: string | null) => owners === null || (ownerId !== null && owners.includes(ownerId))

        let accountId: string = b.account_id
        // Sloučená firma nebo kontakt by po konverzi nesly nová data u archivovaného záznamu (ADR-172).
        if (accountId) {
          const a = await accountForWrite(tx, accountId)
          if (!a.exists || !visible(a.ownerId)) throw problems.validation([{ field: 'account_id', message: msg('api.leads.firma_neexistuje_nebo_neni') }])
          if (a.mergedIntoId) throw problems.conflict(msg('api.leads.firma_je_sloucena'))
          if (!a.active) throw problems.validation([{ field: 'account_id', message: msg('api.leads.firma_neexistuje_nebo_neni') }])
        }
        if (b.contact_id) {
          const c = await contactForWrite(tx, b.contact_id)
          if (!c.exists || !visible(c.ownerId)) throw problems.validation([{ field: 'contact_id', message: msg('api.leads.kontakt_neexistuje_nebo_neni') }])
          // Konverze by k anonymizovanému kontaktu připojila lead, obchod a podprocesy (ADR-170).
          if (c.anonymized) throw problems.subjectAnonymized(msg('api.leads.kontakt_je_anonymizovany'))
          if (c.locked) throw problems.conflict(msg('api.leads.kontakt_je_zamceny_zadosti'))
          if (c.mergedIntoId) throw problems.conflict(msg('api.leads.kontakt_je_slouceny'))
          if (!c.active) throw problems.validation([{ field: 'contact_id', message: msg('api.leads.kontakt_neexistuje_nebo_neni') }])
        }
        if (!accountId && !lead.company_name) throw problems.validation([{ field: 'account_id', message: msg('api.leads.lead_nema_nazev_firmy') }])

        let pipelineId: string | null = null
        let stageId: string | null = null
        if (createDeal) {
          if (!b.deal_amount) throw problems.validation([{ field: 'deal_amount', message: msg('api.leads.povinne_pri_create_deal') }])
          // Měnu ověří i založení obchodu, tady dřív, než konverze založí firmu a kontakt (ADR-181).
          await requireAllowedCurrency(ctx.policies, 'deal_amount', b.deal_amount.currency)
          pipelineId = b.pipeline_id ?? (await teamPipeline(tx, await currentTeam(tx, lead.owner_id!, today)))
          if (!pipelineId) throw problems.validation([{ field: 'pipeline_id', message: msg('api.leads.zadejte_pipeline_tym_vlastnika') }])
          stageId = await firstOpenStage(tx, pipelineId)
          if (!stageId) throw problems.validation([{ field: 'pipeline_id', message: msg('api.leads.pipeline_nema_otevrenou_fazi') }])
        }

        // Aktivní podprocesy při konverzi bez obchodu řídí politika conversion_processes_without_deal (ADR-66).
        let cancelled: string[] = []
        if (!createDeal) {
          const active = await ports.get(leadProcessesPort).active(ctx, lead.id)
          if (active.length) {
            if ((await ctx.policies.get<string>('conversion_processes_without_deal')) === 'block') {
              throw problems.invalidTransition(msg('api.leads.lead_ma_aktivni_podprocesy'))
            }
            cancelled = await ports.get(leadProcessesPort).cancelActive(ctx, lead.id, 'lead_converted_without_deal')
          }
        }

        // Vlastní pole leadu podle mapování (ADR-203). Hodnotu, kterou cílové pole nepřijme, konverze vynechá a uvede v odpovědi,
        // ostatní vlastní pole nových záznamů dostanou výchozí hodnoty a povinnost se nevynucuje (ADR-197).
        const { values: mapped, skipped } = await mappedCustomValues(tx, (lead.custom ?? {}) as Record<string, unknown>)
        const notTransferred: { entity: 'account' | 'contact' | 'deal'; key: string }[] = [...skipped]
        const accepted = async (entity: 'account' | 'contact' | 'deal') => {
          const r = await ctx.customFields.filterValid(entity, mapped[entity])
          notTransferred.push(...r.rejected.map((key) => ({ entity, key })))
          return r.accepted
        }
        // Nová firma, kontakt i obchod z konverze patří do právního subjektu leadu (ADR-176).
        if (!accountId) accountId = (await insertAccount(ctx, { name: lead.company_name!, owner_id: lead.owner_id!, legal_entity_id: lead.legal_entity_id, custom: await accepted('account') }, { system: true })).id
        const contactId: string =
          b.contact_id ??
          (
            await insertContact(ctx, {
              account_id: accountId,
              first_name: lead.first_name,
              last_name: lead.last_name,
              email: lead.email,
              phone: lead.phone,
              owner_id: lead.owner_id!,
              legal_entity_id: lead.legal_entity_id,
              // Jazyk komunikace přejde z leadu na nový kontakt (ADR-238).
              preferred_locale: lead.preferred_locale ?? null,
              custom: await accepted('contact'),
            }, { system: true })
          ).id
        let dealId: string | null = null
        let transferred: string[] = []
        if (createDeal) {
          const { deal } = await insertDeal(ctx, {
            // Bez zadaného názvu nese obchod název firmy, nikdy jméno osoby z leadu (ADR-128).
            name: b.deal_name ?? lead.company_name ?? (await accountNames(tx, [accountId])).get(accountId)!,
            account_id: accountId,
            primary_contact_id: contactId,
            pipeline_id: pipelineId!,
            stage_id: stageId!,
            amount: b.deal_amount,
            owner_id: lead.owner_id!,
            legal_entity_id: lead.legal_entity_id,
            custom: await accepted('deal'),
          }, 'deal_amount', { system: true })
          dealId = deal.id
          // Přenos všech podprocesů v téže transakci, aby brány obchodu viděly i ukončený předprodej (ADR-66, ADR-73).
          transferred = await ports.get(leadProcessesPort).transfer(ctx, lead.id, deal.id)
        }

        const version = lead.version + 1
        const updated = await tx
          .updateTable('leads.leads')
          .set({ status: 'converted', converted_account_id: accountId, converted_contact_id: contactId, converted_deal_id: dealId, version, updated_at: new Date() })
          .where('id', '=', lead.id)
          .returningAll()
          .executeTakeFirstOrThrow()
        await recordChange(ctx, {
          event: {
            type: 'lead.converted',
            aggregateType: 'lead',
            aggregateId: lead.id,
            aggregateVersion: version,
            data: { lead_id: lead.id, account_id: accountId, contact_id: contactId, deal_id: dealId },
          },
          audit: { action: 'lead.converted', entityType: 'lead', entityId: lead.id, changedFields: ['status'] },
        })
        // Konverze je přechod leadu do stavu converted. Pravidla firmy, kontaktu a obchodu se nevyhodnocují, protože uživatel
        // jejich hodnoty při konverzi nezadává, uplatní se při jejich další úpravě (ADR-201).
        await ctx.validationRules.check('lead', 'transition', toLead(lead), toLead(updated))
        return {
          status: 200,
          body: {
            lead: toLead(updated),
            account_id: accountId,
            contact_id: contactId,
            deal_id: dealId,
            transferred_process_ids: transferred,
            cancelled_process_ids: cancelled,
            custom_fields_not_transferred: notTransferred,
          },
          headers: { ETag: etag(version) },
        }
      },
    },
  }
}
