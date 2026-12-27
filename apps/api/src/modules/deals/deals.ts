import { randomUUID } from 'node:crypto'
import type { Selectable } from 'kysely'
import type { OperationHandler, PortResolver, RequestContext } from '../../platform/modules.js'
import type { Database, Db, Tx } from '../../platform/db.js'
import { ownerInScope } from '../../platform/permissions.js'
import { msg, ProblemError, problems } from '../../platform/problem.js'
import { decodeCursor, encodeCursor, etag, requireVersion } from '../../platform/http.js'
import { sortedPage, type SortSpec } from '../../platform/sort.js'
import { writeAudit } from '../../platform/audit.js'
import { ownerInactiveCondition, requireActiveUsers } from '../../platform/users.js'
import { auditImported, originColumns, originOf, type ImportWriter, type RecordOrigin } from '../../platform/origin.js'
import { discountPercent, fromCents, requireAllowedCurrency, toCents, type Money } from '../../platform/money.js'
import type { EventEnvelope } from '../../platform/events.js'
import { accountForWrite, accountNames, contactForWrite, resolveLegalEntity, type RecordState } from '../core/index.js'
import { isActiveReasonCode } from '../settings/index.js'
import { applicableGates, gatesForCreation, type Gate } from './gates.js'
import { approvalsPort, gateEvaluatorPort, gateStatusPort, type InvalidationCause } from './ports.js'
import { loadStages, toStageInfo } from './pipelines.js'
import { withCustomFields } from '../../platform/custom-fields.js'

// Hlavní kontakt obchodu nesmí být zamčený výmazem (ADR-98) ani anonymizovaný, protože obchod by k osobě
// po výmazu znovu připojil údaje (ADR-170).
function assertContactWritable(c: RecordState) {
  if (c.anonymized) throw problems.subjectAnonymized(msg('api.deals.kontakt_je_anonymizovany'))
  if (c.locked) throw problems.conflict(msg('api.deals.kontakt_je_zamceny_zadosti'))
  if (c.mergedIntoId) throw problems.conflict(msg('api.deals.kontakt_je_slouceny'))
}

// Obchod se sloučenou firmou by zůstal u archivované firmy, protože sloučení přesouvá obchody na přeživší jen jednou.
// Firma se čte se sdíleným zámkem řádku, takže založení nepřeskočí souběžné sloučení (ADR-172).
function assertAccountWritable(a: RecordState) {
  if (a.mergedIntoId) throw problems.conflict(msg('api.deals.firma_je_sloucena'))
}

// Sloupce, podle kterých jde seznam řadit (ADR-125).
export const DEAL_SORT: SortSpec = { columns: {
    name: { ref: 'd.name', type: 'text', nullable: false },
    amount: { ref: 'd.amount', type: 'numeric', nullable: false },
    expected_close_date: { ref: 'd.expected_close_date', type: 'date', nullable: true },
    created_at: { ref: 'd.created_at', type: 'timestamptz', nullable: false },
  }, default: '-created_at' }

type DealRow = Selectable<Database['deals.deals']>
type StageRow = Selectable<Database['deals.stages']>
type HistoryRow = Selectable<Database['deals.history']>
type Status = 'open' | 'won' | 'lost'

const statusOf = (s: StageRow): Status => (s.is_won ? 'won' : s.is_lost ? 'lost' : 'open')
const m = (amount: string | null, currency: string): Money | null => (amount === null ? null : { amount: fromCents(toCents(amount)), currency })

export function toDeal(d: DealRow, stage: StageRow, accountName: string | null) {
  const list = d.list_amount === null ? null : toCents(d.list_amount)
  const amount = toCents(d.amount)
  return {
    id: d.id,
    name: d.name,
    account_id: d.account_id,
    account_name: accountName,
    legal_entity_id: d.legal_entity_id,
    primary_contact_id: d.primary_contact_id,
    pipeline_id: d.pipeline_id,
    stage_id: d.stage_id,
    amount: m(d.amount, d.currency),
    probability: Number(d.probability),
    forecast_category: d.forecast_category,
    ...(d.expected_close_date ? { expected_close_date: d.expected_close_date } : {}),
    closed_at: d.closed_at,
    owner_id: d.owner_id,
    status: statusOf(stage),
    actual_amount: m(d.actual_amount, d.currency),
    loss_reason_code: d.loss_reason_code,
    loss_note: d.loss_note,
    reopened_count: d.reopened_count,
    on_hold: d.on_hold,
    on_hold_until: d.on_hold_until,
    has_line_items: d.has_line_items,
    list_amount: m(d.list_amount, d.currency),
    discount_amount: list === null ? null : { amount: fromCents(list - amount), currency: d.currency },
    discount_percent: list === null ? null : discountPercent(list, amount),
    // Marže přibude s nákupními cenami z ERP. Bez nich je vždy null (ADR-53, ADR-81).
    margin_percent: null,
    custom: (d.custom ?? {}) as Record<string, unknown>,
    origin: originOf(d),
    version: d.version,
  }
}

// Obchod s názvem firmy pro zobrazení (ADR-113).
async function present(db: Db | Tx, d: DealRow, stage: StageRow) {
  return toDeal(d, stage, (await accountNames(db, [d.account_id])).get(d.account_id) ?? null)
}

function toHistory(h: HistoryRow) {
  return {
    id: Number(h.id),
    occurred_at: new Date(h.occurred_at).toISOString(),
    actor_id: h.actor_id,
    change_type: h.change_type,
    cause: h.cause,
    from_stage_id: h.from_stage_id,
    to_stage_id: h.to_stage_id,
    from_status: h.from_status,
    to_status: h.to_status,
    amount: m(h.amount, h.currency),
    probability: Number(h.probability),
    forecast_category: h.forecast_category,
    on_hold: h.on_hold,
    on_hold_until: h.on_hold_until,
    actual_amount: m(h.actual_amount, h.currency),
    closed_at: h.closed_at,
    loss_reason_code: h.loss_reason_code,
    from_account_id: h.from_account_id,
    from_pipeline_id: h.from_pipeline_id,
    to_pipeline_id: h.to_pipeline_id,
    transient: h.transient,
    reason: h.reason,
  }
}

type DealContext = { deal: DealRow; stages: StageRow[]; stage: StageRow }

async function loadDeal(ctx: RequestContext, id: string, forUpdate: boolean): Promise<DealContext> {
  let q = ctx.db.selectFrom('deals.deals').selectAll().where('id', '=', id)
  if (forUpdate) q = q.forUpdate()
  const deal = await q.executeTakeFirst()
  if (!deal) throw problems.notFound()
  const owners = await ctx.visibleOwners()
  if (owners && !owners.includes(deal.owner_id) && !(await ctx.scopeAllowed('deal', deal.id))) throw problems.notFound()
  const stages = await loadStages(ctx.db, deal.pipeline_id)
  return { deal, stages, stage: stages.find((s) => s.id === deal.stage_id)! }
}

function gatesProblem(unmet: Gate[]) {
  return new ProblemError(
    409,
    'invalid-transition',
    msg('api.deals.gates_unmet'),
    unmet.map((g) => ({ field: 'gates', message: msg('api.deals.gate_unmet', { process_type: g.process_type, required_outcome: g.required_outcome }) })),
  )
}

// Zápis historie s hodnotami platnými po změně (ADR-32, ADR-40).
async function history(tx: Tx, ctx: RequestContext, d: DealRow, e: Partial<Database['deals.history']> & { change_type: string }) {
  await tx
    .insertInto('deals.history')
    .values({
      deal_id: d.id,
      actor_id: ctx.principal.id,
      cause: 'user',
      currency: d.currency,
      amount: d.amount,
      probability: d.probability,
      forecast_category: d.forecast_category,
      on_hold: d.on_hold,
      on_hold_until: d.on_hold_until,
      actual_amount: d.actual_amount,
      closed_at: d.closed_at,
      loss_reason_code: d.loss_reason_code,
      transient: false,
      reason: null,
      from_stage_id: null,
      to_stage_id: null,
      from_status: null,
      to_status: null,
      from_account_id: null,
      from_pipeline_id: null,
      to_pipeline_id: null,
      ...e,
    } as never)
    .execute()
}

async function event(ctx: RequestContext, type: string, version: number, dealId: string, data: Record<string, unknown>, causationId?: string): Promise<EventEnvelope> {
  return ctx.events.write(ctx.db as Tx, {
    type,
    aggregateType: 'deal',
    aggregateId: dealId,
    aggregateVersion: version,
    actor: { type: 'user', id: ctx.principal.id },
    correlationId: ctx.correlationId,
    causationId: causationId ?? null,
    data,
  })
}

async function audit(ctx: RequestContext, action: string, id: string, fields: string[], reason: string | null = null) {
  await writeAudit(ctx.db, { actorType: 'user', actorId: ctx.principal.id, action, entityType: 'deal', entityId: id, changedFields: fields, reason, correlationId: ctx.correlationId })
}

function stageEventData(d: DealRow, from: StageRow | null, to: StageRow | null, fromStatus: Status, toStatus: Status, transient: boolean) {
  return {
    deal_id: d.id,
    pipeline_id: d.pipeline_id,
    from_stage_id: from?.id ?? null,
    to_stage_id: to?.id ?? null,
    from_status: fromStatus,
    to_status: toStatus,
    probability: Number(d.probability),
    forecast_category: d.forecast_category,
    amount: m(d.amount, d.currency),
    actual_amount: m(d.actual_amount, d.currency),
    closed_at: d.closed_at,
    loss_reason_code: d.loss_reason_code,
    cause: 'user',
    transient,
  }
}

const sameMoney = (a: Money, cents: bigint, currency: string) => a.currency === currency && toCents(a.amount) === cents

// Založení obchodu, volá ho i konverze leadu (ADR-66, ADR-72). amountField je název pole částky v těle požadavku pro chybu
// nepovolené měny, u konverze deal_amount.
export async function insertDeal(
  ctx: RequestContext,
  b: { name: string; account_id: string; primary_contact_id?: string | null; pipeline_id: string; stage_id: string; amount: Money; list_amount?: Money; expected_close_date?: string; owner_id: string; legal_entity_id?: string; custom?: Record<string, unknown> },
  amountField = 'amount',
  opts: { system?: boolean } = {},
): Promise<{ deal: DealRow; stage: StageRow }> {
  const tx = ctx.db as Tx
  // Vlastník musí být známý aktivní uživatel (ADR-138).
  await requireActiveUsers(tx, [{ field: 'owner_id', id: b.owner_id }])
  const stages = await loadStages(tx, b.pipeline_id)
  const stage = stages.find((s) => s.id === b.stage_id)
  if (!stages.length) throw problems.validation([{ field: 'pipeline_id', message: msg('api.deals.pipeline_neexistuje') }])
  if (!stage || stage.archived) throw problems.validation([{ field: 'stage_id', message: msg('api.deals.faze_nepatri_do_pipeline') }])
  // Obchod vzniká jen v otevřené fázi, na kterou se nevztahuje žádná brána (ADR-72).
  if (gatesForCreation(stages.map(toStageInfo), toStageInfo(stage)).length) {
    throw problems.invalidTransition(msg('api.deals.obchod_lze_zalozit_jen'))
  }
  const account = await accountForWrite(tx, b.account_id)
  // Firma a kontakt mimo rozsah dat se chovají jako neexistující (ADR-127).
  if (!account.exists || !(await ownerInScope(ctx, account.ownerId))) throw problems.validation([{ field: 'account_id', message: msg('api.deals.firma_neexistuje_nebo_neni') }])
  assertAccountWritable(account)
  if (!account.active) throw problems.validation([{ field: 'account_id', message: msg('api.deals.firma_neexistuje_nebo_neni') }])
  if (b.primary_contact_id) {
    const c = await contactForWrite(tx, b.primary_contact_id)
    if (!c.exists || !(await ownerInScope(ctx, c.ownerId))) throw problems.validation([{ field: 'primary_contact_id', message: msg('api.deals.kontakt_neexistuje_nebo_neni') }])
    assertContactWritable(c)
    if (!c.active) throw problems.validation([{ field: 'primary_contact_id', message: msg('api.deals.kontakt_neexistuje_nebo_neni') }])
  }
  // Nový obchod jen v měně z politiky allowed_currencies (ADR-181).
  await requireAllowedCurrency(ctx.policies, amountField, b.amount.currency)
  if (b.list_amount) {
    if ((await ctx.policies.get<string>('deal_level_discount')) !== 'allowed') {
      throw problems.validation([{ field: 'list_amount', message: msg('api.deals.politika_deal_level_discount') }])
    }
    if (b.list_amount.currency !== b.amount.currency) throw problems.validation([{ field: 'list_amount', message: msg('api.deals.mena_musi_odpovidat_castce') }])
  }
  // Obchod bez zadaného subjektu převezme právní subjekt firmy (ADR-176).
  const legalEntityId = await resolveLegalEntity(tx, b.legal_entity_id, account.legalEntityId)
  // Vlastní pole podle metadat s výchozími hodnotami, konverze povinná pole nevynucuje (ADR-197).
  const custom = await ctx.customFields.prepare('deal', 'create', b.custom, {}, { enforceRequired: !opts.system })
  const id = randomUUID()
  const deal = await tx
    .insertInto('deals.deals')
    .values({
      id,
      name: b.name,
      account_id: b.account_id,
      primary_contact_id: b.primary_contact_id ?? null,
      pipeline_id: b.pipeline_id,
      stage_id: stage.id,
      legal_entity_id: legalEntityId,
      currency: b.amount.currency,
      amount: b.amount.amount,
      list_amount: b.list_amount?.amount ?? null,
      probability: stage.probability,
      forecast_category: stage.forecast_category,
      expected_close_date: b.expected_close_date ?? null,
      closed_at: null,
      owner_id: b.owner_id,
      actual_amount: null,
      loss_reason_code: null,
      loss_note: null,
      reopened_count: 0,
      on_hold: false,
      on_hold_until: null,
      hold_reason: null,
      has_line_items: false,
      custom: JSON.stringify(custom.values),
      version: 1,
    })
    .returningAll()
    .executeTakeFirstOrThrow()
  await history(tx, ctx, deal, { change_type: 'created', to_stage_id: stage.id, to_status: 'open' })
  await event(ctx, 'deal.created', 1, id, {
    deal_id: id,
    account_id: deal.account_id,
    pipeline_id: deal.pipeline_id,
    stage_id: deal.stage_id,
    owner_id: deal.owner_id,
    legal_entity_id: deal.legal_entity_id,
    amount: m(deal.amount, deal.currency),
    probability: Number(deal.probability),
    forecast_category: deal.forecast_category,
  })
  await audit(ctx, 'deal.created', id, withCustomFields(Object.keys(b), custom.changed))
    return { deal, stage }
}

// Otevřený obchod z běhu importu (ADR-143, ADR-147). Na rozdíl od běžného založení smí vzniknout i ve fázi s branou,
// protože ji obchod prošel ve zdrojovém CRM. Takový obchod se audituje s odkazem na běh a brány platí od prvního dalšího
// přechodu. Pravděpodobnost a kategorie forecastu se berou z cílové fáze a zapíší do historie s příčinou import (ADR-40).
// Nepublikuje deal.created ani deal.stage_changed. Vlastník je známý aktivní uživatel (ADR-138), firma a hlavní kontakt
// aktivní a kontakt není zamčený výmazem (ADR-98). Obchod se stejným původem se nezakládá znovu.
export async function importDeal(
  w: ImportWriter,
  b: { name: string; account_id: string; primary_contact_id: string | null; pipeline_id: string; stage_id: string; amount: Money; expected_close_date: string | null; owner_id: string; custom?: Record<string, unknown> },
  origin: RecordOrigin,
): Promise<{ result: 'created'; id: string; gated: boolean; view: () => Promise<Record<string, unknown>> } | { result: 'existing'; id: string }> {
  const tx = w.tx
  const existing = await tx.selectFrom('deals.deals').select('id').where('origin_system', '=', origin.system).where('origin_object', '=', origin.object).where('origin_id', '=', origin.id).executeTakeFirst()
  if (existing) return { result: 'existing', id: existing.id }
  await requireActiveUsers(tx, [{ field: 'owner_id', id: b.owner_id }])
  const stages = await loadStages(tx, b.pipeline_id)
  const stage = stages.find((s) => s.id === b.stage_id)
  if (!stages.length) throw problems.validation([{ field: 'pipeline_id', message: msg('api.deals.pipeline_neexistuje') }])
  if (!stage || stage.archived) throw problems.validation([{ field: 'stage_id', message: msg('api.deals.faze_nepatri_do_pipeline') }])
  if (stage.is_won || stage.is_lost) throw problems.invalidTransition(msg('api.deals.import_jen_otevrena_faze'))
  const gated = gatesForCreation(stages.map(toStageInfo), toStageInfo(stage)).length > 0
  const account = await accountForWrite(tx, b.account_id)
  if (!account.exists) throw problems.validation([{ field: 'account_id', message: msg('api.deals.firma_neexistuje_nebo_neni') }])
  assertAccountWritable(account)
  if (!account.active) throw problems.validation([{ field: 'account_id', message: msg('api.deals.firma_neexistuje_nebo_neni') }])
  if (b.primary_contact_id) {
    const c = await contactForWrite(tx, b.primary_contact_id)
    if (!c.exists) throw problems.validation([{ field: 'primary_contact_id', message: msg('api.deals.kontakt_neexistuje_nebo_neni') }])
    assertContactWritable(c)
    if (!c.active) throw problems.validation([{ field: 'primary_contact_id', message: msg('api.deals.kontakt_neexistuje_nebo_neni') }])
  }
  const id = randomUUID()
  const deal = await tx
    .insertInto('deals.deals')
    .values({
      id,
      name: b.name,
      account_id: b.account_id,
      primary_contact_id: b.primary_contact_id,
      pipeline_id: b.pipeline_id,
      stage_id: stage.id,
      legal_entity_id: w.legalEntityId,
      currency: b.amount.currency,
      amount: b.amount.amount,
      list_amount: null,
      probability: stage.probability,
      forecast_category: stage.forecast_category,
      expected_close_date: b.expected_close_date,
      closed_at: null,
      owner_id: b.owner_id,
      actual_amount: null,
      loss_reason_code: null,
      loss_note: null,
      reopened_count: 0,
      on_hold: false,
      on_hold_until: null,
      hold_reason: null,
      has_line_items: false,
      custom: JSON.stringify(b.custom ?? {}),
      version: 1,
      ...originColumns(origin),
    })
    .returningAll()
    .executeTakeFirstOrThrow()
  await tx
    .insertInto('deals.history')
    .values({
      deal_id: deal.id,
      actor_id: w.actorId,
      cause: 'import',
      change_type: 'created',
      currency: deal.currency,
      amount: deal.amount,
      probability: deal.probability,
      forecast_category: deal.forecast_category,
      on_hold: false,
      on_hold_until: null,
      actual_amount: null,
      closed_at: null,
      loss_reason_code: null,
      transient: false,
      reason: null,
      from_stage_id: null,
      to_stage_id: stage.id,
      from_status: null,
      to_status: 'open',
      from_account_id: null,
      from_pipeline_id: null,
      to_pipeline_id: null,
    } as never)
    .execute()
  await auditImported(w, gated ? 'deal.imported_gated_stage' : 'deal.imported', 'deal', id, withCustomFields(Object.keys(b).filter((k) => b[k as keyof typeof b] !== null), Object.keys(b.custom ?? {})))
  return { result: 'created', id, gated, view: () => present(tx, deal, stage) }
}

// Obchody podle původu ve zdroji, pro navázání převedených aktivit a úkolů.
export async function dealsByOrigin(tx: Tx, system: string, object: string, ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map()
  const rows = await tx.selectFrom('deals.deals').select(['id', 'origin_id']).where('origin_system', '=', system).where('origin_object', '=', object).where('origin_id', 'in', ids).execute()
  return new Map(rows.map((r) => [r.origin_id!, r.id]))
}

// Otevřené nearchivované fáze všech pipeline s příznakem brány pro založení, pro validaci mapování importu (ADR-147).
export async function stageTargets(db: Db | Tx, ids: string[]): Promise<Map<string, { pipelineId: string; archived: boolean; open: boolean; gated: boolean }>> {
  const out = new Map<string, { pipelineId: string; archived: boolean; open: boolean; gated: boolean }>()
  if (!ids.length) return out
  const pipelines = await db.selectFrom('deals.stages').select('pipeline_id').distinct().where('id', 'in', ids).execute()
  for (const p of pipelines) {
    const stages = await loadStages(db, p.pipeline_id)
    const infos = stages.map(toStageInfo)
    for (const s of stages) {
      if (!ids.includes(s.id)) continue
      out.set(s.id, { pipelineId: s.pipeline_id, archived: s.archived, open: !s.is_won && !s.is_lost, gated: gatesForCreation(infos, toStageInfo(s)).length > 0 })
    }
  }
  return out
}

export function dealOperations(ports: PortResolver): Record<string, OperationHandler> {
  return {
    async listDeals(ctx) {
      const limit: number = ctx.query.limit
      const owners = await ctx.visibleOwners()
      let q = ctx.db.selectFrom('deals.deals as d').innerJoin('deals.stages as s', 's.id', 'd.stage_id').selectAll('d')
      if (owners) q = q.where('d.owner_id', 'in', owners)
      if (ctx.query.pipeline_id) q = q.where('d.pipeline_id', '=', ctx.query.pipeline_id)
      if (ctx.query.owner_id) q = q.where('d.owner_id', '=', ctx.query.owner_id)
      // Fronta záznamů neaktivních vlastníků k přeřazení (ADR-150).
      if (ctx.query.owner_inactive !== undefined) q = q.where(await ownerInactiveCondition(ctx.db, 'd.owner_id', ctx.query.owner_inactive))
      if (ctx.query.account_id) q = q.where('d.account_id', '=', ctx.query.account_id)
      if (ctx.query.contact_id) q = q.where('d.primary_contact_id', '=', ctx.query.contact_id)
      if (ctx.query.status === 'won') q = q.where('s.is_won', '=', true)
      if (ctx.query.status === 'lost') q = q.where('s.is_lost', '=', true)
      if (ctx.query.status === 'open') q = q.where('s.is_won', '=', false).where('s.is_lost', '=', false)
      const { page, next_cursor } = await sortedPage(q, { spec: DEAL_SORT, sort: ctx.query.sort, cursor: ctx.query.cursor, limit, idRef: 'd.id', ctx })
      const stageIds = [...new Set(page.map((d) => d.stage_id))]
      const stages = stageIds.length ? await ctx.db.selectFrom('deals.stages').selectAll().where('id', 'in', stageIds).execute() : []
      const names = await accountNames(ctx.db, [...new Set(page.map((d) => d.account_id))])
      return {
        status: 200,
        body: { items: page.map((d) => toDeal(d, stages.find((s) => s.id === d.stage_id)!, names.get(d.account_id) ?? null)), next_cursor },
      }
    },

    async createDeal(ctx) {
      const { deal, stage } = await insertDeal(ctx, ctx.body)
      const body = await present(ctx.db, deal, stage)
      // Validační pravidla uživatelského zápisu v téže transakci, porušení vrátí 422 a nic se neuloží (ADR-201).
      await ctx.validationRules.check('deal', 'create', null, body)
      return { status: 201, body, headers: { ETag: etag(1) } }
    },

    // Stav bran pro pruh fází (ADR-119). Fáze, do kterých by přechod brány kontroloval, v pořadí pipeline.
    async getDealGates(ctx) {
      const { deal, stages, stage } = await loadDeal(ctx, ctx.params.id, false)
      const read = ports.get(gateStatusPort)
      const infos = stages.map(toStageInfo)
      const result = []
      for (const target of [...infos].sort((a, b) => a.order - b.order)) {
        if (target.archived || target.id === stage.id) continue
        const required = applicableGates(infos, toStageInfo(stage), target)
        if (required.length) result.push({ stage_id: target.id, gates: await read(ctx.db, ctx.features, deal.id, required) })
      }
      return { status: 200, body: { stages: result } }
    },

    async getDeal(ctx) {
      const { deal, stage } = await loadDeal(ctx, ctx.params.id, false)
      // Obchod mimo rozsah dat je vidět jen výjimkou řešitele. Klient podle access ukáže jen detail (ADR-99, ADR-175).
      const owners = await ctx.visibleOwners()
      const access = owners === null || owners.includes(deal.owner_id) ? 'scope' : 'resolver'
      return { status: 200, body: { ...(await present(ctx.db, deal, stage)), access }, headers: { ETag: etag(deal.version) } }
    },

    async updateDeal(ctx) {
      const tx = ctx.db as Tx
      const { deal, stage } = await loadDeal(ctx, ctx.params.id, true)
      requireVersion(ctx.ifMatch, deal.version)
      const b = ctx.body
      const status = statusOf(stage)
      const changes: Partial<Record<keyof DealRow, unknown>> = {}
      const changed: string[] = []
      const set = (k: keyof DealRow, v: unknown, field = k as string) => {
        if (v !== deal[k]) {
          changes[k] = v
          if (!changed.includes(field)) changed.push(field)
        }
      }

      if (b.name !== undefined) set('name', b.name)
      if (b.expected_close_date !== undefined) set('expected_close_date', b.expected_close_date)
      if (b.primary_contact_id !== undefined) {
        if (b.primary_contact_id) {
          const c = await contactForWrite(tx, b.primary_contact_id)
          if (!c.exists || !(await ownerInScope(ctx, c.ownerId))) throw problems.validation([{ field: 'primary_contact_id', message: msg('api.deals.kontakt_neexistuje_nebo_neni') }])
          assertContactWritable(c)
          if (!c.active) throw problems.validation([{ field: 'primary_contact_id', message: msg('api.deals.kontakt_neexistuje_nebo_neni') }])
        }
        set('primary_contact_id', b.primary_contact_id)
      }
      if (b.owner_id !== undefined) set('owner_id', b.owner_id)
      // Ověřuje se jen nový vlastník, před kontrolou aktivního schválení (ADR-138, ADR-150).
      if ('owner_id' in changes) await requireActiveUsers(tx, [{ field: 'owner_id', id: b.owner_id }])
      // Změna vlastníka obchodu s aktivním schválením vyžaduje crm:processes:manage (ADR-86).
      if ('owner_id' in changes && !ctx.principal.has('crm:processes:manage') && (await ports.get(approvalsPort).hasActive(ctx, deal.id))) {
        throw problems.forbidden(['crm:processes:manage'])
      }

      // Částky jen u otevřeného obchodu bez položek (ADR-53, ADR-64).
      const amountTouched = b.amount !== undefined || b.list_amount !== undefined
      if (amountTouched) {
        if (status !== 'open' || deal.has_line_items) throw problems.invalidTransition(msg('api.deals.castku_lze_menit_jen'))
        const currency: string = b.amount?.currency ?? deal.currency
        if (b.list_amount && b.list_amount.currency !== currency) throw problems.validation([{ field: 'list_amount', message: msg('api.deals.mena_musi_odpovidat_castce') }])
        if (b.list_amount && (await ctx.policies.get<string>('deal_level_discount')) !== 'allowed') {
          const unchanged = deal.list_amount !== null && sameMoney(b.list_amount, toCents(deal.list_amount), deal.currency)
          if (!unchanged) throw problems.validation([{ field: 'list_amount', message: msg('api.deals.politika_deal_level_discount') }])
        }
        if (b.amount?.currency && b.amount.currency !== deal.currency) {
          if (deal.list_amount !== null && b.list_amount === undefined) throw problems.validation([{ field: 'list_amount', message: msg('api.deals.zmena_meny_vyzaduje_i') }])
          set('currency', b.amount.currency, 'amount')
        }
        if (b.amount) set('amount', fromCents(toCents(b.amount.amount)), 'amount')
        if (b.list_amount !== undefined) set('list_amount', b.list_amount === null ? null : fromCents(toCents(b.list_amount.amount)), 'list_amount')
        // Nová částka jen v povolené měně. Hodnota shodná s uloženou novou není, takže obchod v měně odebrané z politiky
        // mění dál ostatní pole a formulář může poslat částku beze změny (ADR-181).
        if ('amount' in changes || 'currency' in changes) await requireAllowedCurrency(ctx.policies, 'amount', currency)
        if ('list_amount' in changes && changes.list_amount !== null) await requireAllowedCurrency(ctx.policies, 'list_amount', currency)
      }

      // Oprava uzavíracích údajů jen u uzavřeného obchodu s crm:deals:close_edit a důvodem (ADR-69).
      const closeTouched = b.actual_amount !== undefined || b.closed_at !== undefined || b.loss_reason_code !== undefined
      if (closeTouched) {
        if (status === 'open') throw problems.invalidTransition(msg('api.deals.uzaviraci_udaje_ma_jen'))
        if (!ctx.principal.has('crm:deals:close_edit')) throw problems.forbidden(['crm:deals:close_edit'])
        if (!b.reason) throw problems.validation([{ field: 'reason', message: msg('api.deals.oprava_uzavreneho_obchodu_vyzaduje') }])
        if (b.actual_amount !== undefined) {
          if (status !== 'won') throw problems.validation([{ field: 'actual_amount', message: msg('api.deals.skutecnou_castku_ma_jen') }])
          if (b.actual_amount.currency !== deal.currency) throw problems.validation([{ field: 'actual_amount', message: msg('api.deals.mena_musi_odpovidat_obchodu') }])
          if (toCents(b.actual_amount.amount) <= 0n) throw problems.validation([{ field: 'actual_amount', message: msg('api.deals.skutecna_castka_musi_byt') }])
          set('actual_amount', fromCents(toCents(b.actual_amount.amount)))
          if ('actual_amount' in changes) await requireAllowedCurrency(ctx.policies, 'actual_amount', deal.currency)
        }
        if (b.closed_at !== undefined) set('closed_at', b.closed_at)
        if (b.loss_reason_code !== undefined) {
          if (status !== 'lost') throw problems.validation([{ field: 'loss_reason_code', message: msg('api.deals.duvod_prohry_ma_jen') }])
          if (!(await isActiveReasonCode(tx, 'deal_loss', b.loss_reason_code))) {
            throw problems.validation([{ field: 'loss_reason_code', message: msg('api.deals.neznamy_nebo_neaktivni_kod') }])
          }
          set('loss_reason_code', b.loss_reason_code)
        }
      }

      // Vlastní pole: obchod je nemá v historii ani v událostech, mění se jen hodnoty a audit (ADR-198).
      let customChanged: string[] = []
      if (b.custom !== undefined) {
        const custom = await ctx.customFields.prepare('deal', 'update', b.custom, (deal.custom ?? {}) as Record<string, unknown>, { recordId: deal.id })
        if (custom.changed.length) {
          changes.custom = JSON.stringify(custom.values)
          changed.push('custom')
          customChanged = custom.changed
        }
      }

      if (!changed.length) {
        ctx.validationRules.unchanged('deal')
        return { status: 200, body: await present(ctx.db, deal, stage), headers: { ETag: etag(deal.version) } }
      }
      const before = await present(ctx.db, deal, stage)

      let version = deal.version
      const after = { ...deal, ...changes } as DealRow
      const pending: (() => Promise<unknown>)[] = []
      if ('owner_id' in changes) {
        const v = ++version
        pending.push(() => event(ctx, 'deal.owner_changed', v, deal.id, { deal_id: deal.id, from_owner_id: deal.owner_id, to_owner_id: after.owner_id }))
        pending.push(() => history(tx, ctx, after, { change_type: 'owner_changed' }))
      }
      if ('amount' in changes || 'list_amount' in changes || 'currency' in changes) {
        const v = ++version
        // Zneplatnění schválení slevy proběhne synchronně v téže transakci, až bude modul D8 (ADR-72).
        pending.push(() =>
          event(ctx, 'deal.amount_changed', v, deal.id, {
            deal_id: deal.id,
            from_amount: m(deal.amount, deal.currency),
            to_amount: m(after.amount, after.currency),
            list_amount: m(after.list_amount, after.currency),
            cause: 'user',
          }),
        )
        pending.push(() => history(tx, ctx, after, { change_type: 'amount_changed' }))
      }
      if (closeTouched) {
        const v = ++version
        const fields = changed.filter((f) => ['actual_amount', 'closed_at', 'loss_reason_code'].includes(f))
        pending.push(() =>
          event(ctx, 'deal.close_corrected', v, deal.id, {
            deal_id: deal.id,
            status,
            actual_amount: m(after.actual_amount, after.currency),
            closed_at: after.closed_at,
            loss_reason_code: after.loss_reason_code,
            changed_fields: fields,
          }),
        )
        pending.push(() => history(tx, ctx, after, { change_type: 'close_corrected', reason: b.reason }))
      }
      if (version === deal.version) version++
      const updated = await tx
        .updateTable('deals.deals')
        .set({ ...(changes as object), version, updated_at: new Date() })
        .where('id', '=', deal.id)
        .returningAll()
        .executeTakeFirstOrThrow()
      for (const step of pending) await step()
      await audit(ctx, 'deal.updated', deal.id, withCustomFields(changed, customChanged), b.reason ?? null)
      // Zneplatnění schválení slevy synchronně v téže transakci (ADR-65, ADR-72).
      let invalidated = false
      if ('owner_id' in changes) invalidated = (await ports.get(approvalsPort).ownerChanged(ctx, deal.id, after.owner_id)) || invalidated
      const cause: InvalidationCause | null = 'currency' in changes ? 'currency_changed' : 'amount' in changes ? 'amount_changed' : 'list_amount' in changes ? 'list_amount_changed' : null
      if (cause) invalidated = (await ports.get(approvalsPort).invalidate(ctx, deal.id, cause)) || invalidated
      const final = invalidated ? await revertAfterInvalidation(ctx, updated) : updated
      const body = await present(ctx.db, final, stage.id === final.stage_id ? stage : (await loadStages(tx, final.pipeline_id)).find((s) => s.id === final.stage_id)!)
      await ctx.validationRules.check('deal', 'update', before, body)
      return { status: 200, body, headers: { ETag: etag(final.version) } }
    },

    async changeDealStage(ctx) {
      const tx = ctx.db as Tx
      const { deal, stages, stage: from } = await loadDeal(ctx, ctx.params.id, true)
      requireVersion(ctx.ifMatch, deal.version)
      const b = ctx.body
      const to = stages.find((s) => s.id === b.stage_id)
      if (!to) throw problems.validation([{ field: 'stage_id', message: msg('api.deals.faze_nepatri_do_pipeline_obchodu') }])
      if (to.archived) throw problems.invalidTransition(msg('api.deals.faze_je_archivovana'))
      if (to.id === from.id) throw problems.invalidTransition(msg('api.deals.obchod_uz_v_teto'))
      if (deal.on_hold) throw problems.invalidTransition(msg('api.deals.pozastaveny_obchod_nelze_posunout'))
      const fromStatus = statusOf(from)
      const toStatus = statusOf(to)

      const reopening = fromStatus !== 'open'
      if (reopening) {
        if (!ctx.principal.has('crm:deals:reopen')) throw problems.forbidden(['crm:deals:reopen'])
        if ((await ctx.policies.get<boolean>('deal_reopen_enabled')) !== true) throw problems.invalidTransition(msg('api.deals.znovuotevreni_je_vypnute_politikou'))
        if (!b.reason) throw problems.validation([{ field: 'reason', message: msg('api.deals.znovuotevreni_vyzaduje_duvod') }])
      }
      if (toStatus === 'won') {
        if (!b.closed_at) throw problems.validation([{ field: 'closed_at', message: msg('api.deals.povinne_pri_vyhre') }])
        if (toCents(deal.amount) <= 0n) throw problems.invalidTransition(msg('api.deals.vyhra_vyzaduje_kladnou_castku'))
        if (b.actual_amount && !sameMoney(b.actual_amount, toCents(deal.amount), deal.currency)) {
          throw problems.validation([{ field: 'actual_amount', message: msg('api.deals.skutecna_castka_se_musi') }])
        }
      }
      if (toStatus === 'lost') {
        if (!b.closed_at) throw problems.validation([{ field: 'closed_at', message: msg('api.deals.povinne_pri_prohre') }])
        if (!b.loss_reason_code) throw problems.validation([{ field: 'loss_reason_code', message: msg('api.deals.povinne_pri_prohre') }])
        if (!(await isActiveReasonCode(tx, 'deal_loss', b.loss_reason_code))) {
          throw problems.validation([{ field: 'loss_reason_code', message: msg('api.deals.neznamy_nebo_neaktivni_kod') }])
        }
      }

      const required = applicableGates(stages.map(toStageInfo), toStageInfo(from), toStageInfo(to))
      const unmet = required.length ? await ports.get(gateEvaluatorPort)(ctx, deal, required) : []
      // Odpověď 409 bez výjimky: vyhodnocení brány mohlo zneplatnit neshodné schválení slevy a to se musí uložit (ADR-65).
      // Výjimka by transakci vrátila i se zneplatněním. Do tohoto místa přechod nic jiného nezapsal.
      if (unmet.length) return { status: 409, body: gatesProblem(unmet) }

      const closing = toStatus !== 'open'
      const next: Partial<DealRow> = {
        stage_id: to.id,
        probability: to.probability,
        forecast_category: to.forecast_category,
        closed_at: closing ? b.closed_at : null,
        actual_amount: toStatus === 'won' ? deal.amount : null,
        loss_reason_code: toStatus === 'lost' ? b.loss_reason_code : null,
        loss_note: toStatus === 'lost' ? (b.loss_note ?? null) : null,
        reopened_count: deal.reopened_count + (reopening ? 1 : 0),
      }
      const after = { ...deal, ...next } as DealRow
      let version = deal.version

      if (reopening && closing) {
        // Přechod mezi won a lost: znovuotevření s mezistavem transient a nové uzavření (ADR-69, ADR-84, ADR-91, ADR-100).
        const transient = { ...deal, actual_amount: null, closed_at: null, loss_reason_code: null } as DealRow
        await history(tx, ctx, transient, {
          change_type: 'reopened',
          from_stage_id: from.id,
          to_stage_id: null,
          from_status: fromStatus,
          to_status: 'open',
          transient: true,
          reason: b.reason,
        })
        const first = await event(ctx, 'deal.stage_changed', ++version, deal.id, stageEventData(transient, from, null, fromStatus, 'open', true))
        await history(tx, ctx, after, { change_type: 'closed', from_stage_id: null, to_stage_id: to.id, from_status: 'open', to_status: toStatus, reason: b.reason })
        await event(ctx, 'deal.stage_changed', ++version, deal.id, stageEventData(after, null, to, 'open', toStatus, false), first.event_id)
      } else {
        const changeType = reopening ? 'reopened' : closing ? 'closed' : 'stage_changed'
        await history(tx, ctx, after, {
          change_type: changeType,
          from_stage_id: from.id,
          to_stage_id: to.id,
          from_status: fromStatus,
          to_status: toStatus,
          reason: b.reason ?? null,
        })
        await event(ctx, 'deal.stage_changed', ++version, deal.id, stageEventData(after, from, to, fromStatus, toStatus, false))
      }
      const updated = await tx
        .updateTable('deals.deals')
        .set({ ...(next as object), version, updated_at: new Date() })
        .where('id', '=', deal.id)
        .returningAll()
        .executeTakeFirstOrThrow()
      await audit(ctx, reopening ? 'deal.reopened' : closing ? 'deal.closed' : 'deal.stage_changed', deal.id, ['stage_id'], b.reason ?? null)
      const body = await present(ctx.db, updated, to)
      // Přechod fáze včetně uzavření a znovuotevření (ADR-201).
      await ctx.validationRules.check('deal', 'transition', await present(ctx.db, deal, from), body)
      return { status: 200, body, headers: { ETag: etag(version) } }
    },

    async listDealHistory(ctx) {
      await loadDeal(ctx, ctx.params.id, false)
      const limit: number = ctx.query.limit
      const cursor = decodeCursor(ctx.query.cursor, 'bigint')
      let q = ctx.db.selectFrom('deals.history').selectAll().where('deal_id', '=', ctx.params.id)
      if (cursor) q = q.where('id', '>', cursor.id)
      const rows = await q.orderBy('id', 'asc').limit(limit + 1).execute()
      const page = rows.slice(0, limit)
      const last = page.at(-1)
      return {
        status: 200,
        body: { items: page.map(toHistory), next_cursor: rows.length > limit && last ? encodeCursor({ t: '', id: String(last.id) }) : null },
      }
    },

    async setDealHold(ctx) {
      const tx = ctx.db as Tx
      const { deal, stage } = await loadDeal(ctx, ctx.params.id, true)
      requireVersion(ctx.ifMatch, deal.version)
      const b = ctx.body
      let next: Partial<DealRow>
      if (b.on_hold) {
        if (statusOf(stage) !== 'open') throw problems.invalidTransition(msg('api.deals.uzavreny_obchod_nelze_pozastavit'))
        const today = await ctx.policies.today()
        const errors = []
        if (!b.on_hold_until || b.on_hold_until <= today) errors.push({ field: 'on_hold_until', message: msg('api.deals.datum_obnoveni_musi_byt') })
        if (!b.reason) errors.push({ field: 'reason', message: msg('api.deals.pozastaveni_vyzaduje_duvod') })
        if (errors.length) throw problems.validation(errors)
        // Pozastavený obchod je ve forecastu omitted. Opakované pozastavení je prodloužení (ADR-48, ADR-84).
        next = { on_hold: true, on_hold_until: b.on_hold_until, hold_reason: b.reason, forecast_category: 'omitted' }
      } else {
        if (!deal.on_hold) throw problems.invalidTransition(msg('api.deals.obchod_neni_pozastaveny'))
        next = { on_hold: false, on_hold_until: null, hold_reason: null, forecast_category: stage.forecast_category }
      }
      const version = deal.version + 1
      const updated = await tx.updateTable('deals.deals').set({ ...(next as object), version, updated_at: new Date() }).where('id', '=', deal.id).returningAll().executeTakeFirstOrThrow()
      await history(tx, ctx, updated, { change_type: 'hold_changed', reason: b.reason ?? null })
      await event(ctx, 'deal.hold_changed', version, deal.id, { deal_id: deal.id, on_hold: updated.on_hold, on_hold_until: updated.on_hold_until, cause: 'user' })
      await audit(ctx, 'deal.hold_changed', deal.id, ['on_hold', 'on_hold_until'], b.reason ?? null)
      const body = await present(ctx.db, updated, stage)
      await ctx.validationRules.check('deal', 'update', await present(ctx.db, deal, stage), body)
      return { status: 200, body, headers: { ETag: etag(version) } }
    },

    async changeDealPipeline(ctx) {
      const tx = ctx.db as Tx
      const { deal, stage: from } = await loadDeal(ctx, ctx.params.id, true)
      requireVersion(ctx.ifMatch, deal.version)
      const b = ctx.body
      if (statusOf(from) !== 'open' || deal.on_hold) throw problems.invalidTransition(msg('api.deals.pipeline_lze_zmenit_jen'))
      if (b.pipeline_id === deal.pipeline_id) throw problems.invalidTransition(msg('api.deals.obchod_uz_v_teto_pipeline'))
      const stages = await loadStages(tx, b.pipeline_id)
      const to = stages.find((s) => s.id === b.stage_id)
      if (!to) throw problems.validation([{ field: 'stage_id', message: msg('api.deals.faze_nepatri_do_cilove') }])
      if (to.archived || gatesForCreation(stages.map(toStageInfo), toStageInfo(to)).length) {
        throw problems.invalidTransition(msg('api.deals.cilova_faze_musi_byt'))
      }
      const version = deal.version + 1
      const updated = await tx
        .updateTable('deals.deals')
        .set({ pipeline_id: b.pipeline_id, stage_id: to.id, probability: to.probability, forecast_category: to.forecast_category, version, updated_at: new Date() })
        .where('id', '=', deal.id)
        .returningAll()
        .executeTakeFirstOrThrow()
      await history(tx, ctx, updated, {
        change_type: 'pipeline_changed',
        from_stage_id: from.id,
        to_stage_id: to.id,
        from_status: 'open',
        to_status: 'open',
        from_pipeline_id: deal.pipeline_id,
        to_pipeline_id: b.pipeline_id,
        reason: b.reason,
      })
      await event(ctx, 'deal.pipeline_changed', version, deal.id, {
        deal_id: deal.id,
        from_pipeline_id: deal.pipeline_id,
        to_pipeline_id: b.pipeline_id,
        from_stage_id: from.id,
        to_stage_id: to.id,
        probability: Number(to.probability),
        forecast_category: to.forecast_category,
      })
      await audit(ctx, 'deal.pipeline_changed', deal.id, ['pipeline_id', 'stage_id'], b.reason)
      const body = await present(ctx.db, updated, to)
      await ctx.validationRules.check('deal', 'transition', await present(ctx.db, deal, from), body)
      return { status: 200, body, headers: { ETag: etag(version) } }
    },
  }
}

// Veřejné API obchodů pro modul podprocesů (ADR-35).
export async function dealInfo(db: Db | Tx, id: string): Promise<{ ownerId: string; locked: boolean; closed: boolean; name: string; legalEntityId: string } | null> {
  const d = await db.selectFrom('deals.deals as d').innerJoin('deals.stages as s', 's.id', 'd.stage_id').select(['d.owner_id', 'd.name', 's.is_won', 's.is_lost', 'd.legal_entity_id']).where('d.id', '=', id).executeTakeFirst()
  if (!d) return null
  return { ownerId: d.owner_id, locked: false, closed: d.is_won || d.is_lost, name: d.name, legalEntityId: d.legal_entity_id }
}

// Dopad zneplatnění schválení podle politiky approval_invalidation_effect (ADR-65, ADR-72, ADR-84).
// revert_to_gate_stage vrátí otevřený obchod systémovou změnou do nejvyšší fáze před první fází s branou schválení slevy,
// i když je pozastavený. block_next_gate nechá obchod ve fázi.
export async function revertAfterInvalidation(ctx: RequestContext, deal: DealRow): Promise<DealRow> {
  if ((await ctx.policies.get<string>('approval_invalidation_effect')) !== 'revert_to_gate_stage') return deal
  const tx = ctx.db as Tx
  const stages = (await loadStages(tx, deal.pipeline_id)).filter((s) => !s.archived)
  const current = stages.find((s) => s.id === deal.stage_id)!
  if (statusOf(current) !== 'open') return deal
  const gateStage = stages
    .filter((s) => statusOf(s) === 'open' && ((s.gates ?? []) as Gate[]).some((g) => g.process_type === 'discount_approval'))
    .sort((a, b) => a.order - b.order)[0]
  if (!gateStage || current.order < gateStage.order) return deal
  const target = stages.filter((s) => statusOf(s) === 'open' && s.order < gateStage.order).sort((a, b) => b.order - a.order)[0]
  if (!target) return deal
  const version = deal.version + 1
  const moved = await tx
    .updateTable('deals.deals')
    .set({ stage_id: target.id, probability: target.probability, forecast_category: deal.on_hold ? 'omitted' : target.forecast_category, version, updated_at: new Date() })
    .where('id', '=', deal.id)
    .returningAll()
    .executeTakeFirstOrThrow()
  await history(tx, ctx, moved, { change_type: 'stage_changed', cause: 'approval_invalidated', actor_id: null, from_stage_id: current.id, to_stage_id: target.id, from_status: 'open', to_status: 'open' })
  await ctx.events.write(tx, {
    type: 'deal.stage_changed',
    aggregateType: 'deal',
    aggregateId: deal.id,
    aggregateVersion: version,
    actor: { type: 'system', id: null },
    correlationId: ctx.correlationId,
    data: { ...stageEventData(moved, current, target, 'open', 'open', false), cause: 'approval_invalidated' },
  })
  return moved
}

export type DealForApproval = { id: string; ownerId: string; currency: string; amount: string; listAmount: string | null; open: boolean; stageId: string; pipelineId: string; legalEntityId: string }

export async function dealForApproval(db: Db | Tx, id: string): Promise<DealForApproval | null> {
  const d = await db
    .selectFrom('deals.deals as d')
    .innerJoin('deals.stages as s', 's.id', 'd.stage_id')
    .select(['d.id', 'd.owner_id', 'd.currency', 'd.amount', 'd.list_amount', 'd.stage_id', 'd.pipeline_id', 's.is_won', 's.is_lost', 'd.legal_entity_id'])
    .where('d.id', '=', id)
    .executeTakeFirst()
  if (!d) return null
  return { id: d.id, ownerId: d.owner_id, currency: d.currency, amount: d.amount, listAmount: d.list_amount, open: !d.is_won && !d.is_lost, stageId: d.stage_id, pipelineId: d.pipeline_id, legalEntityId: d.legal_entity_id }
}

// Pozastavené obchody, kterým dnes nebo dřív skončila lhůta (ADR-69).
export async function heldDealsDue(db: Db | Tx, today: string) {
  return db.selectFrom('deals.deals').select(['id', 'owner_id', 'on_hold_until', 'name']).where('on_hold', '=', true).where('on_hold_until', '<=', today).execute()
}
