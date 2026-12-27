import { randomUUID } from 'node:crypto'
import type { Selectable } from 'kysely'
import type { Database, Db, Tx } from '../../platform/db.js'
import type { RequestContext } from '../../platform/modules.js'
import type { PolicyReader } from '../../platform/policies.js'
import { msg, problems } from '../../platform/problem.js'
import { cursorTime, decodeCursor, encodeCursor, etag, requireVersion, timeText } from '../../platform/http.js'
import { writeAudit } from '../../platform/audit.js'
import { requireActiveUsers } from '../../platform/users.js'
import { IMPORT_OBJECTS, type ImportObject } from './adapters/types.js'
import { loadMapping } from './mapping.js'
import { validationRuleNames } from '../../platform/validation-rules.js'

export type RunRow = Selectable<Database['import.runs']>
export type RunStatus = 'queued' | 'running' | 'completed' | 'stopped' | 'failed' | 'cancelled'
// min_remaining_api_requests jen u zdroje salesforce, u ostatních null. Starší běhy z C6 ho nemají.
export type RunScope = { objects: ImportObject[]; deals: 'open'; activities_since: string; attachments: false; min_remaining_api_requests?: number | null }
export type ObjectCounts = { read: number; out_of_scope: number; created: number; existing: number; failed: number; locked: number; dedupe_candidates: number }
export type RunCounts = Record<ImportObject, ObjectCounts>

export const zeroCounts = (): ObjectCounts => ({ read: 0, out_of_scope: 0, created: 0, existing: 0, failed: 0, locked: 0, dedupe_candidates: 0 })
export const emptyCounts = (): RunCounts => Object.fromEntries(IMPORT_OBJECTS.map((o) => [o, zeroCounts()])) as RunCounts

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null)

// Ostrý běh, který ze zkušebního běhu vznikl a blokuje další (ADR-160). Stejná podmínka jako index runs_one_live_per_dry.
export async function liveRunIds(db: Db | Tx, dryRunIds: string[]): Promise<Map<string, string>> {
  if (!dryRunIds.length) return new Map()
  const rows = await db
    .selectFrom('import.runs')
    .select(['id', 'dry_run_id'])
    .where('mode', '=', 'live')
    .where('dry_run_id', 'in', dryRunIds)
    .where((eb) => eb.or([eb('status', '!=', 'cancelled'), eb('started_at', 'is not', null)]))
    .execute()
  return new Map(rows.map((r) => [r.dry_run_id!, r.id]))
}

// Aktuální názvy pravidel z přehledu porušení zkušebních běhů (ADR-204). Pravidlo, které zaniklo, nemá název.
type Violation = { rule_id: string; entity: string; count: number }
export async function ruleNames(db: Db | Tx, rows: RunRow[]): Promise<Map<string, string>> {
  const ids = [...new Set(rows.flatMap((r) => ((r.rule_violations ?? []) as Violation[]).map((v) => v.rule_id)))]
  return validationRuleNames(db, ids)
}

export function toRun(r: RunRow, liveRunId: string | null = null, names: Map<string, string> = new Map()) {
  const violations = ((r.rule_violations ?? []) as Violation[])
    .map((v) => ({ rule_id: v.rule_id, entity: v.entity, name: names.get(v.rule_id) ?? null, count: v.count }))
    .sort((a, b) => a.entity.localeCompare(b.entity) || (a.name ?? '').localeCompare(b.name ?? '', 'cs') || a.rule_id.localeCompare(b.rule_id))
  return {
    id: r.id,
    source: r.source,
    mode: r.mode,
    status: r.status,
    stop_reason: r.stop_reason,
    error_code: r.error_code,
    scope: r.scope,
    dry_run_id: r.dry_run_id,
    live_run_id: r.mode === 'dry_run' ? liveRunId : null,
    mapping_version: r.mapping_version,
    source_account_id: r.source_account_id,
    default_owner_id: r.default_owner_id,
    default_phone_prefix: r.default_phone_prefix,
    current_object: r.current_object,
    counts: r.counts,
    issue_count: r.issue_count,
    rule_violations: r.mode === 'dry_run' ? violations : [],
    created_by: r.created_by,
    created_at: iso(r.created_at),
    started_at: iso(r.started_at),
    finished_at: iso(r.finished_at),
    version: r.version,
  }
}

// Výchozí rezerva denního limitu API organizace Salesforce, kterou běh nechá jiným integracím zákazníka (zadání C7.4).
// Hodnotu potvrdí vlastník, organizace Enterprise má v základu desítky tisíc volání denně.
export const SALESFORCE_DEFAULT_API_RESERVE = 5000

// Výchozí rozsah podle ADR-146: všechny druhy záznamů, otevřené obchody, aktivity za posledních 24 měsíců
// v časovém pásmu firmy, otevřené úkoly a bez příloh. Rezerva limitu API jen u zdroje salesforce.
async function effectiveScope(policies: PolicyReader, source: string, given: Partial<RunScope> | undefined): Promise<RunScope> {
  let since = given?.activities_since
  if (!since) {
    const today = await policies.today()
    const [y, m, d] = today.split('-').map(Number) as [number, number, number]
    const back = new Date(Date.UTC(y - 2, m - 1, 1))
    const last = new Date(Date.UTC(y - 2, m, 0)).getUTCDate()
    back.setUTCDate(Math.min(d, last))
    since = back.toISOString().slice(0, 10)
  }
  const objects = given?.objects?.length ? IMPORT_OBJECTS.filter((o) => given.objects!.includes(o)) : [...IMPORT_OBJECTS]
  const reserve = source === 'salesforce' ? (given?.min_remaining_api_requests ?? SALESFORCE_DEFAULT_API_RESERVE) : null
  return { objects, deals: 'open', activities_since: since, attachments: false, min_remaining_api_requests: reserve }
}

// Událost o dokončení ostrého běhu (ADR-143). Jediná událost za běh, události jednotlivých záznamů import nepublikuje.
// Nese jen počty a kódy bez osobních údajů (ADR-61). emit doplní aktéra a korelaci podle kontextu.
export type EmitEvent = (e: { type: string; aggregateType: string; aggregateId: string; aggregateVersion: number; data: Record<string, unknown> }) => Promise<unknown>
export async function publishRunCompleted(emit: EmitEvent, r: RunRow) {
  if (r.mode !== 'live') return
  await emit({
    type: 'import.run_completed',
    aggregateType: 'import_run',
    aggregateId: r.id,
    aggregateVersion: r.version,
    data: { run_id: r.id, source: r.source, result: r.status, stop_reason: r.stop_reason, counts: r.counts },
  })
}

export function createRunOperations(enabledSources: () => string[]) {
  return {
    async createImportRun(ctx: RequestContext) {
      const tx = ctx.db as Tx
      const b = ctx.body as { source: string; mode: 'dry_run' | 'live'; scope?: Partial<RunScope> & { attachments?: boolean }; dry_run_id?: string; default_owner_id?: string | null; default_phone_prefix?: string }
      if (!enabledSources().includes(b.source)) throw problems.conflict(msg('api.import.zdroj_neni_zapnuty'))
      let scope: RunScope
      let ownerId: string | null
      let prefix: string
      let dryRunId: string | null = null
      const mapping = await loadMapping(tx, b.source)
      if (b.mode === 'dry_run') {
        if (b.dry_run_id) throw problems.validation([{ field: 'dry_run_id', message: msg('api.import.jen_u_ostreho_behu') }])
        if (b.scope?.attachments) throw problems.validation([{ field: 'scope.attachments', message: msg('api.import.prilohy_zdroj_neprevadi') }])
        if (b.source !== 'salesforce' && b.scope?.min_remaining_api_requests != null) throw problems.validation([{ field: 'scope.min_remaining_api_requests', message: msg('api.import.rezerva_jen_salesforce') }])
        scope = await effectiveScope(ctx.policies, b.source, b.scope)
        ownerId = b.default_owner_id ?? null
        prefix = b.default_phone_prefix ?? '+420'
      } else {
        const extra = (['scope', 'default_owner_id', 'default_phone_prefix'] as const).filter((k) => b[k] !== undefined)
        if (extra.length) throw problems.validation(extra.map((field) => ({ field, message: msg('api.import.ostry_beh_prebira_zkusebni') })))
        if (!b.dry_run_id) throw problems.validation([{ field: 'dry_run_id', message: msg('api.import.ostry_beh_vyzaduje_zkusebni') }])
        const dry = await tx.selectFrom('import.runs').selectAll().where('id', '=', b.dry_run_id).executeTakeFirst()
        if (!dry || dry.mode !== 'dry_run' || dry.source !== b.source) throw problems.validation([{ field: 'dry_run_id', message: msg('api.import.zkusebni_beh_neexistuje') }])
        if (dry.status !== 'completed') throw problems.conflict(msg('api.import.zkusebni_beh_nedokoncen'))
        if (dry.mapping_version !== mapping.version) throw problems.conflict(msg('api.import.mapovani_se_zmenilo'))
        if ((await liveRunIds(tx, [dry.id])).size) throw problems.conflict(msg('api.import.ostry_beh_uz_existuje'))
        scope = dry.scope as RunScope
        ownerId = dry.default_owner_id
        prefix = dry.default_phone_prefix
        dryRunId = dry.id
      }
      if (ownerId) await requireActiveUsers(tx, [{ field: 'default_owner_id', id: ownerId }])
      const active = await tx.selectFrom('import.runs').select('id').where('status', 'in', ['queued', 'running']).executeTakeFirst()
      if (active) throw problems.conflict(msg('api.import.jiny_beh_probiha'))
      const id = randomUUID()
      const row = await tx
        .insertInto('import.runs')
        .values({
          id,
          source: b.source,
          mode: b.mode,
          status: 'queued',
          stop_reason: null,
          error_code: null,
          scope: JSON.stringify(scope),
          mapping: JSON.stringify(mapping.document),
          mapping_version: mapping.version,
          dry_run_id: dryRunId,
          source_account_id: null,
          default_owner_id: ownerId,
          default_phone_prefix: prefix,
          current_object: null,
          cursor: null,
          counts: JSON.stringify(emptyCounts()),
          created_by: ctx.principal.id,
          started_at: null,
          finished_at: null,
        })
        .returningAll()
        .executeTakeFirstOrThrow()
        .catch((e) => {
          // Souběžné založení zastaví jedinečný index: druhý aktivní běh, nebo druhý ostrý běh ze stejného zkušebního (ADR-160).
          if (e?.code === '23505' && e.constraint === 'runs_one_live_per_dry') throw problems.conflict(msg('api.import.ostry_beh_uz_existuje'))
          if (e?.code === '23505') throw problems.conflict(msg('api.import.jiny_beh_probiha'))
          throw e
        })
      await writeAudit(tx, { actorType: 'user', actorId: ctx.principal.id, action: 'import.run_created', entityType: 'import_run', entityId: id, changedFields: Object.keys(b), reason: `${b.source}:${b.mode}`, correlationId: ctx.correlationId })
      return { status: 202, body: toRun(row), headers: { ETag: etag(row.version) } }
    },

    async listImportRuns(ctx: RequestContext) {
      const limit: number = ctx.query.limit
      const cursor = decodeCursor(ctx.query.cursor)
      let q = ctx.db.selectFrom('import.runs').selectAll().select(timeText('created_at'))
      if (ctx.query.status) q = q.where('status', '=', ctx.query.status)
      if (cursor) {
        const t = cursorTime(cursor.t)
        q = q.where((eb) => eb.or([eb('created_at', '<', t), eb.and([eb('created_at', '=', t), eb('id', '<', cursor.id)])]))
      }
      const rows = await q.orderBy('created_at', 'desc').orderBy('id', 'desc').limit(limit + 1).execute()
      const page = rows.slice(0, limit)
      const last = page.at(-1)
      const live = await liveRunIds(ctx.db, page.filter((r) => r.mode === 'dry_run').map((r) => r.id))
      const names = await ruleNames(ctx.db, page)
      return { status: 200, body: { items: page.map((r) => toRun(r, live.get(r.id) ?? null, names)), next_cursor: rows.length > limit && last ? encodeCursor({ t: last.cursor_t, id: last.id }) : null } }
    },

    async getImportRun(ctx: RequestContext) {
      const r = await ctx.db.selectFrom('import.runs').selectAll().where('id', '=', ctx.params.id).executeTakeFirst()
      if (!r) throw problems.notFound()
      const live = r.mode === 'dry_run' ? await liveRunIds(ctx.db, [r.id]) : new Map<string, string>()
      return { status: 200, body: toRun(r, live.get(r.id) ?? null, await ruleNames(ctx.db, [r])), headers: { ETag: etag(r.version) } }
    },

    async listImportRunIssues(ctx: RequestContext) {
      const r = await ctx.db.selectFrom('import.runs').select('id').where('id', '=', ctx.params.id).executeTakeFirst()
      if (!r) throw problems.notFound()
      const limit: number = ctx.query.limit
      const cursor = decodeCursor(ctx.query.cursor, 'bigint')
      let q = ctx.db.selectFrom('import.run_issues').selectAll().where('run_id', '=', r.id)
      if (ctx.query.severity) q = q.where('severity', '=', ctx.query.severity)
      if (cursor) q = q.where('id', '>', cursor.id)
      const rows = await q.orderBy('id').limit(limit + 1).execute()
      const page = rows.slice(0, limit)
      const last = page.at(-1)
      const items = page.map((i) => ({ id: Number(i.id), severity: i.severity, object: i.object, source_id: i.source_id, field: i.field, code: i.code, created_at: iso(i.created_at) }))
      return { status: 200, body: { items, next_cursor: rows.length > limit && last ? encodeCursor({ t: '', id: String(last.id) }) : null } }
    },

    // Zapsané stránky zůstávají, další běh pokračuje díky původu bez zdvojení. Pracovník zrušení pozná před další stránkou.
    async cancelImportRun(ctx: RequestContext) {
      const tx = ctx.db as Tx
      const r = await tx.selectFrom('import.runs').selectAll().where('id', '=', ctx.params.id).forUpdate().executeTakeFirst()
      if (!r) throw problems.notFound()
      requireVersion(ctx.ifMatch, r.version)
      if (r.status !== 'queued' && r.status !== 'running') throw problems.invalidTransition(msg('api.import.beh_nelze_zrusit'))
      const updated = await tx
        .updateTable('import.runs')
        .set({ status: 'cancelled', finished_at: new Date(), version: r.version + 1 })
        .where('id', '=', r.id)
        .returningAll()
        .executeTakeFirstOrThrow()
      await tx.deleteFrom('import.run_planned').where('run_id', '=', r.id).execute()
      await writeAudit(tx, { actorType: 'user', actorId: ctx.principal.id, action: 'import.run_cancelled', entityType: 'import_run', entityId: r.id, changedFields: ['status'], correlationId: ctx.correlationId })
      await publishRunCompleted((e) => ctx.events.write(tx, { ...e, actor: { type: 'user', id: ctx.principal.id }, correlationId: ctx.correlationId }), updated)
      return { status: 200, body: toRun(updated), headers: { ETag: etag(updated.version) } }
    },
  }
}

