import type { Contract, Operation, RouteProcess } from './contract.js'
import type { TenantTx } from './db.js'
import type { GaugeSpec } from './metrics.js'
import type { RetentionTarget } from './retention.js'

// Registr modulů Marketingu (ADR-33, ADR-38, ADR-240). Modul má kategorii, závislosti, vlastní schéma, operace kontraktu,
// obsluhy fronty a úlohy workeru. Neplatný registr zastaví start.

export type ModuleCategory = 'platform' | 'domain' | 'connector'

export type Principal = { kind: 'user' | 'client'; id: string; roles: string[]; permissions: string[]; displayName: string; clientId: string | null; verifiedEmail: string | null }

export type HandlerResult = { status: number; body?: unknown; headers?: Record<string, string>; type?: string }

// Operace přihlášeného běží v transakci s tenantem přihlášeného (ADR-229).
export type ApiContext = {
  op: Operation
  tx: TenantTx
  tenantId: string
  principal: Principal
  params: Record<string, unknown>
  query: Record<string, unknown>
  body: unknown
  ifMatch: number | null
  correlationId: string
  locale: string
}

// Veřejná operace tenanta teprve zjistí z podepsaného klíče nebo tokenu, transakci si otevře sama.
export type PublicContext = {
  op: Operation
  params: Record<string, unknown>
  query: Record<string, unknown>
  body: Record<string, unknown> | null
  contentType: string | null
  headers: Record<string, string | undefined>
  ip: string
  correlationId: string
  acceptLanguage: string | undefined
}

export type InboundEvent = { senderEventId: string; type: string; payload: Record<string, unknown> }
// Důvod odmítnutí jde do metriky inbound. stale, unsupported_signature, untrusted_certificate a unknown_topic hlásí
// ověření zprávy SNS (ADR-275).
export type InboundRejection = 'bad_signature' | 'unknown_tenant' | 'invalid_body' | 'source_disabled' | 'stale' | 'unsupported_signature' | 'untrusted_certificate' | 'unknown_topic'
export type InboundVerdict = { ok: true; events: InboundEvent[] } | { ok: false; reason: InboundRejection }
// Ověřovač smí být asynchronní, například kvůli stažení certifikátu podpisu přes bránu odchozích volání (ADR-275).
export type InboundVerifier = (input: { tenantId: string; rawBody: Buffer; headers: Record<string, string | undefined>; now: Date }) => InboundVerdict | Promise<InboundVerdict>

export type QueueItem = { tenantId: string; id: string; type: string; payload: Record<string, unknown>; attempts: number }
// Obsluha položky inboxu nebo outboxu. Vrací ignored pro typ, který modul vědomě nezpracovává. Výjimka RetryableError
// zopakuje položku s odstupem, PermanentError ji pošle do dead letter.
export type QueueHandler = (item: QueueItem) => Promise<'done' | 'ignored'>

export type Job = {
  name: string
  // Interval do dalšího běhu v sekundách, čte se v transakci tenanta, například z politiky.
  intervalSeconds: (tx: TenantTx) => Promise<number>
  run: (tenantId: string) => Promise<void>
}

// Smyčka workeru s krátkým intervalem, například dispečer brány odesílání (ADR-276). runOnce vrací počet zpracovaných položek.
export type WorkerLoop = { name: string; intervalMs: number; runOnce: () => Promise<number> }

export type ModuleDefinition = {
  id: string
  category: ModuleCategory
  dependsOn: string[]
  // Schéma Postgresu modulu. Modul přistupuje jen do něj (ADR-35, architektonický test).
  schema: string
  operations?: Record<string, (ctx: ApiContext) => Promise<HandlerResult>>
  publicOperations?: Record<string, (ctx: PublicContext) => Promise<HandlerResult>>
  inboundVerifiers?: Partial<Record<'crm' | 'provider', InboundVerifier>>
  outboxHandlers?: Record<string, QueueHandler>
  inboxHandlers?: Partial<Record<'crm' | 'provider', QueueHandler>>
  jobs?: Job[]
  workers?: WorkerLoop[]
  // Ukazatele pro Prometheus čtené při sběru ze schématu modulu, bez štítku tenanta a bez osobních údajů (ADR-321).
  gauges?: GaugeSpec[]
  // Úložiště modulu s uchováním položek v konečném stavu. Maže je úloha platform.retention po dávkách (ADR-328).
  retention?: RetentionTarget[]
}

// Pořadí modulů tak, aby závislosti předcházely závislým. Cyklus je chyba registru.
export function moduleOrder(modules: ModuleDefinition[]): string[] {
  const byId = new Map(modules.map((m) => [m.id, m]))
  const out: string[] = []
  const state = new Map<string, 'visiting' | 'done'>()
  const visit = (id: string, path: string[]) => {
    if (state.get(id) === 'done') return
    if (state.get(id) === 'visiting') throw new Error(`Cyklus závislostí modulů: ${[...path, id].join(' -> ')}`)
    state.set(id, 'visiting')
    for (const d of byId.get(id)?.dependsOn ?? []) visit(d, [...path, id])
    state.set(id, 'done')
    out.push(id)
  }
  for (const m of modules) visit(m.id, [])
  return out
}

export function checkRegistry(modules: ModuleDefinition[], contract: Contract): string[] {
  const errors: string[] = []
  const ids = new Set<string>()
  for (const m of modules) {
    if (ids.has(m.id)) errors.push(`modul ${m.id} je registrovaný dvakrát`)
    ids.add(m.id)
    if (!/^[a-z][a-z_]*$/.test(m.id)) errors.push(`modul ${m.id} nemá platné id`)
    if (m.schema !== m.id) errors.push(`modul ${m.id} má schéma ${m.schema}, musí se jmenovat jako modul`)
    if (!['platform', 'domain', 'connector'].includes(m.category)) errors.push(`modul ${m.id} má neznámou kategorii`)
  }
  for (const m of modules) for (const d of m.dependsOn) if (!ids.has(d)) errors.push(`modul ${m.id} závisí na neznámém modulu ${d}`)
  // Konektor nesmí být závislostí doménového modulu, doména funguje i bez CRM (Marketing se prodává samostatně, ADR-224).
  for (const m of modules) for (const d of m.dependsOn) if (m.category !== 'connector' && modules.find((x) => x.id === d)?.category === 'connector') errors.push(`modul ${m.id} závisí na konektoru ${d}`)
  try {
    moduleOrder(modules)
  } catch (e) {
    errors.push((e as Error).message)
  }
  const owner = new Map<string, string>()
  for (const m of modules) {
    for (const id of [...Object.keys(m.operations ?? {}), ...Object.keys(m.publicOperations ?? {})]) {
      const op = contract.operations.get(id)
      if (!op) errors.push(`modul ${m.id} implementuje operaci ${id}, která není v kontraktu`)
      else if ((op.process === 'api') !== Object.hasOwn(m.operations ?? {}, id)) errors.push(`modul ${m.id}: operace ${id} je v nesprávné skupině vůči x-process`)
      if (owner.has(id)) errors.push(`operaci ${id} implementují moduly ${owner.get(id)} a ${m.id}`)
      owner.set(id, m.id)
    }
  }
  for (const op of contract.operations.values()) {
    if (op.process === 'inbound') {
      const verifiers = modules.filter((m) => m.inboundVerifiers?.[op.inboundSource!])
      if (verifiers.length !== 1) errors.push(`inbound operace ${op.operationId} potřebuje právě jeden ověřovač zdroje ${op.inboundSource}`)
      const handlers = modules.filter((m) => m.inboxHandlers?.[op.inboundSource!])
      if (handlers.length !== 1) errors.push(`zdroj ${op.inboundSource} potřebuje právě jednu obsluhu inboxu`)
    } else if (!owner.has(op.operationId)) errors.push(`operaci ${op.operationId} z kontraktu žádný modul neimplementuje`)
  }
  const types = new Map<string, string>()
  for (const m of modules) {
    for (const t of Object.keys(m.outboxHandlers ?? {})) {
      if (!t.startsWith(`${m.id}.`)) errors.push(`typ zprávy outboxu ${t} modulu ${m.id} musí začínat ${m.id}.`)
      if (types.has(t)) errors.push(`typ zprávy outboxu ${t} obsluhují dva moduly`)
      types.set(t, m.id)
    }
  }
  return errors
}

export const routeProcessOf = (op: Operation): RouteProcess => op.process
