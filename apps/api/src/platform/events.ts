import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'
import { sql, type Selectable } from 'kysely'
import type { Database, Db, Tx } from './db.js'
import type { PolicyReader } from './policies.js'
import type { Principal } from './permissions.js'
import type { User } from './auth.js'
import type { FeatureReader } from './features.js'
import { inboxError, logError } from './errors.js'
import { actorTypeOf } from './integration-clients.js'
import { SpanKind } from '@opentelemetry/api'
import { currentTraceparent, linkFromTraceparent, withSpan } from './tracing.js'

export type Actor = { type: 'user' | 'system' | 'integration' | 'client'; id: string | null }

export type EventInput = {
  type: string
  version?: number
  aggregateType: string
  aggregateId: string
  aggregateVersion: number
  actor: Actor
  correlationId: string
  causationId?: string | null
  data: Record<string, unknown>
}

export type EventEnvelope = {
  event_id: string
  type: string
  version: number
  occurred_at: string
  producer: string
  aggregate_type: string
  aggregate_id: string
  aggregate_version: number
  correlation_id: string
  causation_id: string | null
  actor: Actor
  data: Record<string, unknown>
}

// Validace událostí proti katalogu docs/events (ADR-61). Zapíná se ve vývoji a v testech.
export class EventSchemas {
  private readonly validators = new Map<string, ValidateFunction>()

  constructor(dir: string) {
    const ajv = new Ajv2020({ strict: false, allErrors: true })
    addFormats.default(ajv)
    const schemas = readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => [f, JSON.parse(readFileSync(join(dir, f), 'utf8'))] as const)
    for (const [, s] of schemas) ajv.addSchema(s)
    for (const [f, s] of schemas) {
      const m = /^(.+)\.v(\d+)\.json$/.exec(f)
      if (m && s.examples) this.validators.set(`${m[1]}@${m[2]}`, ajv.getSchema(s.$id)!)
    }
  }

  validate(event: EventEnvelope) {
    const label = `${event.type} v${event.version}`
    const v = this.validators.get(`${event.type}@${event.version}`)
    if (!v) throw new Error(`Událost ${label} není v katalogu`)
    if (!v(event)) throw new Error(`Událost ${label} neodpovídá schématu: ${JSON.stringify(v.errors)}`)
  }
}

export class EventWriter {
  constructor(
    private readonly producer: string,
    private readonly schemas: EventSchemas | null,
  ) {}

  // Zápis do outboxu ve stejné transakci jako změna agregátu (ADR-36).
  async write(tx: Tx, input: EventInput): Promise<EventEnvelope> {
    const event: EventEnvelope = {
      event_id: randomUUID(),
      type: input.type,
      version: input.version ?? 1,
      occurred_at: new Date().toISOString(),
      producer: this.producer,
      aggregate_type: input.aggregateType,
      aggregate_id: input.aggregateId,
      aggregate_version: input.aggregateVersion,
      correlation_id: input.correlationId,
      causation_id: input.causationId ?? null,
      // Aktér uživatel s id integračního klienta požadavku je aktér client (ADR-214).
      actor: { ...input.actor, type: actorTypeOf(input.actor.type, input.actor.id) },
      data: input.data,
    }
    this.schemas?.validate(event)
    await tx
      .insertInto('platform.outbox')
      .values({
        ...event,
        actor: JSON.stringify(event.actor),
        data: JSON.stringify(event.data),
        published_at: null,
        lease_until: null,
        traceparent: currentTraceparent(),
      })
      .execute()
    return event
  }
}

// Odběratel události. Zpracování je idempotentní díky záznamu v inboxu (ADR-36).
// Držitelé oprávnění pro odběratele, kteří podle nich určují příjemce (ADR-122). Oprávnění role a uživatele
// podle rolí z posledního přihlášení potřebuje odběratel, který přeřazuje kroky neaktivního uživatele (ADR-150).
// Implementuje je PermissionService.
export type PermissionHolders = {
  usersWith(permission: string): Promise<string[]>
  roleHas(role: string, permission: string): Promise<boolean>
  principal(user: User): Promise<Principal>
}
export const noHolders: PermissionHolders = {
  usersWith: async () => [],
  roleHas: async () => false,
  principal: async (user) => ({ ...user, permissions: new Set(), scope: 'own', has: () => false }),
}
export type HandlerTools = { db: Db; events: EventWriter; policies: PolicyReader; holders: PermissionHolders; features: FeatureReader }
// always: odběratel běží i u vypnutého modulu, jen pro účast na výmazu, který se musí propsat vždy (ADR-83, ADR-232).
export type Handler = { name: string; types: string[]; always?: boolean; handle(event: EventEnvelope, tools: HandlerTools): Promise<void> }

// Odběratel přiřazený modulu registru (ADR-137). Relay ho nevolá, když je modul vypnutý, kromě odběratelů
// s příznakem always, kterými jsou účastníci výmazu (ADR-83). Sestavuje ho eventHandlersOf z registru.
export type ModuleHandler = Handler & { module: string; always?: boolean }

// Kód v inboxu u odběratele vypnutého modulu. Kód, ne text, stejně jako ostatní chyby bez osobních údajů (ADR-142).
export const MODULE_DISABLED = 'module_disabled'

// Log relay pro chyby odběratelů. V podu je to logger aplikace (app.log).
export type RelayLog = { error(obj: Record<string, unknown>, msg: string): void }

export type RelayOptions = {
  batch: number
  leaseSeconds: number
  intervalMs: number
  maxAttempts: number
  // Pevný odstup dalšího pokusu u události, která čeká jen na vypnutý modul. Pokusy se nezvyšují (ADR-137).
  disabledRetrySeconds?: number
}

// Rozesílání z outboxu s leasem přes SKIP LOCKED. Každý odběratel má záznam v inboxu,
// takže opakované doručení přeskočí. Po maxAttempts neúspěších je položka dead a čeká na replay nástrojem replay-cli,
// který ji vrátí do failed a u doručené události omezí nové doručení na zvolené odběratele (ADR-135). Položku, kterou
// nejde přehrát, replay-cli uzavře do stavu closed (ADR-158).
// Odběratel vypnutého modulu čeká ve stavu failed s kódem module_disabled bez započítání pokusů a do dead
// se kvůli vypnutí nikdy nedostane. Po zapnutí se zpracuje při nejbližším pokusu v pořadí outboxu (ADR-137).
export class OutboxRelay {
  private timer: NodeJS.Timeout | null = null
  private running = false

  constructor(
    private readonly db: Db,
    private readonly handlers: ModuleHandler[],
    private readonly events: EventWriter,
    private readonly policies: PolicyReader,
    private readonly features: FeatureReader,
    private readonly log: RelayLog,
    private readonly holders: PermissionHolders = noHolders,
    private readonly opts: RelayOptions = { batch: 100, leaseSeconds: 30, intervalMs: 1000, maxAttempts: 5 },
  ) {}

  start(onError: (e: unknown) => void) {
    this.timer = setInterval(() => {
      if (this.running) return
      this.running = true
      this.tick().catch(onError).finally(() => (this.running = false))
    }, this.opts.intervalMs)
  }

  async stop() {
    if (this.timer) clearInterval(this.timer)
    while (this.running) await new Promise((r) => setTimeout(r, 20))
  }

  async tick(): Promise<number> {
    const leased = await this.db.transaction().execute(async (tx) => {
      const rows = await sql<{ event_id: string }>`
        SELECT event_id FROM platform.outbox
        WHERE published_at IS NULL AND (lease_until IS NULL OR lease_until < now())
        ORDER BY occurred_at LIMIT ${this.opts.batch} FOR UPDATE SKIP LOCKED`.execute(tx)
      const ids = rows.rows.map((r) => r.event_id)
      if (ids.length) {
        await tx
          .updateTable('platform.outbox')
          .set({ lease_until: sql`now() + make_interval(secs => ${this.opts.leaseSeconds})` as never })
          .where('event_id', 'in', ids)
          .execute()
      }
      return ids
    })
    for (const id of leased) await this.deliver(id)
    return leased.length
  }

  // Každé doručení je samostatná stopa s odkazem na span, který událost zapsal. Odběratel má vlastní span pod ní.
  private async deliver(eventId: string) {
    const row = await this.db.selectFrom('platform.outbox').selectAll().where('event_id', '=', eventId).executeTakeFirstOrThrow()
    await withSpan(
      `process ${row.type}`,
      {
        kind: SpanKind.CONSUMER,
        root: true,
        links: linkFromTraceparent(row.traceparent),
        attributes: {
          'messaging.system': 'crm.outbox',
          'messaging.operation.type': 'process',
          'messaging.operation.name': 'process',
          'messaging.destination.name': row.type,
          'messaging.message.id': row.event_id,
          'crm.correlation_id': row.correlation_id,
        },
      },
      () => this.deliverRow(eventId, row),
    )
  }

  private async deliverRow(eventId: string, row: Selectable<Database['platform.outbox']>) {
    const event: EventEnvelope = {
      event_id: row.event_id,
      type: row.type,
      version: row.version,
      occurred_at: new Date(row.occurred_at).toISOString(),
      producer: row.producer,
      aggregate_type: row.aggregate_type,
      aggregate_id: row.aggregate_id,
      aggregate_version: row.aggregate_version,
      correlation_id: row.correlation_id,
      causation_id: row.causation_id,
      actor: row.actor as Actor,
      data: row.data as Record<string, unknown>,
    }
    // Přehraná událost jde jen odběratelům z redelivery_handlers. Záznamy processed ostatních odběratelů mohl úklid
    // po 30 dnech smazat a odběratel přidaný po vzniku události ji nikdy nedostal, proto se jim znovu neposílá (ADR-135).
    const redelivery = row.redelivery_handlers
    const targets = this.handlers.filter((h) => h.types.includes(event.type) && (!redelivery || redelivery.includes(h.name)))
    let pending = false
    let deferred = false
    // Odběratelé, kteří jsou nebo právě skončili ve stavu dead. Replay je mohl během doručování vrátit do failed.
    const dead: string[] = []
    for (const h of targets) {
      const state = await this.db
        .selectFrom('platform.inbox')
        .select(['status', 'attempts'])
        .where('handler', '=', h.name)
        .where('event_id', '=', eventId)
        .executeTakeFirst()
      // Uzavřená položka dead letter je konečná, relay ji nevolá (ADR-158).
      if (state?.status === 'processed' || state?.status === 'closed') continue
      if (state?.status === 'dead') {
        dead.push(h.name)
        continue
      }
      if (!h.always && !(await this.features.moduleEnabled(h.module))) {
        await this.recordInbox(h.name, eventId, 'failed', MODULE_DISABLED, false)
        deferred = true
        continue
      }
      try {
        await withSpan(`handle ${h.name}`, { attributes: { 'crm.event.handler': h.name, 'messaging.destination.name': event.type } }, () =>
          h.handle(event, { db: this.db, events: this.events, policies: this.policies, holders: this.holders, features: this.features }),
        )
        await this.recordInbox(h.name, eventId, 'processed', null)
      } catch (e) {
        const attempts = (state?.attempts ?? 0) + 1
        const exhausted = attempts >= this.opts.maxAttempts
        // Do inboxu jen typ, kód a id pokusu, text výjimky může nést osobní údaje. Podrobnosti jsou v logu pod stejným
        // id pokusu, takže položku inboxu jde v logu dohledat (ADR-142).
        const attemptId = randomUUID()
        this.log.error(
          { error: logError(e), handler: h.name, event_id: eventId, correlation_id: event.correlation_id, attempt_id: attemptId, attempt: attempts, dead: exhausted },
          'odběratel události selhal',
        )
        await this.recordInbox(h.name, eventId, exhausted ? 'dead' : 'failed', inboxError(e, attemptId))
        if (exhausted) dead.push(h.name)
        else pending = true
      }
    }
    // Výsledek se zapíše pod zámkem řádku outboxu, který drží i replay-cli. Stav dead letter se po zámku čte znovu,
    // takže položka přehraná během doručování se nepovažuje za vyřízenou a událost se nezapíše jako doručená (ADR-135).
    await this.db.transaction().execute(async (tx) => {
      await sql`SELECT 1 FROM platform.outbox WHERE event_id = ${eventId} FOR UPDATE`.execute(tx)
      const replayed = dead.length
        ? await tx.selectFrom('platform.inbox').select('handler').where('event_id', '=', eventId).where('handler', 'in', dead).where('status', '=', 'failed').execute()
        : []
      await tx
        .updateTable('platform.outbox')
        .set(
          pending
            ? {
                // Další pokus s rostoucím odstupem.
                lease_until: sql`now() + make_interval(secs => 5 * (attempts + 1))` as never,
                attempts: sql`attempts + 1` as never,
              }
            : replayed.length
              ? // Přehraná položka se zpracuje při nejbližším běhu relay.
                { lease_until: null }
              : deferred
                ? // Čeká jen na vypnutý modul: pevný odstup a bez zvýšení pokusů, aby se odstup po dobu vypnutí nenafukoval.
                  { lease_until: sql`now() + make_interval(secs => ${this.opts.disabledRetrySeconds ?? 60})` as never }
                : { published_at: new Date(), lease_until: null, redelivery_handlers: null },
        )
        .where('event_id', '=', eventId)
        .execute()
    })
  }

  // counted false zapíše stav bez započítání pokusu, například u vypnutého modulu.
  private async recordInbox(handler: string, eventId: string, status: string, error: string | null, counted = true) {
    const step = counted ? 1 : 0
    await this.db
      .insertInto('platform.inbox')
      .values({ handler, event_id: eventId, status, attempts: step, last_error: error, processed_at: status === 'processed' ? new Date() : null })
      .onConflict((oc) =>
        oc.columns(['handler', 'event_id']).doUpdateSet({
          status,
          attempts: sql`platform.inbox.attempts + ${step}` as never,
          last_error: error,
          processed_at: status === 'processed' ? new Date() : null,
        }),
      )
      .execute()
  }
}

// Podmínka pro úklid tabulek modulu: k záznamu existuje událost, kterou některý handler odložil do dead letter (ADR-135).
// Takový záznam zůstává pro replay. Modul tak nepotřebuje číst tabulky platform.outbox a platform.inbox.
export function hasDeadLetterEvent(aggregateType: string, aggregateId: ReturnType<typeof sql.ref>) {
  return sql<boolean>`EXISTS (
    SELECT 1 FROM platform.outbox o JOIN platform.inbox i ON i.event_id = o.event_id
    WHERE o.aggregate_type = ${aggregateType} AND o.aggregate_id = ${aggregateId} AND i.status = 'dead')`
}
