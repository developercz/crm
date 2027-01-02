import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { implement, type Gauge, type ModuleDefinition } from '../../platform/modules.js'
import { deletePicked, type RetentionTarget } from '../../platform/retention.js'
import type { Db } from '../../platform/db.js'
import { hasDeadLetterEvent } from '../../platform/events.js'
import { inboundStorePort, pickPaths, type InboundSource, type InboundStore } from '../../platform/inbound.js'

// Rámec příchozích webhooků (ADR-141). Modul dodává registr ověřovačů, uložení do inboxu příchozích událostí a úklid.
// Konkrétní konektory (DocuSign, Graph, e-shop, telefonie) ověřovač nahradí svým a zdroj se zapne v konfiguraci prostředí.

const ABSENT = { extract: {}, senderEventId: null }

// Výtahy povolených polí podle zdroje bez osobních údajů (ADR-142). clientState se nikdy neukládá.
const GRAPH_ITEM = ['subscriptionId', 'changeType', 'resource', 'resourceData.id', 'tenantId', 'subscriptionExpirationDateTime', 'lifecycleEvent']
const graphExtract: InboundSource['extract'] = (body) => {
  const items = (body as { value?: unknown[] } | null)?.value
  return { extract: { items: (Array.isArray(items) ? items : []).map((i) => pickPaths(i, GRAPH_ITEM)) }, senderEventId: null }
}
const docusignExtract: InboundSource['extract'] = (body) => ({ extract: pickPaths(body, ['event', 'generatedDateTime', 'data.accountId', 'data.envelopeId']), senderEventId: null })
const eshopExtract: InboundSource['extract'] = (body, headers) => ({
  extract: { ...pickPaths(body, ['eshopId', 'event', 'eventCreated']), ...(headers['x-event-id'] ? { x_event_id: headers['x-event-id'] } : {}) },
  senderEventId: headers['x-event-id'] ?? null,
})
// Telefonie je F3, výrobce PBX není určen. Do určení tvaru těla se neukládá nic kromě id odesílatele.
const telephonyExtract: InboundSource['extract'] = (_body, headers) => ({ ...ABSENT, senderEventId: headers['x-event-id'] ?? null })

// Zdroj bez konektoru. Ověřovač odmítá vše, takže aplikace naběhne a nepřijme neověřený požadavek.
// Konektor C3 (DocuSign), C2 (Graph), F2 (e-shop) a F3 (telefonie) ho nahradí.
const disabled = (operationId: string, source: string, extract: InboundSource['extract'], extra: Partial<InboundSource> = {}): InboundSource => ({
  operationId,
  source,
  extract,
  verify: () => ({ ok: false, reason: 'source_disabled' }),
  ...extra,
})

export const defaultInboundSources: InboundSource[] = [
  disabled('receiveDocusignConnect', 'docusign', docusignExtract),
  disabled('receiveGraphNotifications', 'graph', graphExtract, { disabledStatus: 404, validationToken: true }),
  disabled('receiveGraphLifecycle', 'graph', graphExtract, { disabledStatus: 404, validationToken: true }),
  disabled('receiveEshopWebhook', 'eshop', eshopExtract, { usesTimestamp: true }),
  disabled('receiveTelephonyWebhook', 'telephony', telephonyExtract, { usesTimestamp: true }),
]

const store: InboundStore = async ({ tx, events, source, operationId, bodyHash, senderEventId, extract, correlationId }) => {
  const inserted = await tx
    .insertInto('inbound.events')
    .values({ id: randomUUID(), source, operation_id: operationId, body_hash: bodyHash, sender_event_id: senderEventId, extract: JSON.stringify(extract) })
    .onConflict((oc) => oc.doNothing())
    .returning('id')
    .executeTakeFirst()
  if (!inserted) {
    // Opakované doručení: stejný otisk těla nebo stejné id odesílatele u téhož zdroje.
    const existing = await tx
      .selectFrom('inbound.events')
      .select('id')
      .where('source', '=', source)
      .where((eb) => (senderEventId ? eb.or([eb('body_hash', '=', bodyHash), eb('sender_event_id', '=', senderEventId)]) : eb('body_hash', '=', bodyHash)))
      .orderBy('received_at')
      .executeTakeFirstOrThrow()
    return { id: existing.id, duplicate: true }
  }
  await events.write(tx, {
    type: 'inbound.event_received',
    aggregateType: 'inbound_event',
    aggregateId: inserted.id,
    aggregateVersion: 1,
    actor: { type: 'integration', id: null },
    correlationId,
    data: { inbound_event_id: inserted.id, source, operation_id: operationId },
  })
  return { id: inserted.id, duplicate: false }
}

// Zpracované řádky se po 30 dnech mažou (ADR-61) v úloze platform.housekeeping po dávkách (ADR-326). Řádek, jehož
// událost čeká v dead letter, zůstává pro replay (ADR-135).
export const inboundRetention: RetentionTarget = {
  table: 'inbound.events',
  periodSeconds: async () => 30 * 86_400,
  async oldest(db) {
    const r = await sql<{ at: Date | null }>`SELECT e.processed_at AS at FROM inbound.events e WHERE e.processed_at IS NOT NULL
      AND NOT ${hasDeadLetterEvent('inbound_event', sql.ref('e.id'))} ORDER BY e.processed_at LIMIT 1`.execute(db)
    return r.rows[0]?.at ?? null
  },
  deleteBatch: (tx, cutoff, limit) =>
    deletePicked(
      tx,
      'inbound.events',
      sql`SELECT e.id FROM inbound.events e WHERE e.processed_at < ${cutoff} AND NOT ${hasDeadLetterEvent('inbound_event', sql.ref('e.id'))}
        ORDER BY e.processed_at LIMIT ${limit} FOR UPDATE OF e SKIP LOCKED`,
      sql`t.id = picked.id`,
    ),
}

// Nezpracované řádky starší než hodina, ukazatel pro alert (ADR-141).
const staleGauge: Gauge = {
  name: 'crm_inbound_unprocessed_stale',
  help: 'Příchozí události nezpracované déle než hodinu',
  async read(db: Db) {
    const r = await sql<{ n: string }>`SELECT count(*) AS n FROM inbound.events WHERE processed_at IS NULL AND received_at < now() - interval '1 hour'`.execute(db)
    return Number(r.rows[0]?.n ?? 0)
  },
}

// Konektor po zpracování označí řádek kódem výsledku, nikdy textem výjimky (ADR-142).
export async function markProcessed(db: Db, id: string, result: string) {
  await db.updateTable('inbound.events').set({ processed_at: new Date(), result }).where('id', '=', id).execute()
}

// overrides nahradí výchozí ověřovače se stejným operationId, používá se v testech a pro konektory (ADR-141).
export function createInboundModule(overrides: InboundSource[] = [], base: InboundSource[] = defaultInboundSources): ModuleDefinition {
  const verifiers = [...base.filter((d) => !overrides.some((o) => o.operationId === d.operationId)), ...overrides]
  return {
    id: 'inbound',
    category: 'platform',
    dependsOn: ['platform'],
    migrations: 'inbound',
    personalData: false,
    erasurePhase: null,
    // Klasifikace sloupců pro anonymizaci kopie databáze v sandboxu (ADR-213).
    anonymization: {
      personal: {
        'inbound.events.extract': 'json_strings',
      },
      safe: [
        'inbound.events.body_hash',
        'inbound.events.operation_id',
        'inbound.events.result',
        'inbound.events.sender_event_id',
        'inbound.events.source',
      ],
    },
    operations: {},
    inboundVerifiers: verifiers,
    implements: [implement(inboundStorePort, store)],
    retention: [inboundRetention],
    gauges: [staleGauge],
  }
}
