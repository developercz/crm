import { sql, type RawBuilder, type SqlBool } from 'kysely'
import { checkCondition, DEFAULT_LIMITS, personalValueFilters, toQuery, type Condition, type Limits } from '@crm/conditions'
import { writeAudit } from '../../platform/audit.js'
import { json, type TenantTx } from '../../platform/db.js'
import { etag, requireVersion } from '../../platform/http.js'
import type { ApiContext, ModuleDefinition } from '../../platform/modules.js'
import type { PolicyReader } from '../../platform/policies.js'
import { msg, ProblemError, problems, type FieldError } from '../../platform/problem.js'
import type { QuotaBackend } from '../../platform/quota.js'
import { querySql, type SegmentFieldDef, type SegmentFieldProvider, type SubscriberKey, type SubscriberRow } from '../../platform/segment-sql.js'
import type { AudiencePort } from '../audience/index.js'
import type { ConsentPort } from '../consent/index.js'
import type { DeliveryPort } from '../delivery/index.js'
import type { TenantsPort } from '../tenants/index.js'

// Segmenty (ADR-282, ADR-284). Segment je podmínka jazyka @crm/conditions nad poli odběratele bez stavu před zápisem.
// Pole dodávají moduly, které data vlastní (audience, consent, delivery a přes registraci campaigns). Vyhodnocení nad
// všemi odběrateli je dotaz v Postgresu: podmínka se přeloží na neutrální strom a ten na SQL s hodnotami jako parametry.
// Shodu SQL s vyhodnocením v paměti hlídá test vlastností. Audit nese jen id a názvy polí, nikdy podmínku.

export type SegmentRow = { id: string; name: string; description: string | null; condition: Condition; status: 'active' | 'archived'; created_by: string | null; created_at: Date; updated_at: Date; version: number }
export type Eligibility = { matching: number; eligible: number; excluded: { no_consent: number; suppressed: number; locked: number } }

export type SegmentsPort = {
  // Pole dalšího modulu (počítaná pole zapojení z kampaní). Obousměrná vazba jen přes port (ADR-37).
  registerProvider(provider: SegmentFieldProvider): void
  fields(tx: TenantTx, locale: string): Promise<SegmentFieldDef[]>
  get(tx: TenantTx, id: string): Promise<SegmentRow | null>
  // Statická kontrola podmínky proti aktuálním polím, mezím z politiky a pravidlu osobních údajů. Vrací chyby s cestou.
  check(tx: TenantTx, condition: unknown, path: string): Promise<FieldError[]>
  // Podmínka segmentu a podmínka příjemce kampaně s účelem: souhlas udělený a adresa nepotlačená (ADR-286).
  eligibility(tx: TenantTx, condition: Condition, purposeKey: string): Promise<Eligibility>
  // Příjemci po stránkách podle id: podmínka, souhlas s účelem, nepotlačená adresa a bez zámku výmazu.
  eligibleRecipients(tx: TenantTx, condition: Condition, purposeKey: string, opts: { afterId: string | null; limit: number }): Promise<SubscriberKey[]>
  // Hodnoty polí v paměti pro vyhodnocení jednoho odběratele a test shody SQL s vyhodnocením.
  values(tx: TenantTx, subscribers: SubscriberKey[], locale: string): Promise<{ fields: SegmentFieldDef[]; values: Map<string, Record<string, unknown>> }>
  matchingIds(tx: TenantTx, condition: Condition): Promise<string[]>
  today(tx: TenantTx): Promise<string>
}

export type SegmentsDeps = {
  policies: PolicyReader
  quota: QuotaBackend
  audience: AudiencePort
  consent: ConsentPort
  delivery: DeliveryPort
  tenants: TenantsPort
}

const COLUMNS = ['id', 'name', 'description', 'condition', 'status', 'created_by', 'created_at', 'updated_at', 'version'] as const
const body = (r: SegmentRow) => ({ id: r.id, name: r.name, description: r.description, condition: r.condition, status: r.status, created_by: r.created_by, created_at: r.created_at.toISOString(), updated_at: r.updated_at.toISOString(), version: r.version })

const dayIn = (timeZone: string, now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)

// Klíče textů chyb podmínky jsou společné pro segmenty a podmínky bloků šablon (api.conditions.<kód>).
export const conditionMessage = (code: string, params?: Record<string, unknown>) => msg(`api.conditions.${code}`, params)

export function segmentsModule(deps: SegmentsDeps): { module: ModuleDefinition; port: SegmentsPort } {
  const providers: SegmentFieldProvider[] = [...deps.audience.segmentProviders(), deps.consent.segmentProvider(), deps.delivery.segmentProvider()]

  const limits = async (tx: TenantTx): Promise<Limits> => ({ ...DEFAULT_LIMITS, maxNodes: await deps.policies.get<number>(tx, 'segment_condition_max_nodes') })

  const allFields = async (tx: TenantTx, locale: string) => {
    const out: { field: SegmentFieldDef; provider: SegmentFieldProvider }[] = []
    for (const p of providers) for (const field of await p.fields(tx, locale)) out.push({ field, provider: p })
    return out
  }

  const today = async (tx: TenantTx) => dayIn((await deps.tenants.info(tx)).timeZone)

  // Výraz podmínky nad řádkem odběratele. Pole, které žádný poskytovatel nezná, je prázdné jako v paměti.
  const whereOf = async (tx: TenantTx, condition: Condition): Promise<(row: SubscriberRow) => RawBuilder<SqlBool>> => {
    const fields = await allFields(tx, 'cs-CZ')
    const byKey = new Map(fields.map((f) => [f.field.key, f]))
    const node = toQuery(condition, new Map(fields.map((f) => [f.field.key, f.field])), { today: await today(tx) })
    return (row) => querySql(node, (key) => {
      const f = byKey.get(key)
      return f ? f.provider.valueSql(f.field, row) : null
    })
  }

  // Strop času dotazu nad všemi odběrateli platí jen pro tuto transakci.
  const timeout = async (tx: TenantTx) => {
    const ms = await deps.policies.get<number>(tx, 'segment_statement_timeout_ms')
    await sql`SELECT set_config('statement_timeout', ${String(ms)}, true)`.execute(tx)
  }

  const purposeCondition = (purposeKey: string): Condition[] => [
    { field: `consent.${purposeKey}`, op: 'eq', value: 'granted' },
    { field: 'suppressed', op: 'eq', value: false },
  ]

  const port: SegmentsPort = {
    registerProvider(provider) {
      providers.push(provider)
    },
    async fields(tx, locale) {
      return (await allFields(tx, locale)).map((f) => f.field)
    },
    async get(tx, id) {
      return ((await tx.selectFrom('segments.segments').select([...COLUMNS]).where('id', '=', id).executeTakeFirst()) as SegmentRow | undefined) ?? null
    },
    async check(tx, condition, path) {
      const fields = (await allFields(tx, 'cs-CZ')).map((f) => f.field)
      const errors = checkCondition(condition, fields, await limits(tx), path, { previous: false })
      const all = errors.length ? errors : personalValueFilters(condition, fields, path)
      return all.map((e) => ({ field: e.path, message: conditionMessage(e.code, e.params) }))
    },
    async eligibility(tx, condition, purposeKey) {
      await timeout(tx)
      const base = await whereOf(tx, condition)
      const consent = await whereOf(tx, { all: [condition, purposeCondition(purposeKey)[0]!] })
      const eligibleWhere = await whereOf(tx, { all: [condition, ...purposeCondition(purposeKey)] })
      const matching = await deps.audience.countSegment(tx, base, { locks: 'any' })
      const withConsent = await deps.audience.countSegment(tx, consent, { locks: 'any' })
      const notSuppressed = await deps.audience.countSegment(tx, eligibleWhere, { locks: 'any' })
      const eligible = await deps.audience.countSegment(tx, eligibleWhere, { locks: 'unlocked' })
      return { matching, eligible, excluded: { no_consent: matching - withConsent, suppressed: withConsent - notSuppressed, locked: notSuppressed - eligible } }
    },
    async eligibleRecipients(tx, condition, purposeKey, opts) {
      await timeout(tx)
      return deps.audience.selectSegment(tx, await whereOf(tx, { all: [condition, ...purposeCondition(purposeKey)] }), { afterId: opts.afterId, limit: opts.limit, unlockedOnly: true })
    },
    async values(tx, subscribers, locale) {
      const fields = await allFields(tx, locale)
      const out = new Map<string, Record<string, unknown>>(subscribers.map((s) => [s.id, {}]))
      for (const p of providers) {
        const own = fields.filter((f) => f.provider === p).map((f) => f.field)
        const vals = await p.values(tx, subscribers, own)
        for (const [id, v] of vals) Object.assign(out.get(id) ?? {}, v)
      }
      return { fields: fields.map((f) => f.field), values: out }
    },
    async matchingIds(tx, condition) {
      const where = await whereOf(tx, condition)
      const ids: string[] = []
      let after: string | null = null
      for (;;) {
        const page = await deps.audience.selectSegment(tx, where, { afterId: after, limit: 1000, unlockedOnly: false })
        ids.push(...page.map((p) => p.id))
        if (page.length < 1000) return ids
        after = page.at(-1)!.id
      }
    },
    today,
  }

  const audit = (ctx: ApiContext, action: string, id: string, fields: string[]) =>
    writeAudit(ctx.tx, { actorType: ctx.principal.kind, actorId: ctx.principal.id, action, entityType: 'segment', entityId: id, changedFields: fields, correlationId: ctx.correlationId })

  const requireValid = async (tx: TenantTx, condition: unknown, path: string) => {
    const errors = await port.check(tx, condition, path)
    if (errors.length) throw problems.validation(errors)
  }

  const activeLimit = async (tx: TenantTx) => {
    const max = await deps.policies.get<number>(tx, 'segments_max_active')
    const r = await tx.selectFrom('segments.segments').select((eb) => eb.fn.countAll<string>().as('n')).where('status', '=', 'active').executeTakeFirstOrThrow()
    if (Number(r.n) >= max) throw problems.conflict(msg('api.segments.prilis_mnoho_segmentu', { max }))
  }

  return {
    port,
    module: {
      id: 'segments',
      category: 'domain',
      dependsOn: ['tenants', 'audience', 'consent', 'delivery'],
      schema: 'segments',
      operations: {
        async listSegmentFields(ctx) {
          const fields = await port.fields(ctx.tx, ctx.locale)
          const l = await limits(ctx.tx)
          return { status: 200, body: { items: fields.map((f) => ({ key: f.key, type: f.type, ...(f.values ? { values: [...f.values] } : {}), group: f.group, label: f.label, personal: f.personal })), limits: { max_nodes: l.maxNodes, max_depth: l.maxDepth, max_list: l.maxList } } }
        },
        async listSegments(ctx) {
          let q = ctx.tx.selectFrom('segments.segments').select([...COLUMNS])
          if (ctx.query.status) q = q.where('status', '=', String(ctx.query.status))
          const rows = (await q.orderBy('updated_at', 'desc').orderBy('id').execute()) as SegmentRow[]
          return { status: 200, body: { items: rows.map(body) } }
        },
        async createSegment(ctx) {
          const b = ctx.body as { name: string; description?: string | null; condition: Condition }
          await requireValid(ctx.tx, b.condition, 'condition')
          await activeLimit(ctx.tx)
          const row = (await ctx.tx
            .insertInto('segments.segments')
            .values({ tenant_id: ctx.tenantId, name: b.name.trim(), description: b.description ?? null, condition: json(b.condition), created_by: ctx.principal.id, updated_by: ctx.principal.id })
            .returning([...COLUMNS])
            .executeTakeFirstOrThrow()) as SegmentRow
          await audit(ctx, 'segments.created', row.id, ['name', 'condition'])
          return { status: 201, body: body(row), headers: { ETag: etag(row.version) } }
        },
        async getSegment(ctx) {
          const row = await port.get(ctx.tx, String(ctx.params.id))
          if (!row) throw problems.notFound()
          return { status: 200, body: body(row), headers: { ETag: etag(row.version) } }
        },
        async updateSegment(ctx) {
          const row = await port.get(ctx.tx, String(ctx.params.id))
          if (!row) throw problems.notFound()
          requireVersion(ctx.ifMatch, row.version)
          const b = ctx.body as { name?: string; description?: string | null; condition?: Condition; status?: 'active' | 'archived' }
          // Neměněná podmínka se znovu nekontroluje, aby archivace pole nebo snížení stropu uložený segment nerozbila (jako ADR-201 bod 4).
          if (b.condition !== undefined && JSON.stringify(b.condition) !== JSON.stringify(row.condition)) await requireValid(ctx.tx, b.condition, 'condition')
          if (b.status === 'active' && row.status === 'archived') await activeLimit(ctx.tx)
          const set: Record<string, unknown> = { updated_by: ctx.principal.id, updated_at: new Date() }
          if (b.name !== undefined) set.name = b.name.trim()
          if (b.description !== undefined) set.description = b.description
          if (b.condition !== undefined) set.condition = json(b.condition)
          if (b.status !== undefined) set.status = b.status
          const updated = (await ctx.tx
            .updateTable('segments.segments')
            .set((eb) => ({ ...set, version: eb('version', '+', 1) }))
            .where('id', '=', row.id)
            .returning([...COLUMNS])
            .executeTakeFirstOrThrow()) as SegmentRow
          await audit(ctx, b.status === 'archived' ? 'segments.archived' : 'segments.updated', row.id, Object.keys(b))
          return { status: 200, body: body(updated), headers: { ETag: etag(updated.version) } }
        },
        async previewSegment(ctx) {
          const b = ctx.body as { condition: Condition; purpose_key?: string }
          const perHour = await deps.policies.get<number>(ctx.tx, 'segment_previews_per_user_per_hour')
          const d = await deps.quota.take(`segment-preview:${ctx.tenantId}:${ctx.principal.id}`, perHour, perHour / 60)
          if (!d.allowed) throw problems.rateLimited(Math.max(1, d.retryAfterSeconds))
          await requireValid(ctx.tx, b.condition, 'condition')
          if (b.purpose_key && !(await deps.consent.purposeByKey(ctx.tx, b.purpose_key))) throw problems.validation([{ field: 'purpose_key', message: msg('api.campaigns.neznamy_ucel') }])
          try {
            const evaluatedAt = new Date().toISOString()
            if (!b.purpose_key) {
              await timeout(ctx.tx)
              const matching = await deps.audience.countSegment(ctx.tx, await whereOf(ctx.tx, b.condition), { locks: 'any' })
              return { status: 200, body: { matching, eligible: null, excluded: null, evaluated_at: evaluatedAt } }
            }
            const e = await port.eligibility(ctx.tx, b.condition, b.purpose_key)
            return { status: 200, body: { ...e, evaluated_at: evaluatedAt } }
          } catch (e) {
            // Zrušený dotaz po statement_timeout (57014) je dočasná nedostupnost, ne chyba serveru.
            if ((e as { code?: string }).code === '57014') throw new ProblemError(503, 'segment-timeout', msg('api.segments.nahled_trva_prilis_dlouho'), undefined, [], { 'Retry-After': '30' })
            throw e
          }
        },
      },
    },
  }
}
