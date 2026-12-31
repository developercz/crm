import { sql } from 'kysely'
import { writeAudit } from '../../platform/audit.js'
import type { TenantKeys } from '../../platform/crypto.js'
import { normalizeEmail } from '../../platform/crypto.js'
import { withTenant, type Db, type TenantTx } from '../../platform/db.js'
import type { Localization } from '../../platform/i18n.js'
import type { Metrics } from '../../platform/metrics.js'
import type { InboundVerifier, ModuleDefinition, QueueItem } from '../../platform/modules.js'
import type { PolicyReader } from '../../platform/policies.js'
import { msg, PermanentError, problems, RetryableError } from '../../platform/problem.js'
import { enqueue } from '../../platform/queue.js'
import { escapeHtml } from '../../platform/html.js'
import { decodeCursor, encodeCursor } from '../cursor.js'
import type { AudiencePort } from '../audience/index.js'
import { TransportUnavailable, type EmailTransport } from './transport.js'
import type { Senders } from '../../platform/config.js'
import type { SegmentFieldProvider } from '../../platform/segment-sql.js'

// Port poskytovatele pro moduly, které posílají přes něj (testovací odeslání šablony, ADR-263).
export { listUnsubscribeHeaders, TransportUnavailable, type EmailTransport } from './transport.js'

// Doručení (ADR-226): potlačovací seznam s předností před souhlasem, transakční zpráva double opt-in přes port
// poskytovatele, události poskytovatele a blokace odesílání po obnově ze zálohy (ADR-243).

export type SuppressionReason = 'manual' | 'hard_bounce' | 'soft_bounce' | 'complaint' | 'erasure'

export type DeliveryPort = {
  isSuppressed(tx: TenantTx, hash: Buffer): Promise<boolean>
  suppressedHashes(tx: TenantTx, hashes: Buffer[]): Promise<Set<string>>
  suppress(tx: TenantTx, hash: Buffer, reason: SuppressionReason, by: string | null): Promise<{ id: string; created: boolean }>
  // Rezervuje jednu potvrzovací zprávu na adresu za den. False po dosažení stropu (ADR-231 bod 4).
  takeDoiQuota(tx: TenantTx, hash: Buffer, limit: number, day: string): Promise<boolean>
  forgetHash(tx: TenantTx, hash: Buffer): Promise<void>
  enqueueDoi(tx: TenantTx, input: { messageId: string; subscriberId: string; doiRequestId: string; locale: string; expiresAt: Date; correlationId: string | null }): Promise<void>
  sendingOpen(tx: TenantTx): Promise<boolean>
  blockSending(tx: TenantTx, restorePoint: Date): Promise<void>
  openSending(tx: TenantTx): Promise<void>
  // Pole suppressed pro podmínky segmentu: adresa je v potlačovacím seznamu (ADR-282).
  segmentProvider(): SegmentFieldProvider
}

export type DeliveryDeps = {
  db: Db
  keys: TenantKeys
  transport: EmailTransport
  localization: Localization
  policies: PolicyReader
  publicBaseUrl: string
  senders: Map<string, Senders>
  providerWebhookSecrets: Map<string, string[]>
  metrics: Metrics | null
  audience: AudiencePort
}

export function deliveryModule(deps: DeliveryDeps): { module: ModuleDefinition; port: DeliveryPort } {
  const { audience } = deps
  const port: DeliveryPort = {
    async isSuppressed(tx, hash) {
      return !!(await tx.selectFrom('delivery.suppressions').select('id').where('email_hash', '=', hash).where('removed_at', 'is', null).executeTakeFirst())
    },
    async suppressedHashes(tx, hashes) {
      if (!hashes.length) return new Set()
      const rows = await tx.selectFrom('delivery.suppressions').select('email_hash').where('email_hash', 'in', hashes).where('removed_at', 'is', null).execute()
      return new Set(rows.map((r) => r.email_hash.toString('hex')))
    },
    async suppress(tx, hash, reason, by) {
      const row = await tx
        .insertInto('delivery.suppressions')
        .values({ tenant_id: tx.tenantId, email_hash: hash, reason, created_by: by, removed_at: null, removed_by: null })
        .onConflict((oc) => oc.columns(['tenant_id', 'email_hash']).where('removed_at', 'is', null).doNothing())
        .returning('id')
        .executeTakeFirst()
      if (row) return { id: row.id, created: true }
      const existing = await tx.selectFrom('delivery.suppressions').select(['id', 'reason']).where('email_hash', '=', hash).where('removed_at', 'is', null).executeTakeFirstOrThrow()
      // Silnější důvod (odraz, stížnost, výmaz) nahradí ruční, aby ruční odebrání nemohlo zrušit potlačení z odrazu.
      if (existing.reason === 'manual' && reason !== 'manual') await tx.updateTable('delivery.suppressions').set({ reason }).where('id', '=', existing.id).execute()
      return { id: existing.id, created: false }
    },
    async takeDoiQuota(tx, hash, limit, day) {
      const r = await sql<{ count: number }>`
        INSERT INTO delivery.doi_daily (tenant_id, email_hash, day, count) VALUES (${tx.tenantId}, ${hash}, ${day}::date, 1)
        ON CONFLICT (tenant_id, email_hash, day) DO UPDATE SET count = delivery.doi_daily.count + 1 WHERE delivery.doi_daily.count < ${limit}
        RETURNING count`.execute(tx)
      return r.rows.length > 0
    },
    async forgetHash(tx, hash) {
      await tx.deleteFrom('delivery.doi_daily').where('email_hash', '=', hash).execute()
      await tx.deleteFrom('delivery.soft_bounces').where('email_hash', '=', hash).execute()
    },
    async enqueueDoi(tx, input) {
      await tx.insertInto('delivery.messages').values({ tenant_id: tx.tenantId, id: input.messageId, kind: 'doi_confirmation', stream: 'transactional', subscriber_id: input.subscriberId, skip_reason: null, provider_message_id: null, sent_at: null }).onConflict((oc) => oc.columns(['tenant_id', 'id']).doNothing()).execute()
      await enqueue(tx, 'delivery.send_doi', { message_id: input.messageId, subscriber_id: input.subscriberId, doi_request_id: input.doiRequestId, locale: input.locale, expires_at: input.expiresAt.toISOString() }, { correlationId: input.correlationId })
    },
    async sendingOpen(tx) {
      const r = await tx.selectFrom('delivery.sending_gate').select('state').executeTakeFirst()
      return !r || r.state === 'open'
    },
    async blockSending(tx, restorePoint) {
      await tx
        .insertInto('delivery.sending_gate')
        .values({ tenant_id: tx.tenantId, state: 'blocked_restore', restore_point: restorePoint, changed_at: new Date() })
        .onConflict((oc) => oc.column('tenant_id').doUpdateSet({ state: 'blocked_restore', restore_point: restorePoint, changed_at: new Date() }))
        .execute()
    },
    async openSending(tx) {
      await tx.insertInto('delivery.sending_gate').values({ tenant_id: tx.tenantId, state: 'open', restore_point: null, changed_at: new Date() }).onConflict((oc) => oc.column('tenant_id').doUpdateSet({ state: 'open', changed_at: new Date() })).execute()
    },
    segmentProvider: () => suppressionProvider,
  }

  const suppressionProvider: SegmentFieldProvider = {
    group: 'delivery',
    async fields() {
      return [{ key: 'suppressed', type: 'boolean', group: 'delivery', label: null, personal: false }]
    },
    valueSql(field, row) {
      if (field.key !== 'suppressed') return sql`NULL::jsonb`
      return sql`to_jsonb(EXISTS (SELECT 1 FROM delivery.suppressions d WHERE d.email_hash = ${row.emailHash} AND d.removed_at IS NULL))`
    },
    async values(tx, subscribers) {
      const hashes = subscribers.flatMap((x) => (x.emailHash ? [x.emailHash] : []))
      const suppressed = await port.suppressedHashes(tx, hashes)
      return new Map(subscribers.map((x) => [x.id, { suppressed: !!x.emailHash && suppressed.has(x.emailHash.toString('hex')) }]))
    },
  }

  const skip = async (item: QueueItem, messageId: string, reason: string) => {
    await withTenant(deps.db, item.tenantId, (tx) => tx.updateTable('delivery.messages').set({ status: 'skipped', skip_reason: reason }).where('id', '=', messageId).execute())
    deps.metrics?.messagesSent.inc({ kind: 'doi_confirmation', outcome: `skipped_${reason}` })
    return 'done' as const
  }

  // Potvrzovací zpráva double opt-in bez měření a bez obchodního obsahu (ADR-227 bod 4). Odkaz vede na stránku s tlačítkem.
  async function sendDoi(item: QueueItem): Promise<'done' | 'ignored'> {
    const p = item.payload as { message_id: string; subscriber_id: string; doi_request_id: string; locale: string; expires_at: string }
    const prepared = await withTenant(deps.db, item.tenantId, async (tx) => {
      if (!(await port.sendingOpen(tx))) return { blocked: true as const }
      const msgRow = await tx.selectFrom('delivery.messages').select('status').where('id', '=', p.message_id).executeTakeFirst()
      if (msgRow && msgRow.status !== 'queued') return { already: true as const }
      const sub = await audience.get(tx, p.subscriber_id)
      if (!sub || sub.status === 'erased' || !sub.email || !sub.emailHash) return { skip: 'erased' }
      if ((await audience.lockedIds(tx, [sub.id])).size) return { skip: 'locked' }
      if (await port.isSuppressed(tx, sub.emailHash)) return { skip: 'suppressed' }
      if (new Date(p.expires_at).getTime() < Date.now()) return { skip: 'expired' }
      const ttl = await deps.policies.get<number>(tx, 'double_opt_in_ttl_hours')
      return { email: sub.email, ttl }
    })
    if ('blocked' in prepared) throw new RetryableError('sending_blocked', 300)
    if ('already' in prepared) return 'done'
    if ('skip' in prepared) return skip(item, p.message_id, prepared.skip!)
    const from = deps.senders.get(item.tenantId)?.transactional
    if (!from) throw new RetryableError('sender_not_configured')
    const t = deps.localization.translator(deps.localization.negotiate(undefined, p.locale))
    const link = `${deps.publicBaseUrl}/v1/public/confirm?token=${encodeURIComponent(deps.keys.sign(item.tenantId, { k: 'doi', r: p.doi_request_id }))}`
    const paragraphs = [t(msg('email.doi.intro')), t(msg('email.doi.expiry', { hours: prepared.ttl })), t(msg('email.doi.ignore'))]
    const text = [paragraphs[0], link, paragraphs[1], paragraphs[2]].join('\n\n')
    const html = `<!doctype html><html><body><p>${escapeHtml(paragraphs[0]!)}</p><p><a href="${escapeHtml(link)}">${escapeHtml(t(msg('email.doi.button')))}</a></p><p>${escapeHtml(paragraphs[1]!)}</p><p>${escapeHtml(paragraphs[2]!)}</p></body></html>`
    try {
      const sent = await deps.transport.send({ messageId: p.message_id, tenantId: item.tenantId, stream: 'transactional', from, to: prepared.email, subject: t(msg('email.doi.subject')), text, html, headers: {} })
      await withTenant(deps.db, item.tenantId, (tx) => tx.updateTable('delivery.messages').set({ status: 'sent', provider_message_id: sent.providerMessageId, sent_at: new Date() }).where('id', '=', p.message_id).execute())
      deps.metrics?.messagesSent.inc({ kind: 'doi_confirmation', outcome: 'sent' })
      return 'done'
    } catch (e) {
      deps.metrics?.messagesSent.inc({ kind: 'doi_confirmation', outcome: 'failed' })
      if (e instanceof TransportUnavailable) throw new RetryableError(e.code)
      throw e
    }
  }

  // Události poskytovatele (ADR-226 bod 5). Trvalý odraz a stížnost potlačí adresu hned, dočasné odrazy po politice.
  // Stížnost navíc odvolá souhlas s obchodním sdělením přes zprávu modulu consent (P4).
  async function providerEvent(item: QueueItem): Promise<'done' | 'ignored'> {
    const e = item.payload as { type: string; provider_message_id: string; event_id: string; occurred_at: string }
    return withTenant(deps.db, item.tenantId, async (tx) => {
      const message = await tx.selectFrom('delivery.messages').select(['id', 'subscriber_id']).where('provider_message_id', '=', e.provider_message_id).executeTakeFirst()
      if (!message) return 'ignored'
      const status = { delivered: 'delivered', hard_bounce: 'bounced', soft_bounce: 'bounced', complaint: 'complained' }[e.type]
      if (status) await tx.updateTable('delivery.messages').set({ status }).where('id', '=', message.id).execute()
      if (e.type === 'delivered') return 'done'
      const sub = await audience.get(tx, message.subscriber_id)
      if (!sub?.emailHash) return 'done'
      if (e.type === 'hard_bounce') await port.suppress(tx, sub.emailHash, 'hard_bounce', null)
      if (e.type === 'complaint') {
        await port.suppress(tx, sub.emailHash, 'complaint', null)
        await enqueue(tx, 'consent.complaint_received', { subscriber_id: sub.id })
      }
      if (e.type === 'soft_bounce') {
        await tx.insertInto('delivery.soft_bounces').values({ tenant_id: tx.tenantId, email_hash: sub.emailHash, occurred_at: e.occurred_at, provider_event_id: e.event_id }).onConflict((oc) => oc.columns(['tenant_id', 'provider_event_id']).doNothing()).execute()
        const limit = await deps.policies.get<number>(tx, 'soft_bounce_suppress_after')
        const n = await tx.selectFrom('delivery.soft_bounces').select((eb) => eb.fn.countAll().as('n')).where('email_hash', '=', sub.emailHash).where('occurred_at', '>', new Date(Date.now() - 30 * 86_400_000)).executeTakeFirstOrThrow()
        if (Number(n.n) >= limit) await port.suppress(tx, sub.emailHash, 'soft_bounce', null)
      }
      return 'done'
    })
  }

  const verifyProvider: InboundVerifier = ({ tenantId, rawBody, headers, now }) => {
    const secrets = deps.providerWebhookSecrets.get(tenantId)
    if (!secrets?.length) return { ok: false, reason: 'unknown_tenant' }
    if (!deps.transport.verifyWebhook({ tenantId, rawBody, headers, secrets, now })) return { ok: false, reason: 'bad_signature' }
    let events
    try {
      events = deps.transport.parseEvent(JSON.parse(rawBody.toString('utf8')))
    } catch {
      return { ok: false, reason: 'invalid_body' }
    }
    return { ok: true, events: events.map((ev) => ({ senderEventId: ev.eventId, type: `provider.${ev.type}`, payload: { type: ev.type, provider_message_id: ev.providerMessageId, event_id: ev.eventId, occurred_at: ev.occurredAt } })) }
  }

  const suppressionView = async (tx: TenantTx, rows: { id: string; email_hash: Buffer; reason: string; created_at: Date; created_by: string | null }[]) => {
    const subs = await audience.findByHashes(tx, rows.map((r) => r.email_hash))
    const byHash = new Map(subs.map((s) => [s.emailHash!.toString('hex'), s]))
    return rows.map((r) => {
      const s = byHash.get(r.email_hash.toString('hex'))
      return { id: r.id, reason: r.reason, subscriber_id: s?.id ?? null, email: s?.email ?? null, created_at: r.created_at.toISOString(), created_by: r.created_by }
    })
  }

  return {
    port,
    module: {
      id: 'delivery',
      category: 'domain',
      dependsOn: ['tenants', 'audience'],
      schema: 'delivery',
      operations: {
        async listSuppressions(ctx) {
          const limit = Number(ctx.query.limit ?? 50)
          const cursor = decodeCursor(ctx.query.cursor)
          let q = ctx.tx.selectFrom('delivery.suppressions').select(['id', 'email_hash', 'reason', 'created_at', 'created_by']).where('removed_at', 'is', null)
          if (ctx.query.reason) q = q.where('reason', '=', String(ctx.query.reason))
          if (cursor) q = q.where(sql<boolean>`(created_at, id) < (${cursor.t}::timestamptz, ${cursor.id}::uuid)`)
          const rows = await q.orderBy('created_at', 'desc').orderBy('id', 'desc').limit(limit + 1).execute()
          const page = rows.slice(0, limit)
          return { status: 200, body: { items: await suppressionView(ctx.tx, page), next_cursor: rows.length > limit ? encodeCursor(page[page.length - 1]!.created_at, page[page.length - 1]!.id) : null } }
        },
        async createSuppression(ctx) {
          const email = normalizeEmail(String((ctx.body as { email: string }).email))
          if (!email) throw problems.validation([{ field: 'email', message: msg('api.forms.neplatna_adresa') }])
          const hash = deps.keys.emailHash(ctx.tenantId, email)
          const r = await port.suppress(ctx.tx, hash, 'manual', ctx.principal.id)
          if (r.created) await writeAudit(ctx.tx, { actorType: 'user', actorId: ctx.principal.id, action: 'suppression.added', entityType: 'suppression', entityId: r.id, correlationId: ctx.correlationId })
          const row = await ctx.tx.selectFrom('delivery.suppressions').select(['id', 'email_hash', 'reason', 'created_at', 'created_by']).where('id', '=', r.id).executeTakeFirstOrThrow()
          return { status: r.created ? 201 : 200, body: (await suppressionView(ctx.tx, [row]))[0] }
        },
        async removeSuppression(ctx) {
          const row = await ctx.tx.selectFrom('delivery.suppressions').select(['id', 'reason']).where('id', '=', String(ctx.params.id)).where('removed_at', 'is', null).executeTakeFirst()
          if (!row) throw problems.notFound()
          if (row.reason !== 'manual') throw problems.conflict(msg('api.delivery.potlaceni_nejde_odebrat', { reason: row.reason }))
          await ctx.tx.updateTable('delivery.suppressions').set({ removed_at: new Date(), removed_by: ctx.principal.id }).where('id', '=', row.id).execute()
          await writeAudit(ctx.tx, { actorType: 'user', actorId: ctx.principal.id, action: 'suppression.removed', entityType: 'suppression', entityId: row.id, correlationId: ctx.correlationId })
          return { status: 204 }
        },
      },
      outboxHandlers: { 'delivery.send_doi': sendDoi },
      inboxHandlers: {
        provider: async (item) => {
          if (!item.type.startsWith('provider.')) throw new PermanentError('unknown_provider_event')
          return providerEvent(item)
        },
      },
      inboundVerifiers: { provider: verifyProvider },
    },
  }
}
