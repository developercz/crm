import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { OutboundDeferred } from '@crm/outbound-gateway'
import { SpanKind, trace } from '@opentelemetry/api'
import { currentTraceparent, linkFromTraceparent, markError, withSpan } from '../../platform/tracing.js'
import { writeAudit } from '../../platform/audit.js'
import type { TenantKeys } from '../../platform/crypto.js'
import { normalizeEmail } from '../../platform/crypto.js'
import { activeTenants, json, withTenant, type Db, type TenantTx } from '../../platform/db.js'
import type { Localization } from '../../platform/i18n.js'
import type { Metrics } from '../../platform/metrics.js'
import type { InboundVerifier, ModuleDefinition, QueueItem } from '../../platform/modules.js'
import type { PolicyReader } from '../../platform/policies.js'
import { msg, PermanentError, problems, RetryableError } from '../../platform/problem.js'
import { enqueue } from '../../platform/queue.js'
import { requireVersion } from '../../platform/http.js'
import { escapeHtml } from '../../platform/html.js'
import { OutboundThrottled } from '../../platform/outbound.js'
import { decodeCursor, encodeCursor } from '../cursor.js'
import type { AudiencePort, Subscriber } from '../audience/index.js'
import type { TenantsPort } from '../tenants/index.js'
import { listUnsubscribeHeaders, TransportUnavailable, type EmailTransport, type ProviderEvent } from './transport.js'
import { parseAddress } from './mime.js'
import type { SendRates } from './rates.js'
import { evaluateReputation, todaysBulkLimit, type ReputationPolicies } from './reputation.js'
import type { Senders } from '../../platform/config.js'
import type { SegmentFieldProvider } from '../../platform/segment-sql.js'
import { deliveryGauges } from './gauges.js'
import { deletePicked, oldestOf, type RetentionTarget } from '../../platform/retention.js'

// Port poskytovatele pro moduly, které skládají zprávy (testovací odeslání šablony, ADR-263).
export { TransportUnavailable, type EmailTransport } from './transport.js'

// Doručení (ADR-226, ADR-272, ADR-276 až ADR-278): potlačovací seznam s předností před souhlasem, brána odesílání
// s frontou delivery.outgoing po proudech transactional a bulk, deduplikací, kontrolou souhlasu a potlačení těsně před
// odesláním, nahříváním a reputací, události poskytovatele z inboxu a blokace odesílání po obnově ze zálohy (ADR-243).

export type SuppressionReason = 'manual' | 'hard_bounce' | 'soft_bounce' | 'complaint' | 'erasure'
export type Stream = 'transactional' | 'bulk'

// queuedAt je čas zařazení do brány odesílání, od něj se měří zpoždění odeslání (ADR-320). Odklad kvůli limitu posouvá
// splatnost, proto se zpoždění neměří od ní.
export type OutgoingEntry = { id: string; kind: string; stream: Stream; subscriberId: string | null; purposeKey: string | null; refId: string | null; params: Record<string, unknown>; attempts: number; queuedAt?: Date; traceparent?: string | null }

// Obsah zprávy skládá modul, který ji zařadil, těsně před odesláním. Adresu příjemce dává jen zpráva bez odběratele
// (testovací odeslání na adresu uživatele), jinak ji bere doručení z odběratele.
export type Composed = { to?: string; subject: string; text: string; html: string; replyTo?: string }
export type SettleOutcome = { status: 'sent'; providerMessageId: string } | { status: 'skipped'; reason: string }
// defer vrátí zprávu do fronty do času until bez započtení pokusu, například mimo okno odesílání řad (ADR-303).
export type Composer = {
  compose(tx: TenantTx, entry: OutgoingEntry): Promise<Composed | { skip: string } | { defer: string; until: Date }>
  settle?(tx: TenantTx, entry: OutgoingEntry, outcome: SettleOutcome): Promise<void>
}

// Kontrola souhlasu s účelem obchodního sdělení v okamžiku odeslání (ADR-227 bod 1). Implementuje ji modul consent,
// doručení ji dostane přes registr, aby nevznikla závislost v kruhu. Bez ní obchodní sdělení neodejde (fail-closed).
export type ConsentGate = (tx: TenantTx, subscriberId: string, purposeKey: string) => Promise<boolean>

export type SubmitInput = { id?: string; dedupeKey: string; stream: Stream; kind: string; subscriberId?: string | null; purposeKey?: string | null; refId?: string | null; params?: Record<string, unknown>; availableAt?: Date }

export type DeliveryPort = {
  isSuppressed(tx: TenantTx, hash: Buffer): Promise<boolean>
  suppressedHashes(tx: TenantTx, hashes: Buffer[]): Promise<Set<string>>
  suppress(tx: TenantTx, hash: Buffer, reason: SuppressionReason, by: string | null): Promise<{ id: string; created: boolean }>
  // Rezervuje jednu potvrzovací zprávu na adresu za den. False po dosažení stropu (ADR-231 bod 4).
  takeDoiQuota(tx: TenantTx, hash: Buffer, limit: number, day: string): Promise<boolean>
  forgetHash(tx: TenantTx, hash: Buffer): Promise<void>
  enqueueDoi(tx: TenantTx, input: { messageId: string; subscriberId: string; doiRequestId: string; locale: string; expiresAt: Date; correlationId: string | null }): Promise<void>
  // Zařadí zprávu do brány odesílání v transakci volajícího. Stejný dedupe_key podruhé nic nezařadí (ADR-276).
  submit(tx: TenantTx, input: SubmitInput): Promise<{ id: string; created: boolean }>
  registerComposer(kind: string, composer: Composer): void
  useConsentGate(gate: ConsentGate): void
  // Adresa odhlášení jedním kliknutím pro patičku a hlavičku List-Unsubscribe (RFC 8058).
  unsubscribeUrl(tenantId: string, subscriberId: string, purposeKey: string): string
  sendingOpen(tx: TenantTx): Promise<boolean>
  blockSending(tx: TenantTx, restorePoint: Date): Promise<void>
  openSending(tx: TenantTx): Promise<void>
  // Pole suppressed pro podmínky segmentu: adresa je v potlačovacím seznamu (ADR-282).
  segmentProvider(): SegmentFieldProvider
  // Výsledky zpráv daného druhu a odkazu z událostí poskytovatele, jen počty (přehled kampaně, ADR-287).
  outcomes(tx: TenantTx, kind: string, refId: string): Promise<{ delivered: number; bounced: number; complained: number; rejected: number }>
  // Posluchač nového potlačení adresy v transakci zápisu, například zastavení běhů řad (volitelný port, ADR-304).
  onSuppressed(listener: (tx: TenantTx, hash: Buffer) => Promise<void>): void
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
  tenants: TenantsPort
  rates: SendRates
  // Souběh odesílání v jednom podu a rozpočet jednoho průchodu dispečera.
  dispatch?: { concurrency?: number; budgetMs?: number; batch?: number }
  log?: (message: string, fields?: Record<string, unknown>) => void
}

const KIND = /^[a-z][a-z_]*\.[a-z][a-z_]*$/
const LEASE_SECONDS = 120
const dayIn = (timeZone: string, now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)

type Prepared =
  | { skip: string }
  | { defer: string; until: Date }
  | { requeue: string; delaySeconds: number }
  | { message: { from: string; to: string; replyTo?: string; subject: string; text: string; html: string; headers: Record<string, string> }; hash: Buffer }

export function deliveryModule(deps: DeliveryDeps): { module: ModuleDefinition; port: DeliveryPort; dispatchOnce: (budgetMs?: number) => Promise<number> } {
  const { audience } = deps
  const composers = new Map<string, Composer>()
  const suppressedListeners: ((tx: TenantTx, hash: Buffer) => Promise<void>)[] = []
  let consentGate: ConsentGate | null = null
  const log = deps.log ?? (() => {})

  const unsubscribeUrl = (tenantId: string, subscriberId: string, purposeKey: string) =>
    `${deps.publicBaseUrl}/v1/public/unsubscribe?token=${encodeURIComponent(deps.keys.sign(tenantId, { k: 'unsub', s: subscriberId, p: purposeKey }))}`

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
      if (row) {
        for (const l of suppressedListeners) await l(tx, hash)
        return { id: row.id, created: true }
      }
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
      await tx.updateTable('delivery.outgoing').set({ email_hash: null }).where('email_hash', '=', hash).execute()
    },
    async enqueueDoi(tx, input) {
      await port.submit(tx, { id: input.messageId, dedupeKey: `doi:${input.doiRequestId}`, stream: 'transactional', kind: 'delivery.doi_confirmation', subscriberId: input.subscriberId, refId: input.doiRequestId, params: { locale: input.locale, expires_at: input.expiresAt.toISOString() } })
    },
    async submit(tx, input) {
      if (!KIND.test(input.kind)) throw new Error(`Neplatný druh zprávy ${input.kind}`)
      if (input.purposeKey && !input.subscriberId) throw new Error('Obchodní sdělení musí mít odběratele')
      if (input.purposeKey && input.stream !== 'bulk') throw new Error('Obchodní sdělení jde jen proudem bulk')
      const row = await tx
        .insertInto('delivery.outgoing')
        .values({
          tenant_id: tx.tenantId,
          id: input.id ?? randomUUID(),
          dedupe_key: input.dedupeKey,
          stream: input.stream,
          kind: input.kind,
          subscriber_id: input.subscriberId ?? null,
          purpose_key: input.purposeKey ?? null,
          ref_id: input.refId ?? null,
          params: json(input.params ?? {}),
          available_at: input.availableAt ?? new Date(),
          lease_until: null,
          email_hash: null,
          provider_message_id: null,
          last_error_code: null,
          skip_reason: null,
          outcome: null,
          sending_at: null,
          sent_at: null,
          traceparent: currentTraceparent(),
        })
        .onConflict((oc) => oc.columns(['tenant_id', 'dedupe_key']).doNothing())
        .returning('id')
        .executeTakeFirst()
      if (row) return { id: row.id, created: true }
      const existing = await tx.selectFrom('delivery.outgoing').select('id').where('dedupe_key', '=', input.dedupeKey).executeTakeFirstOrThrow()
      deps.metrics?.deliveryDeduplicated.inc({ kind: input.kind })
      return { id: existing.id, created: false }
    },
    registerComposer(kind, composer) {
      if (!KIND.test(kind)) throw new Error(`Neplatný druh zprávy ${kind}`)
      if (composers.has(kind)) throw new Error(`Druh zprávy ${kind} je registrovaný dvakrát`)
      composers.set(kind, composer)
    },
    useConsentGate(gate) {
      consentGate = gate
    },
    unsubscribeUrl,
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
    onSuppressed(listener) {
      suppressedListeners.push(listener)
    },
    // Zprávy po lhůtě delivery_retention_days jsou v souhrnu, ostatní v tabulce. Úklid je přesouvá jedním příkazem (ADR-328).
    async outcomes(tx, kind, refId) {
      const rows = await sql<{ outcome: string; n: number }>`
        SELECT outcome, sum(n)::int AS n FROM (
          SELECT outcome, count(*)::int AS n FROM delivery.outgoing WHERE kind = ${kind} AND ref_id = ${refId} AND outcome IS NOT NULL GROUP BY outcome
          UNION ALL SELECT outcome, count AS n FROM delivery.outgoing_summaries WHERE kind = ${kind} AND ref_id = ${refId}) x
        GROUP BY outcome`.execute(tx)
      const n = (o: string) => Number(rows.rows.find((r) => r.outcome === o)?.n ?? 0)
      return { delivered: n('delivered'), bounced: n('bounced'), complained: n('complained'), rejected: n('rejected') }
    },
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

  // Potvrzovací zpráva double opt-in bez měření a bez obchodního obsahu (ADR-227 bod 4). Odkaz vede na stránku s tlačítkem.
  port.registerComposer('delivery.doi_confirmation', {
    async compose(tx, entry) {
      const p = entry.params as { locale: string; expires_at: string }
      if (new Date(p.expires_at).getTime() < Date.now()) return { skip: 'expired' }
      const ttl = await deps.policies.get<number>(tx, 'double_opt_in_ttl_hours')
      const t = deps.localization.translator(deps.localization.negotiate(undefined, p.locale))
      const link = `${deps.publicBaseUrl}/v1/public/confirm?token=${encodeURIComponent(deps.keys.sign(tx.tenantId, { k: 'doi', r: entry.refId! }))}`
      const paragraphs = [t(msg('email.doi.intro')), t(msg('email.doi.expiry', { hours: ttl })), t(msg('email.doi.ignore'))]
      return {
        subject: t(msg('email.doi.subject')),
        text: [paragraphs[0], link, paragraphs[1], paragraphs[2]].join('\n\n'),
        html: `<!doctype html><html><body><p>${escapeHtml(paragraphs[0]!)}</p><p><a href="${escapeHtml(link)}">${escapeHtml(t(msg('email.doi.button')))}</a></p><p>${escapeHtml(paragraphs[1]!)}</p><p>${escapeHtml(paragraphs[2]!)}</p></body></html>`,
      }
    },
  })

  const policyNumber = (tx: TenantTx, key: string) => deps.policies.get<number>(tx, key)
  const reputationPolicies = async (tx: TenantTx): Promise<ReputationPolicies> => ({
    windowHours: await policyNumber(tx, 'reputation_window_hours'),
    minSample: await policyNumber(tx, 'reputation_min_sample'),
    bounceSlow: await policyNumber(tx, 'bulk_bounce_rate_slow_percent'),
    bouncePause: await policyNumber(tx, 'bulk_bounce_rate_pause_percent'),
    complaintSlow: await policyNumber(tx, 'bulk_complaint_rate_slow_percent'),
    complaintPause: await policyNumber(tx, 'bulk_complaint_rate_pause_percent'),
  })

  const reputationChanged = async (tx: TenantTx, change: { from: string; to: string; reason: string | null } | null) => {
    if (!change) return
    deps.metrics?.warmupTransitions.inc({ to: change.to, reason: change.reason ?? 'none' })
    await writeAudit(tx, { actorType: 'system', actorId: null, action: `delivery.bulk_${change.to}`, entityType: 'delivery', entityId: null, changedFields: change.reason ? [change.reason] : [], correlationId: null })
    if (change.to === 'paused') log('hromadné odesílání tenanta je zastavené pro reputaci', { reason: change.reason })
  }

  // Vrátí zprávu do fronty. Pokus se nepočítá, když zprávu zdrželo nahřívání, kvóta nebo blokace, ne poskytovatel.
  const requeue = (tx: TenantTx, entry: OutgoingEntry, code: string, delaySeconds: number, countAttempt: boolean) =>
    tx
      .updateTable('delivery.outgoing')
      .set((eb) => ({ status: 'queued', lease_until: null, last_error_code: code, available_at: new Date(Date.now() + delaySeconds * 1000), attempts: countAttempt ? eb.ref('attempts') : eb('attempts', '-', 1) }))
      .where('id', '=', entry.id)
      .where('status', '=', 'sending')
      .execute()

  const releaseUsage = (tx: TenantTx, entry: OutgoingEntry) =>
    sql`UPDATE delivery.daily_usage u SET sent = greatest(0, u.sent - 1)
         FROM delivery.outgoing o WHERE o.id = ${entry.id} AND u.day = o.usage_day AND u.stream = o.stream`.execute(tx)

  const settleSkip = async (tenantId: string, entry: OutgoingEntry, reason: string, code: string | null = null) => {
    await withTenant(deps.db, tenantId, async (tx) => {
      await releaseUsage(tx, entry)
      await tx.updateTable('delivery.outgoing').set({ status: 'skipped', skip_reason: reason, lease_until: null, last_error_code: code }).where('id', '=', entry.id).execute()
      await composers.get(entry.kind)?.settle?.(tx, entry, { status: 'skipped', reason })
    })
    deps.metrics?.messagesSent.inc({ kind: entry.kind, stream: entry.stream, outcome: `skipped_${reason}` })
  }

  // Kontroly a složení zprávy v transakci těsně před odesláním: vymazaný nebo zamčený odběratel, souhlas s účelem,
  // potlačovací seznam (má přednost před souhlasem), odesílatel proudu a hlavičky odhlášení u obchodního sdělení.
  async function prepare(tx: TenantTx, entry: OutgoingEntry): Promise<Prepared> {
    const composer = composers.get(entry.kind)
    if (!composer) return { skip: 'no_composer' }
    let sub: Subscriber | null = null
    if (entry.subscriberId) {
      sub = await audience.get(tx, entry.subscriberId)
      if (!sub || sub.status === 'erased' || !sub.email || !sub.emailHash) return { skip: 'erased' }
      if ((await audience.lockedIds(tx, [sub.id])).size) return { skip: 'locked' }
    }
    if (entry.purposeKey) {
      if (!consentGate) return { skip: 'no_consent' }
      if (!(await consentGate(tx, sub!.id, entry.purposeKey))) return { skip: 'no_consent' }
    }
    const composed = await composer.compose(tx, entry)
    if ('skip' in composed) return { skip: composed.skip }
    if ('defer' in composed) return { defer: composed.defer, until: composed.until }
    let to: string | null
    if (sub) {
      if (composed.to) return { skip: 'invalid_recipient' }
      to = sub.email
    } else to = composed.to ? normalizeEmail(composed.to) : null
    if (!to) return { skip: 'invalid_recipient' }
    const hash = sub?.emailHash ?? deps.keys.emailHash(tx.tenantId, to)
    if (await port.isSuppressed(tx, hash)) return { skip: 'suppressed' }
    // Strop obchodních sdělení na odběratele napříč řadami a kampaněmi. Potlačení má přednost, strop zprávu jen odloží.
    if (entry.purposeKey && sub) {
      const until = await frequencyCap(tx, entry, sub.id)
      if (until) return { defer: 'frequency_cap', until }
    }
    const from = deps.senders.get(tx.tenantId)?.[entry.stream]
    if (!from) return { requeue: 'sender_not_configured', delaySeconds: 300 }
    if (composed.replyTo) {
      try {
        parseAddress(composed.replyTo)
      } catch {
        return { skip: 'invalid_reply_to' }
      }
    }
    const headers = entry.purposeKey ? listUnsubscribeHeaders(unsubscribeUrl(tx.tenantId, sub!.id, entry.purposeKey)) : {}
    await tx.updateTable('delivery.outgoing').set({ email_hash: hash }).where('id', '=', entry.id).execute()
    return { message: { from, to, ...(composed.replyTo ? { replyTo: composed.replyTo } : {}), subject: composed.subject, text: composed.text, html: composed.html, headers }, hash }
  }

  // Čas, kdy odběratel smí dostat další obchodní sdělení, nebo null, když strop nedosáhl (ADR-309). Okna jsou posledních
  // 24 hodin a 7 dní podle času převzetí zprávy k odeslání. Počítají se zprávy, které prošly touto kontrolou (otisk
  // adresy je nastavený) a jsou na cestě nebo odeslané. Zámek transakce po odběrateli seřadí souběžné kontroly téhož
  // odběratele v dávce, takže dvě zprávy strop nepřekročí.
  async function frequencyCap(tx: TenantTx, entry: OutgoingEntry, subscriberId: string): Promise<Date | null> {
    const perDay = await deps.policies.get<number | null>(tx, 'subscriber_max_messages_per_day')
    const perWeek = await deps.policies.get<number | null>(tx, 'subscriber_max_messages_per_week')
    if (perDay === null && perWeek === null) return null
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`mk:freq:${tx.tenantId}:${subscriberId}`}, 0))`.execute(tx)
    const limit = Math.max(perDay ?? 0, perWeek ?? 0)
    const rows = await sql<{ sending_at: Date }>`
      SELECT sending_at FROM delivery.outgoing
       WHERE subscriber_id = ${subscriberId} AND purpose_key IS NOT NULL AND status IN ('sending', 'uncertain', 'sent')
         AND email_hash IS NOT NULL AND id <> ${entry.id} AND sending_at > now() - interval '7 days'
       ORDER BY sending_at DESC LIMIT ${limit}`.execute(tx)
    const now = Date.now()
    let until = 0
    const check = (cap: number | null, windowMs: number, window: string) => {
      if (cap === null) return
      const inWindow = rows.rows.filter((r) => r.sending_at.getTime() > now - windowMs)
      if (inWindow.length < cap) return
      deps.metrics?.deliveryFrequencyCapped.inc({ window })
      until = Math.max(until, inWindow[cap - 1]!.sending_at.getTime() + windowMs)
    }
    check(perDay, 86_400_000, 'day')
    check(perWeek, 7 * 86_400_000, 'week')
    return until ? new Date(until + 1000) : null
  }

  type Signal = 'continue' | 'stop_stream' | 'stop_tenant'

  // Odeslání zprávy je samostatná stopa s odkazem na stopu modulu, který zprávu zařadil (ADR-323). Potomci jsou dotazy
  // kontrol a volání poskytovatele přes bránu odchozích volání. Výsledek je kód z metriky marketing_messages_total.
  const processEntry = (tenantId: string, entry: OutgoingEntry, deadline: number, maxAttempts: number): Promise<Signal> =>
    withSpan(
      `send ${entry.kind}`,
      { kind: SpanKind.CONSUMER, root: true, links: linkFromTraceparent(entry.traceparent ?? null), attributes: { 'messaging.system': 'postgresql', 'messaging.operation.type': 'process', 'messaging.operation.name': 'send', 'messaging.destination.name': `delivery.outgoing.${entry.stream}`, 'messaging.message.id': entry.id, 'marketing.delivery.stream': entry.stream, 'marketing.delivery.kind': entry.kind } },
      () => processEntryInner(tenantId, entry, deadline, maxAttempts),
    )

  const outcomeOnSpan = (outcome: string, e?: unknown) => {
    const span = trace.getActiveSpan()
    if (!span) return
    span.setAttribute('marketing.delivery.outcome', outcome)
    if (e !== undefined) markError(span, e)
  }

  async function processEntryInner(tenantId: string, entry: OutgoingEntry, deadline: number, maxAttempts: number): Promise<Signal> {
    let prepared: Prepared
    try {
      prepared = await withTenant(deps.db, tenantId, (tx) => prepare(tx, entry))
    } catch (e) {
      outcomeOnSpan('prepare_error', e)
      log('chyba přípravy zprávy', { err_type: (e as Error).name, kind: entry.kind })
      await withTenant(deps.db, tenantId, async (tx) => {
        await releaseUsage(tx, entry)
        await requeue(tx, entry, 'internal', 60, true)
      })
      return 'continue'
    }
    if ('skip' in prepared) {
      outcomeOnSpan(`skipped_${prepared.skip}`)
      await settleSkip(tenantId, entry, prepared.skip)
      return 'continue'
    }
    if ('defer' in prepared) {
      // Odklad oknem nebo stropem pokus nepočítá a otisk adresy vynuluje, aby se zpráva do stropu nepočítala.
      await withTenant(deps.db, tenantId, async (tx) => {
        await releaseUsage(tx, entry)
        await tx
          .updateTable('delivery.outgoing')
          .set((eb) => ({ status: 'queued', lease_until: null, last_error_code: prepared.defer, available_at: prepared.until, attempts: eb('attempts', '-', 1), email_hash: null }))
          .where('id', '=', entry.id)
          .where('status', '=', 'sending')
          .execute()
      })
      deps.metrics?.messagesSent.inc({ kind: entry.kind, stream: entry.stream, outcome: `deferred_${prepared.defer}` })
      outcomeOnSpan(`deferred_${prepared.defer}`)
      return 'continue'
    }
    if ('requeue' in prepared) {
      await withTenant(deps.db, tenantId, async (tx) => {
        await releaseUsage(tx, entry)
        await requeue(tx, entry, prepared.requeue, prepared.delaySeconds, false)
      })
      return 'stop_tenant'
    }
    const started = performance.now()
    try {
      const sent = await deps.transport.send({ messageId: entry.id, tenantId, stream: entry.stream, kind: entry.kind, ...prepared.message }, { deadline })
      deps.metrics?.deliveryProviderDuration.observe({ stream: entry.stream }, (performance.now() - started) / 1000)
      if (entry.queuedAt) deps.metrics?.deliverySendDelay.observe({ stream: entry.stream }, Math.max(0, (Date.now() - entry.queuedAt.getTime()) / 1000))
      await withTenant(deps.db, tenantId, async (tx) => {
        await tx.updateTable('delivery.outgoing').set({ status: 'sent', provider_message_id: sent.providerMessageId, sent_at: new Date(), lease_until: null, last_error_code: null }).where('id', '=', entry.id).execute()
        await composers.get(entry.kind)?.settle?.(tx, entry, { status: 'sent', providerMessageId: sent.providerMessageId })
      })
      deps.metrics?.messagesSent.inc({ kind: entry.kind, stream: entry.stream, outcome: 'sent' })
      outcomeOnSpan('sent')
      return 'continue'
    } catch (e) {
      if (e instanceof OutboundDeferred || e instanceof OutboundThrottled) {
        await withTenant(deps.db, tenantId, async (tx) => {
          await releaseUsage(tx, entry)
          // Odklad o čekání, které rozpočet dispečera přesáhlo, aby se zpráva nebrala dřív, než brána pustí další volání.
          await requeue(tx, entry, e instanceof OutboundDeferred ? `deferred_${e.reason}` : 'throttled', e instanceof OutboundThrottled ? e.retryAfterSeconds : Math.max(1, Math.ceil((e.waitMs ?? 1000) / 1000)), false)
        })
        deps.metrics?.messagesSent.inc({ kind: entry.kind, stream: entry.stream, outcome: 'deferred' })
        outcomeOnSpan('deferred')
        return 'stop_stream'
      }
      const err = e instanceof TransportUnavailable ? e : new TransportUnavailable('internal', 'unavailable')
      if (!(e instanceof TransportUnavailable)) log('chyba odeslání zprávy', { err_type: (e as Error).name, kind: entry.kind })
      deps.metrics?.messagesSent.inc({ kind: entry.kind, stream: entry.stream, outcome: `failed_${err.kind}` })
      outcomeOnSpan(`failed_${err.kind}`, err)
      if (err.kind === 'rejected') {
        await settleSkip(tenantId, entry, 'provider_rejected', err.code)
        return 'continue'
      }
      if (err.kind === 'uncertain') {
        // Poskytovatel zprávu mohl přijmout. Znovu se pošle až po lhůtě bez události send (ADR-276).
        await withTenant(deps.db, tenantId, async (tx) => {
          const minutes = await policyNumber(tx, 'delivery_uncertain_resend_minutes')
          await tx.updateTable('delivery.outgoing').set({ status: 'uncertain', lease_until: new Date(Date.now() + minutes * 60_000), last_error_code: err.code }).where('id', '=', entry.id).execute()
        })
        return 'continue'
      }
      if (err.kind === 'account') deps.metrics?.providerAccountErrors.inc({ code: err.code })
      await withTenant(deps.db, tenantId, async (tx) => {
        await releaseUsage(tx, entry)
        if (err.kind === 'unavailable' && entry.attempts >= maxAttempts) {
          await tx.updateTable('delivery.outgoing').set({ status: 'failed', lease_until: null, last_error_code: err.code }).where('id', '=', entry.id).execute()
          await composers.get(entry.kind)?.settle?.(tx, entry, { status: 'skipped', reason: 'failed' })
          deps.metrics?.messagesSent.inc({ kind: entry.kind, stream: entry.stream, outcome: 'dead' })
        } else {
          const backoff = err.retryAfterSeconds ?? Math.min(3600, 15 * 2 ** Math.max(0, entry.attempts - 1))
          await requeue(tx, entry, err.code, backoff, err.kind === 'unavailable')
        }
      })
      return err.kind === 'throttled' ? 'stop_stream' : err.kind === 'account' ? 'stop_tenant' : 'continue'
    }
  }

  // Zprávy, u kterých pod skončil během odeslání, jsou nejisté. Nejistá zpráva bez události send se po lhůtě vrátí do fronty.
  async function recover(tx: TenantTx, maxAttempts: number) {
    const minutes = await policyNumber(tx, 'delivery_uncertain_resend_minutes')
    await sql`UPDATE delivery.outgoing SET status = 'uncertain', lease_until = now() + make_interval(mins => ${minutes}), last_error_code = 'lease_expired'
               WHERE status = 'sending' AND lease_until < now()`.execute(tx)
    const failed = await sql<{ kind: string; stream: string }>`UPDATE delivery.outgoing SET status = 'failed', lease_until = NULL
               WHERE status = 'uncertain' AND lease_until < now() AND attempts >= ${maxAttempts} RETURNING kind, stream`.execute(tx)
    for (const f of failed.rows) deps.metrics?.messagesSent.inc({ kind: f.kind, stream: f.stream, outcome: 'dead' })
    const back = await sql<{ id: string }>`UPDATE delivery.outgoing SET status = 'queued', lease_until = NULL, available_at = now()
               WHERE status = 'uncertain' AND lease_until < now() RETURNING id`.execute(tx)
    if (back.rows.length) deps.metrics?.deliveryUncertainResent.inc({}, back.rows.length)
  }

  // Zabere dávku zpráv proudu. Hromadný proud respektuje stav nahřívání a denní strop, transakční jen blokaci odesílání.
  async function claim(tenantId: string, stream: Stream, batch: number): Promise<{ entries: OutgoingEntry[]; stop: 'tenant' | 'stream' | null }> {
    return withTenant(deps.db, tenantId, async (tx) => {
      if (!(await port.sendingOpen(tx))) return { entries: [], stop: 'tenant' }
      const tenant = await deps.tenants.info(tx)
      const today = dayIn(tenant.timeZone)
      let limit = batch
      if (stream === 'bulk') {
        const due = await sql`SELECT 1 FROM delivery.outgoing WHERE status = 'queued' AND stream = 'bulk' AND available_at <= now() LIMIT 1`.execute(tx)
        if (!due.rows.length) return { entries: [], stop: 'stream' }
        const change = await evaluateReputation(tx, await reputationPolicies(tx), { onlyIfOlderThanSeconds: 60 })
        await reputationChanged(tx, change)
        const cap = await todaysBulkLimit(tx, today, { limits: await deps.policies.get<number[]>(tx, 'warmup_daily_limits'), slowdownPercent: await policyNumber(tx, 'warmup_slowdown_percent') })
        if (cap.state === 'paused') return { entries: [], stop: 'stream' }
        if (cap.remaining !== null) limit = Math.min(limit, cap.remaining)
        if (limit <= 0) return { entries: [], stop: 'stream' }
      }
      const rows = await sql<{ id: string; kind: string; stream: Stream; subscriber_id: string | null; purpose_key: string | null; ref_id: string | null; params: Record<string, unknown>; attempts: number; created_at: Date; traceparent: string | null }>`
        WITH picked AS MATERIALIZED (
          SELECT tenant_id, id FROM delivery.outgoing
           WHERE status = 'queued' AND stream = ${stream} AND available_at <= now()
           ORDER BY available_at LIMIT ${limit} FOR UPDATE SKIP LOCKED)
        UPDATE delivery.outgoing o SET status = 'sending', lease_until = now() + make_interval(secs => ${LEASE_SECONDS}), attempts = o.attempts + 1,
               usage_day = ${today}::date, sending_at = now(), email_hash = NULL
          FROM picked WHERE o.tenant_id = picked.tenant_id AND o.id = picked.id
        RETURNING o.id, o.kind, o.stream, o.subscriber_id, o.purpose_key, o.ref_id, o.params, o.attempts, o.created_at, o.traceparent`.execute(tx)
      if (rows.rows.length) {
        await sql`INSERT INTO delivery.daily_usage (tenant_id, day, stream, sent) VALUES (${tenantId}, ${today}::date, ${stream}, ${rows.rows.length})
                  ON CONFLICT (tenant_id, day, stream) DO UPDATE SET sent = delivery.daily_usage.sent + ${rows.rows.length}`.execute(tx)
      }
      return { entries: rows.rows.map((r) => ({ id: r.id, kind: r.kind, stream: r.stream, subscriberId: r.subscriber_id, purposeKey: r.purpose_key, refId: r.ref_id, params: r.params, attempts: r.attempts, queuedAt: r.created_at, traceparent: r.traceparent })), stop: null }
    })
  }

  // Rychlost podle limitů účtu poskytovatele snížená politikou tenanta a rezerva transakčních zpráv (ADR-276).
  async function refreshRates(tenantId: string) {
    const [limits, policy] = await Promise.all([
      deps.transport.limits(tenantId).catch(() => null),
      withTenant(deps.db, tenantId, async (tx) => ({ max: await deps.policies.get<number | null>(tx, 'delivery_max_send_rate_per_second'), reserve: await policyNumber(tx, 'delivery_transactional_reserve_percent') })),
    ])
    const provider = limits?.perSecond ?? 1
    deps.rates.set(tenantId, policy.max ? Math.min(provider, policy.max) : provider, policy.reserve)
    if (limits) {
      deps.metrics?.providerLimit.set({ kind: 'per_second' }, limits.perSecond)
      if (limits.dailyQuota !== null) deps.metrics?.providerLimit.set({ kind: 'daily' }, limits.dailyQuota)
      if (limits.sentLast24h !== null) deps.metrics?.providerLimit.set({ kind: 'sent_24h' }, limits.sentLast24h)
    }
  }

  async function dispatchTenant(tenantId: string, deadline: number): Promise<number> {
    const opts = deps.dispatch ?? {}
    const maxAttempts = await withTenant(deps.db, tenantId, async (tx) => {
      const max = await policyNumber(tx, 'delivery_max_attempts')
      await recover(tx, max)
      return max
    })
    await refreshRates(tenantId)
    let processed = 0
    for (const stream of ['transactional', 'bulk'] as const) {
      while (Date.now() < deadline) {
        const { entries, stop } = await claim(tenantId, stream, opts.batch ?? 50)
        if (stop === 'tenant') return processed
        if (!entries.length) break
        let signal = 'continue' as Signal
        let next = 0
        const workers = Array.from({ length: Math.max(1, opts.concurrency ?? 4) }, async () => {
          while (next < entries.length) {
            const entry = entries[next++]!
            // Po signálu odkladu se zbytek dávky vrátí do fronty bez volání poskytovatele.
            if (signal !== 'continue') {
              await withTenant(deps.db, tenantId, async (tx) => {
                await releaseUsage(tx, entry)
                await requeue(tx, entry, 'deferred_batch', 1, false)
              })
              continue
            }
            const s = await processEntry(tenantId, entry, deadline, maxAttempts)
            processed++
            if (s === 'stop_tenant' || (s === 'stop_stream' && signal === 'continue')) signal = s
          }
        })
        await Promise.all(workers)
        if (signal === 'stop_tenant') return processed
        if (signal === 'stop_stream') break
      }
    }
    return processed
  }

  async function dispatchOnce(budgetMs = deps.dispatch?.budgetMs ?? 10_000): Promise<number> {
    const deadline = Date.now() + budgetMs
    let n = 0
    for (const tenantId of await activeTenants(deps.db)) n += await dispatchTenant(tenantId, deadline)
    return n
  }

  // Události poskytovatele (ADR-226 bod 5, ADR-275). Idempotence podle id události (id zprávy poskytovatele s typem).
  // Trvalý odraz a stížnost potlačí adresu hned, dočasné odrazy po politice. Stížnost s typem not-spam nic nepotlačí.
  // Stížnost navíc odvolá souhlas s obchodním sdělením přes zprávu modulu consent (P4).
  async function providerEvent(item: QueueItem): Promise<'done' | 'ignored'> {
    const e = item.payload as { type: ProviderEvent['type']; provider_message_id: string | null; message_id: string | null; event_id: string; occurred_at: string; subtype: string | null; confirm_url?: string; topic?: string }
    if (e.type === 'subscription_confirmation') {
      try {
        await deps.transport.confirmSubscription(item.tenantId, { eventId: e.event_id, type: e.type, providerMessageId: null, messageId: null, occurredAt: e.occurred_at, confirmUrl: e.confirm_url!, topic: e.topic! })
      } catch (err) {
        if (err instanceof TransportUnavailable && err.kind === 'rejected') throw new PermanentError(err.code)
        if (err instanceof TransportUnavailable) throw new RetryableError(err.code)
        throw err
      }
      deps.metrics?.providerEvents.inc({ type: e.type })
      return 'done'
    }
    if (e.type === 'unsubscribe_confirmation') {
      deps.metrics?.providerEvents.inc({ type: e.type })
      return 'done'
    }
    return withTenant(deps.db, item.tenantId, async (tx) => {
      let q = tx.selectFrom('delivery.outgoing').select(['id', 'stream', 'status', 'subscriber_id', 'email_hash', 'kind', 'ref_id', 'purpose_key', 'params', 'attempts'])
      if (e.message_id) q = q.where('id', '=', e.message_id)
      else if (e.provider_message_id) q = q.where('provider_message_id', '=', e.provider_message_id)
      else return 'ignored' as const
      const message = await q.executeTakeFirst()
      if (!message) return 'ignored' as const
      const type = e.type === 'complaint' && e.subtype === 'not-spam' ? 'complaint_not_spam' : e.type
      const inserted = await tx
        .insertInto('delivery.events')
        .values({ tenant_id: tx.tenantId, provider_event_id: e.event_id, message_id: message.id, stream: message.stream, type, subtype: e.subtype, occurred_at: e.occurred_at })
        .onConflict((oc) => oc.columns(['tenant_id', 'provider_event_id']).doNothing())
        .returning('provider_event_id')
        .executeTakeFirst()
      if (!inserted) return 'done' as const
      deps.metrics?.providerEvents.inc({ type })
      deps.metrics?.providerEventDelay.observe({ type }, Math.max(0, (Date.now() - new Date(e.occurred_at).getTime()) / 1000))
      if (type === 'send') {
        // Událost send rozhodne nejistou zprávu: poskytovatel ji přijal, znovu se neposílá.
        if (message.status === 'uncertain' || message.status === 'sending' || message.status === 'queued') {
          await tx.updateTable('delivery.outgoing').set({ status: 'sent', provider_message_id: e.provider_message_id, sent_at: new Date(e.occurred_at), lease_until: null }).where('id', '=', message.id).execute()
          const entry: OutgoingEntry = { id: message.id, kind: message.kind, stream: message.stream as Stream, subscriberId: message.subscriber_id, purposeKey: message.purpose_key, refId: message.ref_id, params: message.params, attempts: message.attempts }
          await composers.get(message.kind)?.settle?.(tx, entry, { status: 'sent', providerMessageId: e.provider_message_id ?? '' })
        }
        return 'done' as const
      }
      const outcome = { delivered: 'delivered', hard_bounce: 'bounced', soft_bounce: 'bounced', complaint: 'complained', rejected: 'rejected' }[type as string]
      if (outcome) await tx.updateTable('delivery.outgoing').set({ outcome }).where('id', '=', message.id).execute()
      const hash = message.email_hash ?? (message.subscriber_id ? (await audience.get(tx, message.subscriber_id))?.emailHash ?? null : null)
      if (type === 'hard_bounce' && hash) await port.suppress(tx, hash, 'hard_bounce', null)
      if (type === 'complaint') {
        if (hash) await port.suppress(tx, hash, 'complaint', null)
        if (message.subscriber_id) await enqueue(tx, 'consent.complaint_received', { subscriber_id: message.subscriber_id })
      }
      if (type === 'soft_bounce' && hash) {
        await tx.insertInto('delivery.soft_bounces').values({ tenant_id: tx.tenantId, email_hash: hash, occurred_at: e.occurred_at, provider_event_id: e.event_id }).onConflict((oc) => oc.columns(['tenant_id', 'provider_event_id']).doNothing()).execute()
        const [limit, days] = [await policyNumber(tx, 'soft_bounce_suppress_after'), await policyNumber(tx, 'soft_bounce_window_days')]
        const n = await tx.selectFrom('delivery.soft_bounces').select((eb) => eb.fn.countAll().as('n')).where('email_hash', '=', hash).where('occurred_at', '>', new Date(Date.now() - days * 86_400_000)).executeTakeFirstOrThrow()
        if (Number(n.n) >= limit) await port.suppress(tx, hash, 'soft_bounce', null)
      }
      if (type === 'hard_bounce' || type === 'complaint') await reputationChanged(tx, await evaluateReputation(tx, await reputationPolicies(tx), {}))
      return 'done' as const
    })
  }

  const verifyProvider: InboundVerifier = async ({ tenantId, rawBody, headers, now }) => {
    const maxAgeSeconds = await withTenant(deps.db, tenantId, (tx) => policyNumber(tx, 'provider_event_max_age_seconds'))
    const verdict = await deps.transport.verifyWebhook({ tenantId, rawBody, headers, now, maxAgeSeconds, secrets: deps.providerWebhookSecrets.get(tenantId) ?? [] })
    if (!verdict.ok) return { ok: false, reason: verdict.reason }
    let events: ProviderEvent[]
    try {
      events = deps.transport.parseEvent(verdict.body, tenantId)
    } catch {
      return { ok: false, reason: 'invalid_body' }
    }
    return {
      ok: true,
      events: events.map((ev) => ({
        senderEventId: ev.eventId,
        type: `provider.${ev.type}`,
        payload: { type: ev.type, provider_message_id: ev.providerMessageId, message_id: ev.messageId, event_id: ev.eventId, occurred_at: ev.occurredAt, subtype: ev.subtype ?? null, ...(ev.confirmUrl ? { confirm_url: ev.confirmUrl } : {}), ...(ev.topic ? { topic: ev.topic } : {}) },
      })),
    }
  }

  // Stav odesílacích domén u poskytovatele (DKIM, vlastní MAIL FROM, ověření), hodinově. Chyba jen jako kód.
  async function checkDomains(tenantId: string) {
    const senders = deps.senders.get(tenantId)
    if (!senders) return
    for (const stream of ['transactional', 'bulk'] as const) {
      const from = senders[stream]
      if (!from) continue
      const domain = parseAddress(from).address.split('@')[1]!.toLowerCase()
      let status: { verified: boolean; dkim: string; mail_from: string; error_code: string | null }
      try {
        const s = await deps.transport.domainStatus(tenantId, domain)
        status = { verified: s.verified, dkim: s.dkim, mail_from: s.mailFrom, error_code: null }
      } catch (e) {
        status = { verified: false, dkim: 'pending', mail_from: 'pending', error_code: e instanceof TransportUnavailable ? e.code : 'internal' }
      }
      await withTenant(deps.db, tenantId, (tx) =>
        tx
          .insertInto('delivery.sender_domains')
          .values({ tenant_id: tenantId, stream, domain, ...status, checked_at: new Date() })
          .onConflict((oc) => oc.columns(['tenant_id', 'stream']).doUpdateSet({ domain, ...status, checked_at: new Date() }))
          .execute(),
      )
    }
  }

  const statusBody = async (tx: TenantTx) => {
    const tenant = await deps.tenants.info(tx)
    const today = dayIn(tenant.timeZone)
    const cap = await todaysBulkLimit(tx, today, { limits: await deps.policies.get<number[]>(tx, 'warmup_daily_limits'), slowdownPercent: await policyNumber(tx, 'warmup_slowdown_percent') }, { dryRun: true })
    const w = (
      await sql<{ state: string; reason: string | null; started_on: string | null; sample: number; bounce_rate: string | null; complaint_rate: string | null; evaluated_at: Date | null; version: number }>`
        SELECT state, reason, started_on::text AS started_on, sample, bounce_rate, complaint_rate, evaluated_at, version FROM delivery.warmup`.execute(tx)
    ).rows[0]
    const counts = await sql<{ stream: string; status: string; n: number }>`SELECT stream, status, count(*)::int AS n FROM delivery.outgoing WHERE status IN ('queued', 'uncertain') GROUP BY stream, status`.execute(tx)
    const usage = await sql<{ stream: string; sent: number }>`SELECT stream, sent FROM delivery.daily_usage WHERE day = ${today}::date`.execute(tx)
    const n = (stream: string, status: string) => counts.rows.find((r) => r.stream === stream && r.status === status)?.n ?? 0
    const sent = (stream: string) => usage.rows.find((r) => r.stream === stream)?.sent ?? 0
    const domains = await tx.selectFrom('delivery.sender_domains').selectAll().orderBy('stream').execute()
    return {
      sending_gate: (await port.sendingOpen(tx)) ? 'open' : 'blocked_restore',
      provider: deps.transport.name,
      transactional: { queued: n('transactional', 'queued'), uncertain: n('transactional', 'uncertain'), sent_today: sent('transactional') },
      bulk: {
        state: w?.state ?? 'active',
        reason: w?.reason ?? null,
        warmup_day: cap.dayIndex,
        started_on: w?.started_on ?? null,
        daily_limit: cap.limit,
        queued: n('bulk', 'queued'),
        uncertain: n('bulk', 'uncertain'),
        sent_today: sent('bulk'),
        reputation: { window_hours: await policyNumber(tx, 'reputation_window_hours'), sample: w?.sample ?? 0, bounce_rate: w?.bounce_rate == null ? null : Number(w.bounce_rate), complaint_rate: w?.complaint_rate == null ? null : Number(w.complaint_rate), evaluated_at: w?.evaluated_at ? w.evaluated_at.toISOString() : null },
      },
      sender_domains: domains.map((d) => ({ stream: d.stream, domain: d.domain, verified: d.verified, dkim: d.dkim, mail_from: d.mail_from, error_code: d.error_code, checked_at: d.checked_at.toISOString() })),
      version: w?.version ?? 1,
    }
  }

  const suppressionView = async (tx: TenantTx, rows: { id: string; email_hash: Buffer; reason: string; created_at: Date; created_by: string | null }[]) => {
    const subs = await audience.findByHashes(tx, rows.map((r) => r.email_hash))
    const byHash = new Map(subs.map((s) => [s.emailHash!.toString('hex'), s]))
    return rows.map((r) => {
      const s = byHash.get(r.email_hash.toString('hex'))
      return { id: r.id, reason: r.reason, subscriber_id: s?.id ?? null, email: s?.email ?? null, created_at: r.created_at.toISOString(), created_by: r.created_by }
    })
  }

  // Důvod ručního zastavení a obnovení do auditu (ADR-298): kód z výčtu kontraktu a volitelná poznámka bez osobních
  // údajů. Kód other vyžaduje poznámku. Poznámka s e-mailovou adresou nebo telefonním číslem se odmítne, protože audit
  // osobní údaje nenese a poznámka se z něj nemaže.
  const bulkReason = (body: unknown): { code: string; note: string | null } => {
    const b = body as { reason_code: string; note?: string | null }
    const note = b.note?.trim() ? b.note.trim() : null
    if (b.reason_code === 'other' && !note) throw problems.validation([{ field: 'note', message: msg('api.delivery.poznamka_povinna') }])
    if (note && (/[^\s@]+@[^\s@]+\.[^\s@]+/.test(note) || /(?:\+?\d[\s./-]?){9,}/.test(note))) throw problems.validation([{ field: 'note', message: msg('api.delivery.poznamka_osobni_udaj') }])
    return { code: b.reason_code, note }
  }

  const ensureWarmup = (tx: TenantTx) => tx.insertInto('delivery.warmup').values({ tenant_id: tx.tenantId, changed_at: new Date(), changed_by: null }).onConflict((oc) => oc.column('tenant_id').doNothing()).execute()

  return {
    port,
    dispatchOnce,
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
        async getDeliveryStatus(ctx) {
          const body = await statusBody(ctx.tx)
          return { status: 200, body, headers: { ETag: `"${body.version}"` } }
        },
        // Ruční zastavení hromadného odesílání tenanta, například při podezření na únik seznamu. Transakční zprávy běží dál.
        async pauseBulkSending(ctx) {
          const reason = bulkReason(ctx.body)
          await ensureWarmup(ctx.tx)
          const w = await ctx.tx.selectFrom('delivery.warmup').select(['state', 'version']).executeTakeFirstOrThrow()
          requireVersion(ctx.ifMatch, w.version)
          if (w.state !== 'paused') {
            await ctx.tx.updateTable('delivery.warmup').set((eb) => ({ state: 'paused', reason: 'manual', changed_at: new Date(), changed_by: ctx.principal.id, version: eb('version', '+', 1) })).execute()
            await writeAudit(ctx.tx, { actorType: 'user', actorId: ctx.principal.id, action: 'delivery.bulk_paused', entityType: 'delivery', entityId: null, changedFields: ['manual'], correlationId: ctx.correlationId, reasonCode: reason.code, note: reason.note })
            deps.metrics?.warmupTransitions.inc({ to: 'paused', reason: 'manual' })
          }
          const body = await statusBody(ctx.tx)
          return { status: 200, body, headers: { ETag: `"${body.version}"` } }
        },
        // Obnovení po zastavení. Okno reputace začne znovu, aby staré odrazy obnovení hned nezastavily (ADR-278).
        async resumeBulkSending(ctx) {
          const reason = bulkReason(ctx.body)
          await ensureWarmup(ctx.tx)
          const w = await ctx.tx.selectFrom('delivery.warmup').select(['state', 'version']).executeTakeFirstOrThrow()
          requireVersion(ctx.ifMatch, w.version)
          if (w.state !== 'paused') throw problems.conflict(msg('api.delivery.odesilani_neni_zastavene'))
          await ctx.tx.updateTable('delivery.warmup').set((eb) => ({ state: 'slowed', reason: null, evaluated_since: new Date(), bounce_rate: null, complaint_rate: null, sample: 0, changed_at: new Date(), changed_by: ctx.principal.id, version: eb('version', '+', 1) })).execute()
          await writeAudit(ctx.tx, { actorType: 'user', actorId: ctx.principal.id, action: 'delivery.bulk_resumed', entityType: 'delivery', entityId: null, correlationId: ctx.correlationId, reasonCode: reason.code, note: reason.note })
          deps.metrics?.warmupTransitions.inc({ to: 'slowed', reason: 'manual_resume' })
          const body = await statusBody(ctx.tx)
          return { status: 200, body, headers: { ETag: `"${body.version}"` } }
        },
      },
      outboxHandlers: {},
      inboxHandlers: {
        provider: async (item) => {
          if (!item.type.startsWith('provider.')) throw new PermanentError('unknown_provider_event')
          return providerEvent(item)
        },
      },
      inboundVerifiers: { provider: verifyProvider },
      jobs: [{ name: 'delivery.domain_status', intervalSeconds: async () => 3600, run: checkDomains }],
      workers: [{ name: 'delivery.dispatch', intervalMs: 1000, runOnce: () => dispatchOnce() }],
      gauges: deliveryGauges(deps.db, deps.policies, deps.tenants),
      retention: deliveryRetention(deps.policies),
    },
  }
}

// Čas poslední změny zprávy v konečném stavu: přijetí poskytovatelem, převzetí k odeslání, nebo splatnost, kterou posouvá
// každý odklad i vynechání. Podle něj běží lhůta delivery_retention_days a je na něm částečný index outgoing_finished.
const FINISHED_AT = sql`greatest(available_at, sending_at, sent_at)`

// Uchování brány odesílání (ADR-328). Zprávy ve frontě, při odesílání a nejisté se nemažou nikdy, nejistá zpráva čeká na
// událost send nebo na nové odeslání (ADR-276). Nejkratší lhůta 30 dní pokryje stropy zpráv na odběratele za 7 dní
// (ADR-309) i okno reputace nejvýš 168 hodin (ADR-278). Klíč deduplikace zprávy zaniká se zprávou. Každý modul zařazuje
// zprávu v téže transakci, ve které změní stav svého záznamu (příjemce kampaně, krok běhu řady, žádost double opt-in,
// testovací odeslání), takže stejný klíč po lhůtě už nevznikne.
export function deliveryRetention(policies: PolicyReader): RetentionTarget[] {
  const period = async (tx: TenantTx) => (await policies.get<number>(tx, 'delivery_retention_days')) * 86_400
  return [
    {
      kind: 'delivery.outgoing',
      periodSeconds: period,
      oldest: (tx) => oldestOf(tx, sql<{ at: Date | null }>`SELECT ${FINISHED_AT} AS at FROM delivery.outgoing WHERE status IN ('sent', 'skipped', 'failed') ORDER BY ${FINISHED_AT} LIMIT 1`),
      // Výsledky zpráv s odkazem se ve stejném příkazu přičtou do souhrnu, takže přehled kampaně po smazání vrací stejné
      // počty a souběžné čtení nikdy nevidí zprávu ani v souhrnu, ani v tabulce (ADR-287).
      async deleteBatch(tx, cutoff, limit) {
        const r = await sql<{ n: number }>`
          WITH picked AS MATERIALIZED (
            SELECT tenant_id, id FROM delivery.outgoing
             WHERE status IN ('sent', 'skipped', 'failed') AND ${FINISHED_AT} < ${cutoff}
             ORDER BY ${FINISHED_AT} LIMIT ${limit} FOR UPDATE SKIP LOCKED),
          gone AS (
            DELETE FROM delivery.outgoing t USING picked WHERE t.tenant_id = picked.tenant_id AND t.id = picked.id
            RETURNING t.kind, t.ref_id, t.outcome),
          summed AS (
            INSERT INTO delivery.outgoing_summaries (tenant_id, kind, ref_id, outcome, count)
            SELECT ${tx.tenantId}::uuid, kind, ref_id, outcome, count(*)::int FROM gone
             WHERE ref_id IS NOT NULL AND outcome IS NOT NULL GROUP BY kind, ref_id, outcome
            ON CONFLICT (tenant_id, kind, ref_id, outcome) DO UPDATE SET count = delivery.outgoing_summaries.count + excluded.count, updated_at = now())
          SELECT count(*)::int AS n FROM gone`.execute(tx)
        return r.rows[0]?.n ?? 0
      },
    },
    {
      // Události poskytovatele slouží reputaci za okno nejvýš 168 hodin a deduplikaci opakovaného doručení téže události.
      kind: 'delivery.events',
      periodSeconds: period,
      oldest: (tx) => oldestOf(tx, sql<{ at: Date | null }>`SELECT occurred_at AS at FROM delivery.events ORDER BY occurred_at LIMIT 1`),
      deleteBatch: (tx, cutoff, limit) =>
        deletePicked(
          tx,
          'delivery.events',
          sql`SELECT tenant_id, provider_event_id FROM delivery.events WHERE occurred_at < ${cutoff} ORDER BY occurred_at LIMIT ${limit} FOR UPDATE SKIP LOCKED`,
          sql`t.tenant_id = picked.tenant_id AND t.provider_event_id = picked.provider_event_id`,
        ),
    },
    {
      // Dočasné odrazy se počítají jen v okně soft_bounce_window_days (ADR-226 bod 5), starší nemají účel.
      kind: 'delivery.soft_bounces',
      periodSeconds: async (tx) => (await policies.get<number>(tx, 'soft_bounce_window_days')) * 86_400,
      oldest: (tx) => oldestOf(tx, sql<{ at: Date | null }>`SELECT occurred_at AS at FROM delivery.soft_bounces ORDER BY occurred_at LIMIT 1`),
      deleteBatch: (tx, cutoff, limit) =>
        deletePicked(
          tx,
          'delivery.soft_bounces',
          sql`SELECT tenant_id, provider_event_id FROM delivery.soft_bounces WHERE occurred_at < ${cutoff} ORDER BY occurred_at LIMIT ${limit} FOR UPDATE SKIP LOCKED`,
          sql`t.tenant_id = picked.tenant_id AND t.provider_event_id = picked.provider_event_id`,
        ),
    },
    {
      // Denní čítač potvrzovacích zpráv na adresu má význam jen pro dnešek v pásmu tenanta (ADR-231 bod 4). Pevné dva dny
      // od začátku dne v UTC pokryjí každé pásmo, nejde o pravidlo, ale o konec platnosti čítače.
      kind: 'delivery.doi_daily',
      periodSeconds: async () => 2 * 86_400,
      oldest: (tx) => oldestOf(tx, sql<{ at: Date | null }>`SELECT day::timestamp AT TIME ZONE 'UTC' AS at FROM delivery.doi_daily ORDER BY day LIMIT 1`),
      deleteBatch: (tx, cutoff, limit) =>
        deletePicked(
          tx,
          'delivery.doi_daily',
          sql`SELECT tenant_id, email_hash, day FROM delivery.doi_daily WHERE day < (${cutoff}::timestamptz AT TIME ZONE 'UTC')::date ORDER BY day LIMIT ${limit} FOR UPDATE SKIP LOCKED`,
          sql`t.tenant_id = picked.tenant_id AND t.email_hash = picked.email_hash AND t.day = picked.day`,
        ),
    },
  ]
}
