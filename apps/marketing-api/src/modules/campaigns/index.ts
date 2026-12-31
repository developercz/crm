import { sql } from 'kysely'
import type { Condition } from '@crm/conditions'
import { writeAudit } from '../../platform/audit.js'
import type { Senders } from '../../platform/config.js'
import { withTenant, type Db, type TenantTx } from '../../platform/db.js'
import { etag, requireVersion } from '../../platform/http.js'
import type { Metrics } from '../../platform/metrics.js'
import type { ApiContext, ModuleDefinition, QueueItem } from '../../platform/modules.js'
import type { PolicyReader } from '../../platform/policies.js'
import { msg, problems, RetryableError } from '../../platform/problem.js'
import { enqueue } from '../../platform/queue.js'
import type { SegmentFieldProvider } from '../../platform/segment-sql.js'
import type { AudiencePort } from '../audience/index.js'
import type { ConsentPort } from '../consent/index.js'
import { listUnsubscribeHeaders, TransportUnavailable, type DeliveryPort, type EmailTransport } from '../delivery/index.js'
import type { SegmentsPort } from '../segments/index.js'
import type { SettingsPort } from '../settings/index.js'
import type { TemplatesPort } from '../templates/index.js'
import type { TenantsPort } from '../tenants/index.js'
import { zonedInput, zonedInstant } from '@crm/i18n-runtime'

// Kampaně (ADR-285 až ADR-287). Koncept s připnutou verzí šablony, segmentem a účelem souhlasu se naplánuje na místní
// čas v pásmu tenanta. V okamžiku odeslání vznikne snímek příjemců jedním dotazem v konzistentní transakci: odběratelé
// segmentu s uděleným souhlasem, nepotlačenou adresou a bez zámku výmazu. Těsně před předáním každé zprávy poskytovateli
// se souhlas, potlačení, zámek a výmaz ověří znovu (zařazení do odeslání). Zprávy odchází po dávkách z outboxu přes port
// EmailTransport s hlavičkami odhlášení jedním kliknutím. Přehled nese jen počty. Adresa ani obsah se neukládají.

export type CampaignStatus = 'draft' | 'scheduled' | 'sending' | 'sent' | 'cancelled' | 'failed'
export type FailureCode = 'segment_invalid' | 'segment_archived' | 'template_invalid' | 'purpose_invalid' | 'sender_identity_missing' | 'sender_not_configured' | 'too_many_recipients'

type CampaignRow = {
  id: string
  name: string
  status: CampaignStatus
  template_id: string
  template_version: number
  segment_id: string
  purpose_key: string
  scheduled_at: Date | null
  scheduled_local: string | null
  time_zone: string | null
  snapshot_at: Date | null
  completed_at: Date | null
  cancelled_at: Date | null
  failure_code: FailureCode | null
  excluded_no_consent: number
  excluded_suppressed: number
  excluded_locked: number
  created_by: string | null
  created_at: Date
  updated_at: Date
  version: number
}
const COLUMNS = ['id', 'name', 'status', 'template_id', 'template_version', 'segment_id', 'purpose_key', 'scheduled_at', 'scheduled_local', 'time_zone', 'snapshot_at', 'completed_at', 'cancelled_at', 'failure_code', 'excluded_no_consent', 'excluded_suppressed', 'excluded_locked', 'created_by', 'created_at', 'updated_at', 'version'] as const

export type CampaignsDeps = {
  db: Db
  policies: PolicyReader
  metrics: Metrics | null
  transport: EmailTransport
  senders: Map<string, Senders>
  audience: AudiencePort
  consent: ConsentPort
  delivery: DeliveryPort
  segments: SegmentsPort
  settings: SettingsPort
  templates: TemplatesPort
  tenants: TenantsPort
}

const iso = (d: Date | null) => d?.toISOString() ?? null
// Kalendářně platný místní čas RRRR-MM-DDTHH:MM (31. 2. ani 24:00 neprojde).
const validLocal = (s: string) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(s)
  if (!m) return false
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])))
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]) && Number(m[4]) < 24 && Number(m[5]) < 60
}
const SKIP_REASONS = ['no_consent', 'suppressed', 'locked', 'erased'] as const
type SkipReason = (typeof SKIP_REASONS)[number]

export function campaignsModule(deps: CampaignsDeps): { module: ModuleDefinition } {
  // Počítaná pole zapojení pro segmenty z odeslaných kampaní (plán oddíl 12). Jiná pole zapojení (kliky, otevření,
  // skóre) přibudou s daty M9 a M11.
  const engagement: SegmentFieldProvider = {
    group: 'engagement',
    async fields() {
      return [
        { key: 'campaigns_received_30d', type: 'number', group: 'engagement', label: null, personal: false },
        { key: 'last_campaign_sent_at', type: 'datetime', group: 'engagement', label: null, personal: false },
      ]
    },
    valueSql(field) {
      if (field.key === 'campaigns_received_30d') return sql`to_jsonb((SELECT count(*) FROM campaigns.recipients r WHERE r.subscriber_id = s.id AND r.status = 'sent' AND r.sent_at >= now() - interval '30 days'))`
      if (field.key === 'last_campaign_sent_at') return sql`to_jsonb((SELECT date_trunc('milliseconds', max(r.sent_at)) FROM campaigns.recipients r WHERE r.subscriber_id = s.id AND r.status = 'sent'))`
      return sql`NULL::jsonb`
    },
    async values(tx, subscribers) {
      const out = new Map<string, Record<string, unknown>>(subscribers.map((x) => [x.id, { campaigns_received_30d: 0, last_campaign_sent_at: null }]))
      if (!subscribers.length) return out
      const rows = await sql<{ subscriber_id: string; n: number; last: Date | null }>`
        SELECT subscriber_id, count(*) FILTER (WHERE sent_at >= now() - interval '30 days')::int AS n, date_trunc('milliseconds', max(sent_at)) AS last
          FROM campaigns.recipients WHERE status = 'sent' AND subscriber_id = ANY(${subscribers.map((x) => x.id)}::uuid[]) GROUP BY subscriber_id`.execute(tx)
      for (const r of rows.rows) out.set(r.subscriber_id, { campaigns_received_30d: r.n, last_campaign_sent_at: iso(r.last) })
      return out
    },
  }
  deps.segments.registerProvider(engagement)

  const load = async (tx: TenantTx, id: string, lock = false) => {
    let q = tx.selectFrom('campaigns.campaigns').select([...COLUMNS]).where('id', '=', id)
    if (lock) q = q.forUpdate()
    return ((await q.executeTakeFirst()) as CampaignRow | undefined) ?? null
  }

  const stats = async (tx: TenantTx, ids: string[]) => {
    const out = new Map<string, Record<string, number>>()
    if (!ids.length) return out
    const rows = await tx.selectFrom('campaigns.recipients').select(['campaign_id', 'status', 'skip_reason', (eb) => eb.fn.countAll<string>().as('n')]).where('campaign_id', 'in', ids).groupBy(['campaign_id', 'status', 'skip_reason']).execute()
    for (const r of rows) {
      const m = out.get(r.campaign_id) ?? {}
      const k = r.status === 'skipped' ? `skipped:${r.skip_reason}` : r.status
      m[k] = (m[k] ?? 0) + Number(r.n)
      out.set(r.campaign_id, m)
    }
    return out
  }

  const body = (c: CampaignRow, s: Record<string, number> = {}) => {
    const n = (k: string) => s[k] ?? 0
    const skipped = Object.fromEntries(SKIP_REASONS.map((r) => [r, n(`skipped:${r}`)])) as Record<SkipReason, number>
    return {
      id: c.id,
      name: c.name,
      status: c.status,
      template_id: c.template_id,
      template_version: c.template_version,
      segment_id: c.segment_id,
      purpose_key: c.purpose_key,
      scheduled_at: iso(c.scheduled_at),
      scheduled_local: c.scheduled_local,
      time_zone: c.time_zone ?? '',
      snapshot_at: iso(c.snapshot_at),
      completed_at: iso(c.completed_at),
      cancelled_at: iso(c.cancelled_at),
      failure_code: c.failure_code,
      stats: {
        recipients: n('queued') + n('sent') + n('failed') + n('cancelled') + Object.values(skipped).reduce((a, b) => a + b, 0),
        queued: n('queued'),
        sent: n('sent'),
        failed: n('failed'),
        cancelled: n('cancelled'),
        skipped,
        excluded_at_snapshot: { no_consent: c.excluded_no_consent, suppressed: c.excluded_suppressed, locked: c.excluded_locked },
      },
      created_by: c.created_by,
      created_at: c.created_at.toISOString(),
      updated_at: c.updated_at.toISOString(),
      version: c.version,
    }
  }

  const respond = async (tx: TenantTx, c: CampaignRow, status = 200) => {
    const s = (await stats(tx, [c.id])).get(c.id)
    const tz = c.time_zone ?? (await deps.tenants.info(tx)).timeZone
    return { status, body: body({ ...c, time_zone: tz }, s), headers: { ETag: etag(c.version) } }
  }

  // Účel kampaně: aktivní, typu marketing (obchodní sdělení) a se základem souhlas. Výjimku pro vlastní zákazníky
  // kampaň zatím nepoužije, protože Marketing nezná nákupy kontaktů (ADR-285, bod pro vlastníka).
  const purposeOk = async (tx: TenantTx, key: string) => {
    const p = await deps.consent.purposeByKey(tx, key)
    return !!p && p.status === 'active' && p.type === 'marketing' && p.legalBasis === 'consent'
  }

  const validateRefs = async (tx: TenantTx, input: { templateId: string; version: number | null; segmentId: string; purposeKey: string }) => {
    const errors: { field: string; message: ReturnType<typeof msg> }[] = []
    const resolved = await templateVersion(tx, input.templateId, input.version)
    if (!resolved) errors.push({ field: input.version ? 'template_version' : 'template_id', message: msg('api.campaigns.sablona_neexistuje') })
    const seg = await deps.segments.get(tx, input.segmentId)
    if (!seg) errors.push({ field: 'segment_id', message: msg('api.campaigns.segment_neexistuje') })
    else if (seg.status !== 'active') errors.push({ field: 'segment_id', message: msg('api.campaigns.segment_archivovany') })
    if (!(await purposeOk(tx, input.purposeKey))) errors.push({ field: 'purpose_key', message: msg('api.campaigns.ucel_nevhodny') })
    if (errors.length) throw problems.validation(errors)
    return resolved!
  }

  // Platná nebo zadaná verze šablony přes port šablon, bez čtení cizího schématu.
  const templateVersion = async (tx: TenantTx, templateId: string, version: number | null): Promise<number | null> => {
    const v = version ?? (await deps.templates.currentVersion(tx, templateId))
    if (v === null) return null
    return (await deps.templates.versionExists(tx, templateId, v)) ? v : null
  }

  const audit = (ctx: ApiContext, action: string, id: string, fields: string[] = []) =>
    writeAudit(ctx.tx, { actorType: ctx.principal.kind, actorId: ctx.principal.id, action, entityType: 'campaign', entityId: id, changedFields: fields, correlationId: ctx.correlationId })

  const requireStatus = (c: CampaignRow, allowed: CampaignStatus[]) => {
    if (!allowed.includes(c.status)) throw problems.conflict(msg('api.campaigns.nepovoleny_stav', { status: c.status }))
  }

  const update = async (tx: TenantTx, id: string, set: Record<string, unknown>) =>
    (await tx
      .updateTable('campaigns.campaigns')
      .set((eb) => ({ ...set, updated_at: new Date(), version: eb('version', '+', 1) }))
      .where('id', '=', id)
      .returning([...COLUMNS])
      .executeTakeFirstOrThrow()) as CampaignRow

  // Kontrola před naplánováním i před snímkem. Vrací kód důvodu, proč kampaň nejde odeslat, nebo null.
  const sendability = async (tx: TenantTx, tenantId: string, c: CampaignRow): Promise<{ code: FailureCode; message: ReturnType<typeof msg> } | null> => {
    if (!(await deps.settings.senderIdentity(tx))) return { code: 'sender_identity_missing', message: msg('api.templates.chybi_identifikace_odesilatele') }
    if (!deps.senders.get(tenantId)?.bulk) return { code: 'sender_not_configured', message: msg('api.templates.odesilatel_neni_nastaven') }
    if (!(await deps.templates.versionUsable(tx, c.template_id, c.template_version))) return { code: 'template_invalid', message: msg('api.campaigns.sablona_nejde_vykreslit') }
    const seg = await deps.segments.get(tx, c.segment_id)
    if (!seg || seg.status !== 'active') return { code: 'segment_archived', message: msg('api.campaigns.segment_archivovany') }
    // Pole podmínky musí pořád existovat a mít účel segmentace (ADR-266 bod 3). Jinak by se segment vyhodnotil jinak,
    // než jak ho uživatel uložil.
    if ((await deps.segments.check(tx, seg.condition, 'condition')).length) return { code: 'segment_invalid', message: msg('api.campaigns.segment_neplatny') }
    if (!(await purposeOk(tx, c.purpose_key))) return { code: 'purpose_invalid', message: msg('api.campaigns.ucel_nevhodny') }
    return null
  }

  // ---------- snímek příjemců ----------

  async function snapshot(tenantId: string, id: string): Promise<void> {
    try {
      await withTenant(
        deps.db,
        tenantId,
        async (tx) => {
          const c = (await tx.selectFrom('campaigns.campaigns').select([...COLUMNS]).where('id', '=', id).where('status', '=', 'scheduled').forUpdate().skipLocked().executeTakeFirst()) as CampaignRow | undefined
          if (!c || !c.scheduled_at || c.scheduled_at.getTime() > Date.now()) return
          const fail = async (code: FailureCode) => {
            await update(tx, c.id, { status: 'failed', failure_code: code, completed_at: new Date() })
            await writeAudit(tx, { actorType: 'system', actorId: null, action: 'campaigns.failed', entityType: 'campaign', entityId: c.id, changedFields: [code], correlationId: null })
          }
          const problem = await sendability(tx, tenantId, c)
          if (problem) return fail(problem.code)
          const seg = (await deps.segments.get(tx, c.segment_id))!
          const condition = seg.condition as Condition
          const e = await deps.segments.eligibility(tx, condition, c.purpose_key)
          if (e.eligible > (await deps.policies.get<number>(tx, 'campaign_max_recipients'))) return fail('too_many_recipients')
          const batch = await deps.policies.get<number>(tx, 'campaign_batch_size')
          let after: string | null = null
          let total = 0
          for (;;) {
            const page = await deps.segments.eligibleRecipients(tx, condition, c.purpose_key, { afterId: after, limit: batch })
            if (!page.length) break
            const rows = await tx.insertInto('campaigns.recipients').values(page.map((p) => ({ tenant_id: tenantId, campaign_id: c.id, subscriber_id: p.id, skip_reason: null, failure_code: null, provider_message_id: null, sent_at: null }))).returning('id').execute()
            await enqueue(tx, 'campaigns.send_batch', { campaign_id: c.id, recipient_ids: rows.map((r) => r.id) })
            total += rows.length
            after = page.at(-1)!.id
            if (page.length < batch) break
          }
          const now = new Date()
          await update(tx, c.id, { status: total ? 'sending' : 'sent', snapshot_at: now, completed_at: total ? null : now, excluded_no_consent: e.excluded.no_consent, excluded_suppressed: e.excluded.suppressed, excluded_locked: e.excluded.locked })
          await writeAudit(tx, { actorType: 'system', actorId: null, action: 'campaigns.snapshot_taken', entityType: 'campaign', entityId: c.id, changedFields: [`recipients:${total}`], correlationId: null })
        },
        { repeatableRead: true },
      )
    } catch (e) {
      // Vypršený čas dotazu (57014) nebo souběh (40001): kampaň zůstane naplánovaná a další běh úlohy snímek zopakuje.
      const code = (e as { code?: string }).code
      if (code !== '57014' && code !== '40001') throw e
      await withTenant(deps.db, tenantId, (tx) => tx.updateTable('campaigns.campaigns').set((eb) => ({ snapshot_attempts: eb('snapshot_attempts', '+', 1) })).where('id', '=', id).execute())
    }
  }

  async function dispatch(tenantId: string) {
    const due = await withTenant(deps.db, tenantId, async (tx) => (await tx.selectFrom('campaigns.campaigns').select('id').where('status', '=', 'scheduled').where('scheduled_at', '<=', new Date()).orderBy('scheduled_at').limit(20).execute()).map((r) => r.id))
    for (const id of due) await snapshot(tenantId, id)
  }

  // ---------- odeslání dávky ----------

  async function sendBatch(item: QueueItem): Promise<'done' | 'ignored'> {
    const campaignId = String(item.payload.campaign_id)
    const ids = (item.payload.recipient_ids as string[]) ?? []
    const prepared = await withTenant(deps.db, item.tenantId, async (tx) => {
      const c = await load(tx, campaignId)
      if (!c) return null
      const queued = await tx.selectFrom('campaigns.recipients').select(['id', 'subscriber_id']).where('campaign_id', '=', campaignId).where('id', 'in', ids.length ? ids : ['00000000-0000-4000-8000-000000000000']).where('status', '=', 'queued').execute()
      if (!queued.length) return null
      if (c.status === 'cancelled' || c.status === 'failed') {
        await tx.updateTable('campaigns.recipients').set({ status: 'cancelled' }).where('id', 'in', queued.map((q) => q.id)).where('status', '=', 'queued').execute()
        return null
      }
      if (c.status !== 'sending') return null
      if (!(await deps.delivery.sendingOpen(tx))) return { blocked: true as const }
      const from = deps.senders.get(item.tenantId)?.bulk
      if (!from) return { blocked: true as const }
      const purpose = await deps.consent.purposeByKey(tx, c.purpose_key)
      const subs = new Map((await deps.audience.getMany(tx, queued.map((q) => q.subscriber_id))).map((s) => [s.id, s]))
      const locked = await deps.audience.lockedIds(tx, queued.map((q) => q.subscriber_id))
      const states = purpose && purpose.status === 'active' ? await deps.consent.statesOf(tx, queued.map((q) => q.subscriber_id), purpose.id) : new Map()
      const suppressed = await deps.delivery.suppressedHashes(tx, [...subs.values()].flatMap((s) => (s.emailHash ? [s.emailHash] : [])))
      const skips = new Map<SkipReason, string[]>()
      const ok: { recipientId: string; subscriberId: string; email: string }[] = []
      // Zařazení do odeslání: souhlas, potlačení, zámek a výmaz se ověří znovu, potlačení má přednost před souhlasem.
      for (const q of queued) {
        const s = subs.get(q.subscriber_id)
        let reason: SkipReason | null = null
        if (!s || s.status === 'erased' || !s.email) reason = 'erased'
        else if (locked.has(s.id)) reason = 'locked'
        else if (s.emailHash && suppressed.has(s.emailHash.toString('hex'))) reason = 'suppressed'
        else if (states.get(s.id) !== 'granted') reason = 'no_consent'
        if (reason) skips.set(reason, [...(skips.get(reason) ?? []), q.id])
        else ok.push({ recipientId: q.id, subscriberId: s!.id, email: s!.email! })
      }
      for (const [reason, rids] of skips) {
        await tx.updateTable('campaigns.recipients').set({ status: 'skipped', skip_reason: reason }).where('id', 'in', rids).execute()
        deps.metrics?.messagesSent.inc({ kind: 'campaign', outcome: `skipped_${reason}` }, rids.length)
      }
      if (!ok.length) return { messages: [], from, campaign: c }
      const links = new Map(ok.map((o) => [o.subscriberId, deps.consent.messageLinks(item.tenantId, o.subscriberId, c.purpose_key)]))
      let rendered
      try {
        rendered = await deps.templates.renderForSubscribers(tx, { templateId: c.template_id, version: c.template_version, subscribers: ok.map((o) => ({ id: o.subscriberId, links: { unsubscribe: links.get(o.subscriberId)!.unsubscribe, preferences: links.get(o.subscriberId)!.preferences } })) })
      } catch {
        // Identifikace odesílatele zmizela nebo verze nejde vykreslit: kampaň skončí stavem failed a zbylí příjemci se zruší.
        const code: FailureCode = (await deps.settings.senderIdentity(tx)) ? 'template_invalid' : 'sender_identity_missing'
        await update(tx, c.id, { status: 'failed', failure_code: code, completed_at: new Date() })
        await tx.updateTable('campaigns.recipients').set({ status: 'cancelled' }).where('campaign_id', '=', c.id).where('status', '=', 'queued').execute()
        await writeAudit(tx, { actorType: 'system', actorId: null, action: 'campaigns.failed', entityType: 'campaign', entityId: c.id, changedFields: [code], correlationId: null })
        return null
      }
      const messages = ok.flatMap((o) => {
        const r = rendered.get(o.subscriberId)
        return r ? [{ ...o, rendered: r, oneClick: links.get(o.subscriberId)!.oneClick }] : []
      })
      return { messages, from, campaign: c }
    })
    if (!prepared) return 'done'
    if ('blocked' in prepared) throw new RetryableError('sending_blocked', 300)
    const sent: { id: string; providerMessageId: string }[] = []
    let failure: unknown = null
    for (const m of prepared.messages) {
      try {
        const r = await deps.transport.send({ messageId: m.recipientId, tenantId: item.tenantId, stream: 'bulk', from: prepared.from, to: m.email, subject: m.rendered.subject, text: m.rendered.text, html: m.rendered.html, headers: listUnsubscribeHeaders(m.oneClick) })
        sent.push({ id: m.recipientId, providerMessageId: r.providerMessageId })
      } catch (e) {
        failure = e
        break
      }
    }
    await withTenant(deps.db, item.tenantId, async (tx) => {
      const now = new Date()
      // Zpráva předaná poskytovateli je odeslaná, i kdyby mezitím kampaň někdo zrušil.
      for (const s of sent) await tx.updateTable('campaigns.recipients').set({ status: 'sent', skip_reason: null, provider_message_id: s.providerMessageId, sent_at: now }).where('id', '=', s.id).execute()
      const left = await tx.selectFrom('campaigns.recipients').select('id').where('campaign_id', '=', campaignId).where('status', '=', 'queued').limit(1).executeTakeFirst()
      if (!left) await tx.updateTable('campaigns.campaigns').set((eb) => ({ status: 'sent', completed_at: now, updated_at: now, version: eb('version', '+', 1) })).where('id', '=', campaignId).where('status', '=', 'sending').execute()
    })
    if (sent.length) deps.metrics?.messagesSent.inc({ kind: 'campaign', outcome: 'sent' }, sent.length)
    if (failure) {
      deps.metrics?.messagesSent.inc({ kind: 'campaign', outcome: 'failed' })
      if (failure instanceof TransportUnavailable) throw new RetryableError(failure.code)
      throw failure
    }
    return 'done'
  }

  // ---------- operace ----------

  const loadOr404 = async (ctx: ApiContext, lock = false) => {
    const c = await load(ctx.tx, String(ctx.params.id), lock)
    if (!c) throw problems.notFound()
    return c
  }

  return {
    module: {
      id: 'campaigns',
      category: 'domain',
      dependsOn: ['tenants', 'settings', 'audience', 'consent', 'delivery', 'templates', 'segments'],
      schema: 'campaigns',
      operations: {
        async listCampaigns(ctx) {
          let q = ctx.tx.selectFrom('campaigns.campaigns').select([...COLUMNS])
          if (ctx.query.status) q = q.where('status', '=', String(ctx.query.status))
          const rows = (await q.orderBy('updated_at', 'desc').orderBy('id').limit(500).execute()) as CampaignRow[]
          const s = await stats(ctx.tx, rows.map((r) => r.id))
          const tz = (await deps.tenants.info(ctx.tx)).timeZone
          return { status: 200, body: { items: rows.map((r) => body({ ...r, time_zone: r.time_zone ?? tz }, s.get(r.id))) } }
        },
        async createCampaign(ctx) {
          const b = ctx.body as { name: string; template_id: string; template_version?: number; segment_id: string; purpose_key: string }
          const version = await validateRefs(ctx.tx, { templateId: b.template_id, version: b.template_version ?? null, segmentId: b.segment_id, purposeKey: b.purpose_key })
          const row = (await ctx.tx
            .insertInto('campaigns.campaigns')
            .values({ tenant_id: ctx.tenantId, name: b.name.trim(), template_id: b.template_id, template_version: version, segment_id: b.segment_id, purpose_key: b.purpose_key, scheduled_at: null, scheduled_local: null, time_zone: null, snapshot_at: null, completed_at: null, cancelled_at: null, failure_code: null, created_by: ctx.principal.id, updated_by: ctx.principal.id })
            .returning([...COLUMNS])
            .executeTakeFirstOrThrow()) as CampaignRow
          await deps.templates.pin(ctx.tx, { templateId: row.template_id, version, kind: 'campaign', refId: row.id })
          await audit(ctx, 'campaigns.created', row.id, ['name', 'template_id', `version:${version}`, 'segment_id', 'purpose_key'])
          return respond(ctx.tx, row, 201)
        },
        async getCampaign(ctx) {
          return respond(ctx.tx, await loadOr404(ctx))
        },
        async updateCampaign(ctx) {
          const c = await loadOr404(ctx, true)
          requireVersion(ctx.ifMatch, c.version)
          requireStatus(c, ['draft'])
          const b = ctx.body as { name?: string; template_id?: string; template_version?: number; segment_id?: string; purpose_key?: string }
          const templateId = b.template_id ?? c.template_id
          const templateChanged = b.template_id !== undefined || b.template_version !== undefined
          const version = await validateRefs(ctx.tx, { templateId, version: b.template_version ?? (b.template_id && b.template_id !== c.template_id ? null : c.template_version), segmentId: b.segment_id ?? c.segment_id, purposeKey: b.purpose_key ?? c.purpose_key })
          const set: Record<string, unknown> = { updated_by: ctx.principal.id }
          if (b.name !== undefined) set.name = b.name.trim()
          if (b.segment_id !== undefined) set.segment_id = b.segment_id
          if (b.purpose_key !== undefined) set.purpose_key = b.purpose_key
          if (templateChanged && (templateId !== c.template_id || version !== c.template_version)) {
            await deps.templates.unpin(ctx.tx, { templateId: c.template_id, version: c.template_version, kind: 'campaign', refId: c.id })
            await deps.templates.pin(ctx.tx, { templateId, version, kind: 'campaign', refId: c.id })
            Object.assign(set, { template_id: templateId, template_version: version })
          }
          const row = await update(ctx.tx, c.id, set)
          await audit(ctx, 'campaigns.updated', c.id, Object.keys(b))
          return respond(ctx.tx, row)
        },
        async scheduleCampaign(ctx) {
          const c = await loadOr404(ctx, true)
          requireVersion(ctx.ifMatch, c.version)
          requireStatus(c, ['draft'])
          const b = ctx.body as { send_at_local?: string }
          const tz = (await deps.tenants.info(ctx.tx)).timeZone
          let at = new Date()
          let local = zonedInput(at, tz)
          if (b.send_at_local !== undefined) {
            // Místní čas v pásmu tenanta stejně jako pole data a času ve webu (ADR-180): neexistující čas při přechodu na
            // letní čas se posune o délku přechodu, dvojznačný čas při návratu na zimní čas je první výskyt.
            if (!validLocal(b.send_at_local)) throw problems.validation([{ field: 'send_at_local', message: msg('api.campaigns.neplatny_cas') }])
            const t = new Date(zonedInstant(b.send_at_local, tz))
            // Minuta tolerance na hodiny klienta, čas v minulosti by se odeslal hned bez vědomí uživatele.
            if (t.getTime() < Date.now() - 60_000) throw problems.validation([{ field: 'send_at_local', message: msg('api.campaigns.cas_v_minulosti') }])
            at = t
            local = b.send_at_local
          }
          const problem = await sendability(ctx.tx, ctx.tenantId, c)
          if (problem) throw problems.conflict(problem.message)
          const row = await update(ctx.tx, c.id, { status: 'scheduled', scheduled_at: at, scheduled_local: local, time_zone: tz, updated_by: ctx.principal.id })
          await audit(ctx, 'campaigns.scheduled', c.id, ['scheduled_at'])
          return respond(ctx.tx, row)
        },
        async unscheduleCampaign(ctx) {
          const c = await loadOr404(ctx, true)
          requireVersion(ctx.ifMatch, c.version)
          requireStatus(c, ['scheduled'])
          const row = await update(ctx.tx, c.id, { status: 'draft', scheduled_at: null, scheduled_local: null, time_zone: null, updated_by: ctx.principal.id })
          await audit(ctx, 'campaigns.unscheduled', c.id)
          return respond(ctx.tx, row)
        },
        async cancelCampaign(ctx) {
          const c = await loadOr404(ctx, true)
          requireVersion(ctx.ifMatch, c.version)
          requireStatus(c, ['draft', 'scheduled', 'sending'])
          const now = new Date()
          if (c.status === 'sending') await ctx.tx.updateTable('campaigns.recipients').set({ status: 'cancelled' }).where('campaign_id', '=', c.id).where('status', '=', 'queued').execute()
          // Neodeslaná kampaň verzi šablony nepotřebuje, uchování ji smí smazat. Odesílaná ji drží kvůli historii.
          else await deps.templates.unpin(ctx.tx, { templateId: c.template_id, version: c.template_version, kind: 'campaign', refId: c.id })
          const row = await update(ctx.tx, c.id, { status: 'cancelled', cancelled_at: now, updated_by: ctx.principal.id })
          await audit(ctx, 'campaigns.cancelled', c.id, [`from:${c.status}`])
          return respond(ctx.tx, row)
        },
      },
      outboxHandlers: { 'campaigns.send_batch': sendBatch },
      jobs: [{ name: 'campaigns.dispatch', intervalSeconds: async () => 30, run: dispatch }],
    },
  }
}
