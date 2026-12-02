import { randomUUID } from 'node:crypto'
import type { Selectable } from 'kysely'
import type { ModuleDefinition, RequestContext } from '../../platform/modules.js'
import type { Database, Tx } from '../../platform/db.js'
import { visibleOwners } from '../../platform/permissions.js'
import { problems } from '../../platform/problem.js'
import { decodeCursor, encodeCursor, etag, requireVersion } from '../../platform/http.js'
import { recordChange } from '../../platform/change.js'
import { isActiveReasonCode } from '../settings/index.js'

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
    version: r.version,
  }
}

// Lead bez vlastníka vidí všichni s crm:leads:read, aby si ho mohli převzít (ADR-104).
async function inScope(ctx: RequestContext, ownerId: string | null) {
  if (ownerId === null) return true
  const owners = await visibleOwners(ctx.db, ctx.principal, await ctx.policies.today())
  return owners === null || owners.includes(ownerId)
}

async function loadVisible(ctx: RequestContext, id: string, forUpdate: boolean): Promise<Row> {
  let q = ctx.db.selectFrom('leads.leads').selectAll().where('id', '=', id)
  if (forUpdate) q = q.forUpdate()
  const row = await q.executeTakeFirst()
  if (!row || !(await inScope(ctx, row.owner_id))) throw problems.notFound()
  return row
}

function assertWritable(row: Row) {
  if (row.erasure_pending) throw problems.conflict('Na lead běží žádost o výmaz (ADR-83)')
  if (row.anonymized_at) throw problems.conflict('Lead je anonymizovaný (ADR-59)')
  if (row.merged_into_id) throw problems.conflict('Lead je sloučený do jiného leadu (ADR-68)')
  if (row.status === 'converted') throw problems.invalidTransition('Konvertovaný lead nelze měnit (ADR-31)')
}

export const leadsModule: ModuleDefinition = {
  id: 'leads',
  category: 'domain',
  dependsOn: ['platform', 'org', 'settings'],
  migrations: 'leads',
  personalData: true,
  // Modul vlastní subjekt lead, proto poslední fáze výmazu spolu s jádrem (ADR-67).
  erasurePhase: 4,
  operations: {
    async listLeads(ctx) {
      const limit: number = ctx.query.limit
      const cursor = decodeCursor(ctx.query.cursor)
      const owners = await visibleOwners(ctx.db, ctx.principal, await ctx.policies.today())
      let q = ctx.db.selectFrom('leads.leads').selectAll()
      if (owners) q = q.where((eb) => eb.or([eb('owner_id', 'in', owners), eb('owner_id', 'is', null)]))
      if (cursor) {
        const t = new Date(cursor.t)
        q = q.where((eb) => eb.or([eb('created_at', '<', t), eb.and([eb('created_at', '=', t), eb('id', '<', cursor.id)])]))
      }
      const rows = await q.orderBy('created_at', 'desc').orderBy('id', 'desc').limit(limit + 1).execute()
      const page = rows.slice(0, limit)
      const last = page.at(-1)
      return {
        status: 200,
        body: {
          items: page.map(toLead),
          next_cursor: rows.length > limit && last ? encodeCursor({ t: new Date(last.created_at).toISOString(), id: last.id }) : null,
        },
      }
    },

    async createLead(ctx) {
      const tx = ctx.db as Tx
      const b = ctx.body
      const hours = await ctx.policies.get<number>('lead_first_response_hours')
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
          owner_id: b.owner_id ?? null,
          disqualification_reason_code: null,
          disqualification_note: null,
          first_response_due_at: new Date(now.getTime() + hours * 3_600_000),
          merged_into_id: null,
          anonymized_at: null,
          erasure_pending: false,
          converted_account_id: null,
          converted_contact_id: null,
          converted_deal_id: null,
          version: 1,
          created_at: now,
          updated_at: now,
        })
        .returningAll()
        .executeTakeFirstOrThrow()
      await recordChange(ctx, {
        event: { type: 'lead.created', aggregateType: 'lead', aggregateId: id, aggregateVersion: 1, data: { lead_id: id, source: row.source, owner_id: row.owner_id } },
        audit: { action: 'lead.created', entityType: 'lead', entityId: id, changedFields: Object.keys(b) },
      })
      // Kandidáty duplicit doplní modul deduplikace, jen v rozsahu dat uživatele a bez příchozích údajů (ADR-83).
      return { status: 201, body: { lead: toLead(row), duplicate_candidate_ids: [] }, headers: { ETag: etag(1) } }
    },

    async getLead(ctx) {
      const row = await loadVisible(ctx, ctx.params.id, false)
      return { status: 200, body: toLead(row), headers: { ETag: etag(row.version) } }
    },

    async updateLead(ctx) {
      const tx = ctx.db as Tx
      const row = await loadVisible(ctx, ctx.params.id, true)
      requireVersion(ctx.ifMatch, row.version)
      assertWritable(row)
      const b = ctx.body
      if (b.owner_id === null && row.status === 'qualified') {
        throw problems.invalidTransition('Kvalifikovaný lead musí mít vlastníka')
      }
      const changes: Record<string, unknown> = {}
      for (const k of ['first_name', 'last_name', 'company_name', 'email', 'phone', 'owner_id'] as const) {
        if (b[k] !== undefined && b[k] !== row[k]) changes[k] = b[k]
      }
      const changed = Object.keys(changes)
      if (!changed.length) return { status: 200, body: toLead(row), headers: { ETag: etag(row.version) } }
      const updated = await tx
        .updateTable('leads.leads')
        .set({ ...changes, version: row.version + 1, updated_at: new Date() })
        .where('id', '=', row.id)
        .returningAll()
        .executeTakeFirstOrThrow()
      // Katalog nemá událost úpravy leadu, změna se jen audituje.
      await recordChange(ctx, {
        event: null,
        audit: { action: 'lead.updated', entityType: 'lead', entityId: row.id, changedFields: changed },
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
      if (!TRANSITIONS[from].includes(to)) throw problems.invalidTransition(`Přechod ${from} → ${to} není povolen (ADR-31)`)
      if (from === 'disqualified' && to === 'new' && !ctx.principal.has('crm:leads:reopen')) {
        throw problems.forbidden(['crm:leads:reopen'])
      }
      if (to === 'qualified' && !row.owner_id) throw problems.invalidTransition('Kvalifikace vyžaduje vlastníka leadu')
      let reasonCode: string | null = null
      if (to === 'disqualified') {
        reasonCode = ctx.body.reason_code ?? null
        if (!reasonCode) throw problems.validation([{ field: 'reason_code', message: 'povinné pro disqualified' }])
        if (!(await isActiveReasonCode(tx, 'lead_disqualification', reasonCode))) {
          throw problems.validation([{ field: 'reason_code', message: 'neznámý nebo neaktivní kód z číselníku lead_disqualification (ADR-47)' }])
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
      return { status: 200, body: toLead(updated), headers: { ETag: etag(version) } }
    },
  },
}
