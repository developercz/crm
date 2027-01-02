import { randomUUID } from 'node:crypto'
import { sql, type Selectable } from 'kysely'
import { replayById, type Gauge, type ModuleDefinition, type PortResolver, type RequestContext } from '../../platform/modules.js'
import type { Database, Db, Tx } from '../../platform/db.js'
import type { Handler } from '../../platform/events.js'
import type { Job, OwnTransactionContext, OwnTransactionJob } from '../../platform/scheduler.js'
import { deletePicked, type RetentionTarget } from '../../platform/retention.js'
import { cursorTime, decodeCursor, encodeCursor, etag, requireVersion, timeText } from '../../platform/http.js'
import { msg, ProblemError, problems } from '../../platform/problem.js'
import { writeAudit } from '../../platform/audit.js'
import { teamMembershipPort, visibleOwners, type DataScope, type Principal } from '../../platform/permissions.js'
import type { ReportLookup } from '../../platform/reports.js'
import type { IntegrationClientRecord } from '../../platform/integration-clients.js'
import { OutboundDeferred, type OutboundGateway } from '../../platform/outbound.js'
import type { SecretBox } from '../../platform/secret-box.js'
import { checkTargetUrl, DeliveryError, pinnedHttpsTransport, resolvePublic, systemResolver, type Resolver, type TransportRequest, type TransportResponse } from '@crm/outbound-gateway'
import { newSecret as newWebhookSecret, sign as signWebhook } from '@crm/standard-webhooks'
import { integrationClient } from '../integrations/index.js'
import { erasureNoticeDelivery, PARTICIPATE } from '../integrations/erasure.js'
import type { WebhookRecord } from '../../platform/contract.js'

// Modul webhooks (ADR-217 až ADR-219). Odběry integračních klientů, rozeslání událostí z outboxu do fronty doručení,
// doručení přes bránu odchozích volání s podpisem podle Standard Webhooks, opakování s exponenciálním odstupem, dead letter
// s přehráním přes replay-cli, automatické pozastavení a historie doručení. Obsah je tenká událost bez dat záznamu.
// Kill switch modulu zastaví doručování a operace odběrů, rozeslání čeká v inboxu (ADR-137).

type SubRow = Selectable<Database['webhooks.subscriptions']>
type DeliveryRow = Selectable<Database['webhooks.deliveries']>
type RecordType = WebhookRecord

const MANAGE = 'crm:integrations:manage'
const OWN = 'crm:webhooks:manage'

// Odebíratelné události, záznam a oprávnění ke čtení. Shodu s x-webhook-events kontraktu hlídá architektonický test.
export const WEBHOOK_EVENTS: Record<string, { version: number; record: RecordType; permission: string }> = Object.fromEntries([
  ...[
    ...['account.created', 'account.updated', 'account.archived', 'account.merged'].map((t) => [t, 'account'] as const),
    ...['contact.created', 'contact.updated', 'contact.archived', 'contact.merged'].map((t) => [t, 'contact'] as const),
    ...['lead.created', 'lead.status_changed', 'lead.converted', 'lead.merged'].map((t) => [t, 'lead'] as const),
    ...['deal.created', 'deal.stage_changed', 'deal.amount_changed', 'deal.owner_changed', 'deal.hold_changed', 'deal.close_corrected', 'deal.account_changed', 'deal.pipeline_changed', 'deal.line_items_changed'].map((t) => [t, 'deal'] as const),
    // Aktivita s rozsahem podle autora, například odpověď kontaktu pro zastavení řady v Marketingu (ADR-236).
    ['activity.created', 'activity'] as const,
  ].map(([t, r]) => [t, { version: 1, record: r as RecordType, permission: `crm:${r === 'activity' ? 'activities' : `${r}s`}:read` }]),
  // Události výmazu jen pro účastníky výmazu, bez rozsahu dat (ADR-232).
  ...['privacy.erasure_lock_acquired', 'privacy.erasure_lock_released', 'privacy.erasure_completed'].map((t) => [t, { version: 1, record: 'erasure_notice' as RecordType, permission: PARTICIPATE }]),
])

// Doba běhu jedné dávky doručení a velikost dávky. Lease doručení pokryje časový limit pokusu s rezervou.
const DELIVER_BUDGET_MS = 45_000
const BATCH = 20
// Odklad doručení pozastaveného odběru nebo pozastaveného klienta bez započítání pokusu.
const PAUSED_RECHECK_SECONDS = 300
// Odklad doručení události výmazu, kterou odběratel modulu integrations ještě nezapsal do oznámení (ADR-232).
const NOTICE_RECHECK_SECONDS = 15
const PING_TYPE = 'webhook.ping'
const USER_AGENT = 'CRM-Webhooks/1'

export type WebhooksDeps = {
  ports: PortResolver
  // Zdroje popisků záznamů z registru, podle nich se ověří rozsah dat klienta (ADR-219).
  lookups: Map<string, ReportLookup>
  secretBox: SecretBox | null
  outbound: OutboundGateway | null
  transport?: (req: TransportRequest) => Promise<TransportResponse>
  resolve?: Resolver
  random?: () => number
  now?: () => number
  metrics?: { webhookAttempt(result: string): void }
}

// Odstup dalšího pokusu (ADR-218): základ krát 2 na (pokus minus 1), nejvýš strop, s náhodnou složkou do poloviny
// odstupu, aby se pokusy mnoha doručení po výpadku příjemce nesešly ve stejné vteřině.
export function backoffSeconds(attempt: number, base: number, max: number, random: () => number = Math.random): number {
  const exp = Math.min(max, base * 2 ** Math.max(0, attempt - 1))
  return Math.max(1, Math.round(exp / 2 + random() * (exp / 2)))
}

const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null)

function toSubscription(r: SubRow, secret: string | null = null) {
  return {
    id: r.id,
    client_id: r.client_id,
    url: r.url,
    event_types: [...r.event_types].sort(),
    status: r.status,
    suspended_reason: r.suspended_reason,
    description: r.description,
    secret,
    secret_rotated_at: iso(r.secret_rotated_at),
    previous_secret_expires_at: r.previous_secret_ciphertext ? iso(r.previous_secret_expires_at) : null,
    failing_since: iso(r.failing_since),
    last_success_at: iso(r.last_success_at),
    last_failure_at: iso(r.last_failure_at),
    created_by: r.created_by,
    created_at: new Date(r.created_at).toISOString(),
    changed_at: iso(r.changed_at),
    version: r.version,
  }
}

function toDelivery(r: DeliveryRow) {
  return {
    id: r.id,
    subscription_id: r.subscription_id,
    event_id: r.event_id,
    event_type: r.event_type,
    event_version: r.event_version,
    aggregate_type: r.aggregate_type,
    aggregate_id: r.aggregate_id,
    occurred_at: new Date(r.occurred_at).toISOString(),
    ping: r.ping,
    status: r.status,
    skip_reason: r.skip_reason,
    attempts: r.attempts,
    next_attempt_at: iso(r.next_attempt_at),
    last_status_code: r.last_status_code,
    last_error_code: r.last_error_code,
    last_duration_ms: r.last_duration_ms,
    delivered_at: iso(r.delivered_at),
    created_at: new Date(r.created_at).toISOString(),
  }
}

// Přístup k odběrům (ADR-217). Integrační klient vidí jen své odběry s crm:webhooks:manage, cizí odběr je pro něj 404.
// Uživatel potřebuje crm:integrations:manage, crm:webhooks:manage samotné uživateli nestačí.
function requireAccess(ctx: RequestContext) {
  if (ctx.principal.kind === 'client') {
    if (!ctx.principal.has(OWN)) throw problems.forbidden([OWN])
    return
  }
  if (!ctx.principal.has(MANAGE)) throw problems.forbidden([MANAGE])
}

async function loadSub(ctx: RequestContext, id: string, forUpdate = false): Promise<SubRow> {
  requireAccess(ctx)
  let q = ctx.db.selectFrom('webhooks.subscriptions').selectAll().where('id', '=', id)
  if (forUpdate) q = q.forUpdate()
  const r = await q.executeTakeFirst()
  if (!r || (ctx.principal.kind === 'client' && r.client_id !== ctx.principal.id)) throw problems.notFound()
  return r
}

async function loadDelivery(ctx: RequestContext, id: string, forUpdate = false): Promise<{ d: DeliveryRow; sub: SubRow }> {
  requireAccess(ctx)
  let q = ctx.db.selectFrom('webhooks.deliveries').selectAll().where('id', '=', id)
  if (forUpdate) q = q.forUpdate()
  const d = await q.executeTakeFirst()
  if (!d) throw problems.notFound()
  return { d, sub: await loadSub(ctx, d.subscription_id) }
}

const urlError = (code: string) => problems.validation([{ field: 'url', message: msg(`api.webhooks.adresa_${code}`) }])

// Kontrola cílové adresy při založení a úpravě: statická pravidla, allowlist domén a překlad DNS jen na veřejné adresy.
async function checkUrl(ctx: RequestContext, raw: string, resolve: Resolver): Promise<string> {
  const allowed = await ctx.policies.get<string[]>('webhook_allowed_domains')
  const checked = checkTargetUrl(raw, allowed)
  if ('error' in checked) throw urlError(checked.error)
  const target = await resolvePublic(checked.url.hostname, resolve)
  if ('error' in target) throw urlError(target.error)
  return checked.url.toString()
}

// Typy událostí: jen z katalogu a jen ty, k jejichž čtení má klient oprávnění (ADR-219).
function checkEventTypes(types: string[], client: IntegrationClientRecord, assignable: string[]) {
  const unknown = types.filter((t) => !WEBHOOK_EVENTS[t])
  if (unknown.length) throw problems.validation([{ field: 'event_types', message: msg('api.webhooks.neznamy_typ_udalosti', { types: unknown }) }])
  const perms = new Set(client.permissions.filter((p) => assignable.includes(p)))
  const denied = types.filter((t) => !perms.has(WEBHOOK_EVENTS[t]!.permission))
  if (denied.length) throw problems.validation([{ field: 'event_types', message: msg('api.webhooks.typ_bez_opravneni', { types: denied }) }])
  // Události výmazu odebírá jen účastník výmazu (ADR-232).
  const notParticipant = client.erasureParticipant ? [] : types.filter((t) => WEBHOOK_EVENTS[t]!.record === 'erasure_notice')
  if (notParticipant.length) throw problems.validation([{ field: 'event_types', message: msg('api.webhooks.typ_jen_pro_ucastnika_vymazu', { types: notParticipant }) }])
}

async function audit(ctx: RequestContext, action: string, entityId: string, changedFields: string[] = []) {
  await writeAudit(ctx.db, { actorType: 'user', actorId: ctx.principal.id, action, entityType: 'webhook_subscription', entityId, changedFields, correlationId: ctx.correlationId })
}

export function createWebhooksModule(deps: WebhooksDeps): ModuleDefinition {
  const resolve = deps.resolve ?? systemResolver
  const transport = deps.transport ?? pinnedHttpsTransport({ resolve })
  const random = deps.random ?? Math.random
  const now = deps.now ?? Date.now
  const box = () => {
    if (!deps.secretBox) throw new ProblemError(503, 'connector-unavailable', msg('api.webhooks.klic_tajemstvi_chybi'))
    return deps.secretBox
  }

  // Rozeslání události do fronty doručení aktivním odběrům tohoto typu. Jedna událost jednomu odběru nejvýš jednou.
  const fanout: Handler = {
    name: 'webhooks.fanout',
    types: Object.keys(WEBHOOK_EVENTS),
    async handle(e, tools) {
      await sql`
        INSERT INTO webhooks.deliveries (id, subscription_id, event_id, event_type, event_version, aggregate_type, aggregate_id, aggregate_version, occurred_at, status, next_attempt_at)
        SELECT gen_random_uuid(), s.id, ${e.event_id}::uuid, ${e.type}, ${e.version}, ${e.aggregate_type}, ${e.aggregate_id}::uuid, ${e.aggregate_version}, ${e.occurred_at}::timestamptz, 'pending', now()
        FROM webhooks.subscriptions s
        WHERE s.status IN ('active', 'paused', 'suspended') AND ${e.type} = ANY (s.event_types)
        ON CONFLICT (subscription_id, event_id) DO NOTHING`.execute(tools.db)
    },
  }

  // Je záznam v rozsahu dat klienta? Stejný rozsah jako u čtení přes API: vůči vlastníkovi klienta podle data_scope.
  async function inScope(db: Db, client: IntegrationClientRecord, record: RecordType, id: string, today: string): Promise<boolean> {
    const lookup = deps.lookups.get(record)
    if (!lookup) return false
    const principal = { id: client.id, scope: client.dataScope as DataScope, scopeUserId: client.ownerId } as Principal
    const owners = await visibleOwners(db, principal, today, deps.ports.get(teamMembershipPort))
    const found = (await lookup.labels(db, [id], owners)).get(id)
    return !!found && !found.restricted
  }

  async function suspend(job: OwnTransactionContext, sub: SubRow, client: IntegrationClientRecord | null, reason: 'failing' | 'gone') {
    await job.transaction(async (t) => {
      const r = await t.tx
        .updateTable('webhooks.subscriptions')
        .set({ status: 'suspended', suspended_reason: reason, changed_at: new Date(), version: sql`version + 1` as never })
        .where('id', '=', sub.id)
        .where('status', '=', 'active')
        .returning(['version'])
        .executeTakeFirst()
      if (!r) return
      await t.audit('webhooks.subscription_suspended', 'webhook_subscription', sub.id, ['status'], reason)
      if (client) {
        await t.event({ type: 'webhook.subscription_suspended', aggregateType: 'webhook_subscription', aggregateId: sub.id, aggregateVersion: r.version, data: { subscription_id: sub.id, client_id: client.id, owner_id: client.ownerId, reason } })
      }
    })
  }

  // Jeden pokus o doručení. Výsledek se zapíše krátkou transakcí, síť běží mimo transakci.
  async function deliverOne(job: OwnTransactionContext, d: DeliveryRow, today: string) {
    const db = job.db
    const sub = await db.selectFrom('webhooks.subscriptions').selectAll().where('id', '=', d.subscription_id).executeTakeFirstOrThrow()
    const client = await integrationClient(db, sub.client_id)
    const finish = (set: Partial<Record<keyof DeliveryRow, unknown>>) =>
      db.updateTable('webhooks.deliveries').set({ ...set, lease_until: null } as never).where('id', '=', d.id).execute()
    if (sub.status === 'archived' || !client) return finish({ status: 'skipped', skip_reason: 'event_not_subscribed', next_attempt_at: null })
    const waiting = client.status !== 'active' || (!d.ping && sub.status !== 'active')
    if (waiting) return finish({ next_attempt_at: new Date(now() + PAUSED_RECHECK_SECONDS * 1000) })
    if (!d.ping) {
      const spec = WEBHOOK_EVENTS[d.event_type]
      if (!spec || !sub.event_types.includes(d.event_type)) return finish({ status: 'skipped', skip_reason: 'event_not_subscribed', next_attempt_at: null })
      if (!client.permissions.includes(spec.permission)) return finish({ status: 'skipped', skip_reason: 'permission_missing', next_attempt_at: null })
      if (spec.record === 'erasure_notice') {
        // Účastník dostane událost výmazu bez ohledu na rozsah dat, protože výmaz se musí propsat i do kopie záznamu, který
        // klient už nevidí. Doručení nese jen id žádosti, zahrnuté záznamy klient dočte z oznámení (ADR-232).
        if (!client.erasureParticipant || !d.aggregate_id) return finish({ status: 'skipped', skip_reason: 'permission_missing', next_attempt_at: null })
        const state = await erasureNoticeDelivery(db, d.aggregate_id, client.id, d.event_type)
        if (state === 'not_participant') return finish({ status: 'skipped', skip_reason: 'out_of_scope', next_attempt_at: null })
        if (state === 'waiting') {
          const maxAgeHours = await job.policies.get<number>('webhook_max_age_hours')
          if (now() - new Date(d.created_at).getTime() < maxAgeHours * 3_600_000) return finish({ next_attempt_at: new Date(now() + NOTICE_RECHECK_SECONDS * 1000) })
          return finish({ status: 'dead', last_error_code: 'notice_missing', next_attempt_at: null })
        }
      } else if (!d.aggregate_id || !(await inScope(db, client, spec.record, d.aggregate_id, today))) return finish({ status: 'skipped', skip_reason: 'out_of_scope', next_attempt_at: null })
    }
    const timestamp = Math.floor(now() / 1000)
    const body = JSON.stringify(
      d.ping
        ? { id: d.id, type: PING_TYPE, version: 1, timestamp: new Date(d.occurred_at).toISOString(), data: { subscription_id: sub.id } }
        : { id: d.id, type: d.event_type, version: d.event_version, timestamp: new Date(d.occurred_at).toISOString(), data: { event_id: d.event_id, record_type: WEBHOOK_EVENTS[d.event_type]?.record ?? d.aggregate_type, record_id: d.aggregate_id, record_version: d.aggregate_version } },
    )
    const started = now()
    let status: number | null = null
    let errorCode: string | null = null
    let retryAfterSeconds: number | null = null
    try {
      const allowed = await job.policies.get<string[]>('webhook_allowed_domains')
      const checked = checkTargetUrl(sub.url, allowed)
      if ('error' in checked) throw new DeliveryError(checked.error)
      const secrets = [box().open({ keyId: sub.secret_key_id, ciphertext: sub.secret_ciphertext })]
      if (sub.previous_secret_ciphertext && sub.previous_secret_key_id && sub.previous_secret_expires_at && new Date(sub.previous_secret_expires_at).getTime() > now()) {
        secrets.push(box().open({ keyId: sub.previous_secret_key_id, ciphertext: sub.previous_secret_ciphertext }))
      }
      const timeoutMs = (await job.policies.get<number>('webhook_timeout_seconds')) * 1000
      if (!deps.outbound) throw new DeliveryError('gateway_unavailable')
      const res = await deps.outbound.send({ system: 'webhook', scope: sub.id, pool: 'bulk', signal: job.signal, deadline: started + DELIVER_BUDGET_MS, timeoutMs }, () =>
        transport({
          url: checked.url,
          method: 'POST',
          timeoutMs,
          signal: job.signal,
          body,
          headers: { 'content-type': 'application/json', 'user-agent': USER_AGENT, 'webhook-id': d.id, 'webhook-timestamp': String(timestamp), 'webhook-signature': signWebhook(secrets, d.id, timestamp, body) },
        }),
      )
      status = res.status
      if (res.retryAfter && /^\d+$/.test(res.retryAfter)) retryAfterSeconds = Number(res.retryAfter)
      if (status < 200 || status >= 300) errorCode = status >= 300 && status < 400 ? 'redirect' : `http_${Math.floor(status / 100)}xx`
    } catch (e) {
      if (e instanceof OutboundDeferred) return finish({})
      if (e instanceof ProblemError) throw e
      errorCode = e instanceof DeliveryError ? e.code : 'internal'
    }
    const duration = Math.max(0, now() - started)
    const succeeded = errorCode === null
    deps.metrics?.webhookAttempt(succeeded ? 'succeeded' : errorCode!)
    const [maxAttempts, base, max, maxAgeHours, suspendHours] = await Promise.all([
      job.policies.get<number>('webhook_max_attempts'),
      job.policies.get<number>('webhook_retry_base_seconds'),
      job.policies.get<number>('webhook_retry_max_seconds'),
      job.policies.get<number>('webhook_max_age_hours'),
      job.policies.get<number>('webhook_auto_suspend_hours'),
    ])
    const attempts = d.attempts + 1
    const gone = status === 410
    const tooOld = now() - new Date(d.created_at).getTime() >= maxAgeHours * 3_600_000
    const dead = !succeeded && (gone || attempts >= maxAttempts || tooOld)
    const wait = Math.max(backoffSeconds(attempts, base, max, random), retryAfterSeconds ?? 0)
    let suspendFor: 'failing' | 'gone' | null = null
    await job.transaction(async (t) => {
      const n = await t.tx.selectFrom('webhooks.attempts').select(sql<number>`coalesce(max(attempt), 0)`.as('n')).where('delivery_id', '=', d.id).executeTakeFirstOrThrow()
      await t.tx.insertInto('webhooks.attempts').values({ delivery_id: d.id, attempt: Number(n.n) + 1, started_at: new Date(started), duration_ms: duration, status_code: status, error_code: errorCode, outcome: succeeded ? 'succeeded' : 'failed' }).execute()
      await t.tx
        .updateTable('webhooks.deliveries')
        .set({
          status: succeeded ? 'succeeded' : dead ? 'dead' : 'retrying',
          attempts,
          last_status_code: status,
          last_error_code: errorCode,
          last_duration_ms: duration,
          delivered_at: succeeded ? new Date() : null,
          next_attempt_at: succeeded || dead ? null : new Date(now() + wait * 1000),
          lease_until: null,
        })
        .where('id', '=', d.id)
        .execute()
      // Stav odběru: úspěch ukončí selhávání, selhání ho začne nebo prodlouží. Ping stav odběru nemění.
      if (d.ping) return
      const s = await t.tx
        .updateTable('webhooks.subscriptions')
        .set(succeeded ? { last_success_at: new Date(), failing_since: null } : { last_failure_at: new Date(), failing_since: sql`coalesce(failing_since, now())` as never })
        .where('id', '=', sub.id)
        .returning(['failing_since', 'status'])
        .executeTakeFirstOrThrow()
      if (s.status !== 'active') return
      if (gone) suspendFor = 'gone'
      else if (!succeeded && s.failing_since && now() - new Date(s.failing_since).getTime() >= suspendHours * 3_600_000) suspendFor = 'failing'
    })
    if (suspendFor) await suspend(job, sub, client, suspendFor)
  }

  const deliverJob: OwnTransactionJob = {
    name: 'webhooks.deliver',
    intervalSeconds: 5,
    transactions: 'own',
    leaseSeconds: 120,
    async run(job) {
      const started = now()
      let done = 0
      const today = await job.policies.today()
      while (now() - started < DELIVER_BUDGET_MS && !job.signal.aborted) {
        const timeout = await job.policies.get<number>('webhook_timeout_seconds')
        const batch = await job.transaction(async (t) => {
          const rows = await sql<DeliveryRow>`
            SELECT * FROM webhooks.deliveries
            WHERE status IN ('pending', 'retrying') AND next_attempt_at <= now() AND (lease_until IS NULL OR lease_until < now())
            ORDER BY next_attempt_at LIMIT ${BATCH} FOR UPDATE SKIP LOCKED`.execute(t.tx)
          if (rows.rows.length) {
            await t.tx
              .updateTable('webhooks.deliveries')
              .set({ lease_until: sql`now() + make_interval(secs => ${timeout + 60})` as never })
              .where('id', 'in', rows.rows.map((r) => r.id))
              .execute()
          }
          return rows.rows
        })
        if (!batch.length) break
        for (const d of batch) {
          await deliverOne(job, d, today)
          done += 1
        }
      }
      return done
    },
  }

  // Úklid vypršených předchozích tajemství. Historii doručení podle webhook_delivery_retention_days maže úloha
  // platform.housekeeping po dávkách (ADR-326).
  const cleanupJob: Job = {
    name: 'webhooks.cleanup',
    intervalSeconds: 3600,
    async run(job) {
      const r = await job.tx
        .updateTable('webhooks.subscriptions')
        .set({ previous_secret_key_id: null, previous_secret_ciphertext: null, previous_secret_expires_at: null })
        .where('previous_secret_expires_at', '<', new Date(now()))
        .executeTakeFirst()
      return Number(r.numUpdatedRows)
    },
  }

  // Historie doručení v konečném stavu (doručeno, přeskočeno, uzavřeno) po lhůtě politiky. Dead letter zůstává do přehrání
  // nebo uzavření stejně jako u inboxu (ADR-135), čekající a opakovaná doručení také. Pokusy smaže cizí klíč s kaskádou.
  const deliveryRetention: RetentionTarget = {
    table: 'webhooks.deliveries',
    periodSeconds: async (policies) => (await policies.get<number>('webhook_delivery_retention_days')) * 86_400,
    async oldest(db) {
      const r = await sql<{ at: Date | null }>`SELECT created_at AS at FROM webhooks.deliveries WHERE status IN ('succeeded', 'skipped', 'closed') ORDER BY created_at LIMIT 1`.execute(db)
      return r.rows[0]?.at ?? null
    },
    deleteBatch: (tx, cutoff, limit) =>
      deletePicked(
        tx,
        'webhooks.deliveries',
        sql`SELECT id FROM webhooks.deliveries WHERE status IN ('succeeded', 'skipped', 'closed') AND created_at < ${cutoff}
          ORDER BY created_at LIMIT ${limit} FOR UPDATE SKIP LOCKED`,
        sql`t.id = picked.id`,
      ),
  }

  // Přešifrování tajemství aktivním klíčem po rotaci klíče ve správci klíčů (ADR-30). Starý klíč jde odebrat, až
  // úloha nic nenajde (docs/provoz/integrace.md).
  const reencryptJob: Job = {
    name: 'webhooks.reencrypt',
    intervalSeconds: 3600,
    async run(job) {
      const b = deps.secretBox
      if (!b) return 0
      const rows = await job.tx
        .selectFrom('webhooks.subscriptions')
        .selectAll()
        .where((eb) => eb.or([eb('secret_key_id', '<>', b.activeKeyId), eb.and([eb('previous_secret_key_id', 'is not', null), eb('previous_secret_key_id', '<>', b.activeKeyId)])]))
        .limit(200)
        .forUpdate()
        .execute()
      for (const r of rows) {
        const current = b.seal(b.open({ keyId: r.secret_key_id, ciphertext: r.secret_ciphertext }))
        const previous = r.previous_secret_key_id && r.previous_secret_ciphertext ? b.seal(b.open({ keyId: r.previous_secret_key_id, ciphertext: r.previous_secret_ciphertext })) : null
        await job.tx
          .updateTable('webhooks.subscriptions')
          .set({ secret_key_id: current.keyId, secret_ciphertext: current.ciphertext, ...(previous ? { previous_secret_key_id: previous.keyId, previous_secret_ciphertext: previous.ciphertext } : {}) })
          .where('id', '=', r.id)
          .execute()
      }
      return rows.length
    },
  }

  const gauges: Gauge[] = [
    {
      name: 'crm_webhook_deliveries_dead',
      help: 'Doručení webhooků v dead letter, přehrávají se nástrojem replay-cli',
      read: async (db) => Number((await db.selectFrom('webhooks.deliveries').select(sql<string>`count(*)`.as('n')).where('status', '=', 'dead').executeTakeFirstOrThrow()).n),
    },
    {
      name: 'crm_webhook_subscriptions_suspended',
      help: 'Automaticky pozastavené odběry webhooků',
      read: async (db) => Number((await db.selectFrom('webhooks.subscriptions').select(sql<string>`count(*)`.as('n')).where('status', '=', 'suspended').executeTakeFirstOrThrow()).n),
    },
    {
      name: 'crm_webhook_deliveries_pending',
      help: 'Doručení webhooků čekající na první pokus nebo opakování',
      read: async (db) => Number((await db.selectFrom('webhooks.deliveries').select(sql<string>`count(*)`.as('n')).where('status', 'in', ['pending', 'retrying']).executeTakeFirstOrThrow()).n),
    },
  ]

  return {
    id: 'webhooks',
    category: 'extension',
    dependsOn: ['platform', 'integrations'],
    migrations: 'webhooks',
    personalData: false,
    erasurePhase: null,
    eventHandlers: [fanout],
    jobs: [deliverJob, cleanupJob, reencryptJob],
    retention: [deliveryRetention],
    gauges,
    // Adresa může nést tajný token příjemce v cestě, tajemství je šifrované. V kopii pro sandbox se obojí nahradí
    // neprůhlednou hodnotou a fronta doručení se vyprázdní (ADR-213).
    anonymization: {
      personal: {
        'webhooks.subscriptions.url': 'opaque',
        'webhooks.subscriptions.secret_ciphertext': 'opaque',
        'webhooks.subscriptions.previous_secret_ciphertext': 'opaque',
      },
      safe: [
        'webhooks.subscriptions.event_types',
        'webhooks.subscriptions.status',
        'webhooks.subscriptions.suspended_reason',
        'webhooks.subscriptions.description',
        'webhooks.subscriptions.secret_key_id',
        'webhooks.subscriptions.previous_secret_key_id',
      ],
      truncate: ['webhooks.attempts', 'webhooks.deliveries'],
    },
    replays: {
      createWebhookSubscription: replayById('getWebhookSubscription'),
      rotateWebhookSecret: replayById('getWebhookSubscription'),
      pingWebhookSubscription: replayById('getWebhookDelivery'),
      retryWebhookDelivery: replayById('getWebhookDelivery'),
    },
    operations: {
      async listWebhookEventTypes() {
        return { status: 200, body: { items: Object.entries(WEBHOOK_EVENTS).map(([type, e]) => ({ type, version: e.version, record_type: e.record, permission: e.permission })) } }
      },

      async listWebhookSubscriptions(ctx) {
        requireAccess(ctx)
        let q = ctx.db.selectFrom('webhooks.subscriptions').selectAll()
        if (ctx.principal.kind === 'client') q = q.where('client_id', '=', ctx.principal.id)
        else if (ctx.query.client_id) q = q.where('client_id', '=', ctx.query.client_id)
        if (ctx.query.status) q = q.where('status', '=', ctx.query.status)
        const rows = await q.orderBy('created_at').orderBy('id').execute()
        return { status: 200, body: { items: rows.map((r) => toSubscription(r)) } }
      },

      async getWebhookSubscription(ctx) {
        const r = await loadSub(ctx, ctx.params.id)
        return { status: 200, body: toSubscription(r), headers: { ETag: etag(r.version) } }
      },

      async createWebhookSubscription(ctx) {
        requireAccess(ctx)
        const b = ctx.body
        const tx = ctx.db as Tx
        let client: IntegrationClientRecord | null
        if (ctx.principal.kind === 'client') {
          if (b.client_id !== undefined && b.client_id !== ctx.principal.id) throw problems.validation([{ field: 'client_id', message: msg('api.webhooks.klient_jen_sobe') }])
          client = ctx.principal.integrationClient ?? null
        } else {
          if (!b.client_id) throw problems.validation([{ field: 'client_id', message: msg('api.webhooks.klient_povinny') }])
          client = await integrationClient(tx, b.client_id)
          if (!client) throw problems.validation([{ field: 'client_id', message: msg('api.webhooks.klient_neexistuje') }])
        }
        if (!client) throw problems.notFound()
        checkEventTypes(b.event_types, client, ctx.integrationPermissions)
        const url = await checkUrl(ctx, b.url, resolve)
        const limit = await ctx.policies.get<number>('webhook_subscriptions_max_per_client')
        const count = await tx.selectFrom('webhooks.subscriptions').select(sql<string>`count(*)`.as('n')).where('client_id', '=', client.id).where('status', '<>', 'archived').executeTakeFirstOrThrow()
        if (Number(count.n) >= limit) throw new ProblemError(409, 'conflict', msg('api.webhooks.prilis_mnoho_odberu', { limit }))
        const secret = newWebhookSecret()
        const sealed = box().seal(secret)
        const row = await tx
          .insertInto('webhooks.subscriptions')
          .values({ id: randomUUID(), client_id: client.id, url, event_types: [...new Set<string>(b.event_types)].sort(), status: 'active', suspended_reason: null, description: b.description ?? null, secret_key_id: sealed.keyId, secret_ciphertext: sealed.ciphertext, previous_secret_key_id: null, previous_secret_ciphertext: null, previous_secret_expires_at: null, secret_rotated_at: null, failing_since: null, last_success_at: null, last_failure_at: null, created_by: ctx.principal.id, changed_at: null })
          .returningAll()
          .executeTakeFirstOrThrow()
        await audit(ctx, 'webhooks.subscription_created', row.id, ['url', 'event_types', 'status'])
        return { status: 201, body: toSubscription(row, secret), headers: { ETag: etag(row.version) } }
      },

      async updateWebhookSubscription(ctx) {
        const tx = ctx.db as Tx
        const r = await loadSub(ctx, ctx.params.id, true)
        requireVersion(ctx.ifMatch, r.version)
        if (r.status === 'archived') throw new ProblemError(409, 'conflict', msg('api.webhooks.odber_archivovan'))
        const b = ctx.body
        const changes: Record<string, unknown> = {}
        if (b.url !== undefined && b.url !== r.url) changes.url = await checkUrl(ctx, b.url, resolve)
        if (b.event_types !== undefined) {
          const client = await integrationClient(tx, r.client_id)
          if (!client) throw problems.notFound()
          checkEventTypes(b.event_types, client, ctx.integrationPermissions)
          const next = [...new Set<string>(b.event_types)].sort()
          if (next.join() !== [...r.event_types].sort().join()) changes.event_types = next
        }
        if (b.description !== undefined && b.description !== r.description) changes.description = b.description
        if (b.status !== undefined && b.status !== r.status) {
          changes.status = b.status
          if (b.status === 'active') Object.assign(changes, { suspended_reason: null, failing_since: null })
        }
        if (!Object.keys(changes).length) return { status: 200, body: toSubscription(r), headers: { ETag: etag(r.version) } }
        const row = await tx
          .updateTable('webhooks.subscriptions')
          .set({ ...changes, changed_at: new Date(), version: r.version + 1 })
          .where('id', '=', r.id)
          .returningAll()
          .executeTakeFirstOrThrow()
        await audit(ctx, changes.status === 'archived' ? 'webhooks.subscription_archived' : 'webhooks.subscription_updated', r.id, Object.keys(changes).sort())
        return { status: 200, body: toSubscription(row), headers: { ETag: etag(row.version) } }
      },

      // Rotace: nové tajemství je hlavní, předchozí platí do konce přechodné doby a doručení nese oba podpisy.
      async rotateWebhookSecret(ctx) {
        const tx = ctx.db as Tx
        const r = await loadSub(ctx, ctx.params.id, true)
        requireVersion(ctx.ifMatch, r.version)
        if (r.status === 'archived') throw new ProblemError(409, 'conflict', msg('api.webhooks.odber_archivovan'))
        const hours = await ctx.policies.get<number>('webhook_rotation_overlap_hours')
        const secret = newWebhookSecret()
        const sealed = box().seal(secret)
        const row = await tx
          .updateTable('webhooks.subscriptions')
          .set({
            secret_key_id: sealed.keyId,
            secret_ciphertext: sealed.ciphertext,
            previous_secret_key_id: r.secret_key_id,
            previous_secret_ciphertext: r.secret_ciphertext,
            previous_secret_expires_at: new Date(now() + hours * 3_600_000),
            secret_rotated_at: new Date(),
            changed_at: new Date(),
            version: r.version + 1,
          })
          .where('id', '=', r.id)
          .returningAll()
          .executeTakeFirstOrThrow()
        await audit(ctx, 'webhooks.secret_rotated', r.id, ['secret'])
        return { status: 200, body: toSubscription(row, secret), headers: { ETag: etag(row.version) } }
      },

      async pingWebhookSubscription(ctx) {
        const tx = ctx.db as Tx
        const r = await loadSub(ctx, ctx.params.id)
        if (r.status === 'archived') throw new ProblemError(409, 'conflict', msg('api.webhooks.odber_archivovan'))
        const row = await tx
          .insertInto('webhooks.deliveries')
          .values({ id: randomUUID(), subscription_id: r.id, event_id: null, event_type: PING_TYPE, event_version: 1, aggregate_type: null, aggregate_id: null, aggregate_version: null, occurred_at: new Date(), ping: true, status: 'pending', skip_reason: null, next_attempt_at: new Date(), lease_until: null, last_status_code: null, last_error_code: null, last_duration_ms: null, delivered_at: null })
          .returningAll()
          .executeTakeFirstOrThrow()
        await audit(ctx, 'webhooks.ping_requested', r.id)
        return { status: 202, body: toDelivery(row) }
      },

      async listWebhookDeliveries(ctx) {
        const r = await loadSub(ctx, ctx.params.id)
        const limit: number = ctx.query.limit
        let q = ctx.db.selectFrom('webhooks.deliveries').selectAll().select(timeText('created_at')).where('subscription_id', '=', r.id)
        if (ctx.query.status) q = q.where('status', '=', ctx.query.status)
        const cursor = decodeCursor(ctx.query.cursor)
        if (cursor) {
          const t = cursorTime(cursor.t)
          q = q.where((eb) => eb.or([eb('created_at', '<', t), eb.and([eb('created_at', '=', t), eb('id', '<', cursor.id)])]))
        }
        const rows = await q.orderBy('created_at', 'desc').orderBy('id', 'desc').limit(limit + 1).execute()
        const page = rows.slice(0, limit)
        const last = page[page.length - 1]
        return { status: 200, body: { items: page.map(toDelivery), next_cursor: rows.length > limit && last ? encodeCursor({ t: last.cursor_t, id: last.id }) : null } }
      },

      async getWebhookDelivery(ctx) {
        const { d } = await loadDelivery(ctx, ctx.params.id)
        const attempts = await ctx.db.selectFrom('webhooks.attempts').selectAll().where('delivery_id', '=', d.id).orderBy('attempt').execute()
        return {
          status: 200,
          body: {
            ...toDelivery(d),
            attempt_log: attempts.map((a) => ({ attempt: a.attempt, started_at: new Date(a.started_at).toISOString(), duration_ms: a.duration_ms, status_code: a.status_code, error_code: a.error_code, outcome: a.outcome })),
          },
        }
      },

      // Ruční opakování jednoho doručení dead nebo succeeded s novým počtem pokusů a auditem (ADR-218).
      async retryWebhookDelivery(ctx) {
        const tx = ctx.db as Tx
        const { d, sub } = await loadDelivery(ctx, ctx.params.id, true)
        if (sub.status === 'archived' || !['dead', 'succeeded'].includes(d.status)) throw new ProblemError(409, 'conflict', msg('api.webhooks.doruceni_nejde_opakovat'))
        const row = await tx
          .updateTable('webhooks.deliveries')
          .set({ status: 'pending', attempts: 0, next_attempt_at: new Date(), lease_until: null, delivered_at: null, skip_reason: null })
          .where('id', '=', d.id)
          .returningAll()
          .executeTakeFirstOrThrow()
        await writeAudit(tx, { actorType: 'user', actorId: ctx.principal.id, action: 'webhooks.delivery_retried', entityType: 'webhook_delivery', entityId: d.id, changedFields: ['status'], correlationId: ctx.correlationId })
        return { status: 202, body: toDelivery(row) }
      },
    },
  }
}

// ---------- dead letter pro replay-cli (ADR-135, ADR-158, ADR-218) ----------

export type WebhookDeadSelection = { deliveryIds: string[] } | { subscriptionId: string; all: true }

export async function listDeadDeliveries(db: Db, subscriptionId?: string, limit = 1000) {
  let q = db.selectFrom('webhooks.deliveries').select(['id', 'subscription_id', 'event_type', 'event_version', 'attempts', 'last_status_code', 'last_error_code', 'created_at']).where('status', '=', 'dead')
  if (subscriptionId) q = q.where('subscription_id', '=', subscriptionId)
  const rows = await q.orderBy('created_at').orderBy('id').limit(limit).execute()
  return rows.map((r) => ({ delivery_id: r.id, subscription_id: r.subscription_id, event_type: r.event_type, event_version: r.event_version, attempts: r.attempts, last_status_code: r.last_status_code, last_error_code: r.last_error_code, created_at: new Date(r.created_at).toISOString() }))
}

// Přehrání vrátí doručení dead do pending s novým počtem pokusů, uzavření je přesune do closed. Obojí v jedné transakci
// s auditem za každé doručení s důvodem operátora. Doručení archivovaného odběru přehrát nejde (rejected).
export async function changeDeadDeliveries(db: Db, command: 'replay' | 'close', selection: WebhookDeadSelection, actor: { actorId: string; reason: string; correlationId: string }) {
  return db.transaction().execute(async (tx) => {
    let q = tx.selectFrom('webhooks.deliveries as d').innerJoin('webhooks.subscriptions as s', 's.id', 'd.subscription_id').select(['d.id', 's.status as sub_status']).where('d.status', '=', 'dead')
    q = 'all' in selection ? q.where('d.subscription_id', '=', selection.subscriptionId) : q.where('d.id', 'in', selection.deliveryIds.length ? selection.deliveryIds : ['00000000-0000-0000-0000-000000000000'])
    const rows = await q.forUpdate().execute()
    const found = new Set(rows.map((r) => r.id))
    const rejected = [...('all' in selection ? [] : selection.deliveryIds.filter((id) => !found.has(id))), ...(command === 'replay' ? rows.filter((r) => r.sub_status === 'archived').map((r) => r.id) : [])]
    const ids = rows.filter((r) => !(command === 'replay' && r.sub_status === 'archived')).map((r) => r.id)
    if (ids.length) {
      await tx
        .updateTable('webhooks.deliveries')
        .set(command === 'replay' ? { status: 'pending', attempts: 0, next_attempt_at: new Date(), lease_until: null } : { status: 'closed', next_attempt_at: null })
        .where('id', 'in', ids)
        .execute()
      for (const id of ids) {
        await writeAudit(tx, { actorType: 'user', actorId: actor.actorId, action: command === 'replay' ? 'webhooks.dead_letter_replayed' : 'webhooks.dead_letter_closed', entityType: 'webhook_delivery', entityId: id, changedFields: ['status'], reason: actor.reason, correlationId: actor.correlationId })
      }
    }
    return { [command === 'replay' ? 'replayed' : 'closed']: ids, rejected }
  })
}

