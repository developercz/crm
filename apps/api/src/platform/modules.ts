import type { Principal } from './permissions.js'
import type { Db, Tx } from './db.js'
import type { EventWriter, Handler as EventHandler } from './events.js'
import type { Operation } from './contract.js'
import type { FieldError } from './problem.js'
import type { PolicyReader } from './policies.js'
import type { KnownUser } from './users.js'
import type { Job } from './scheduler.js'
import type { SearchProvider } from './search.js'
import type { InboundSource, InboundStore } from './inbound.js'

// Kategorie modulů (ADR-38).
export type ModuleCategory = 'domain' | 'connector' | 'extension' | 'platform'

export type RequestContext = {
  op: Operation
  principal: Principal
  params: Record<string, any>
  query: Record<string, any>
  body: any
  ifMatch: number | null
  correlationId: string
  db: Db | Tx
  events: EventWriter
  policies: PolicyReader
  // Oprávnění jiného uživatele podle rolí z posledního přihlášení (ADR-90).
  knownUser(id: string): Promise<KnownUser | null>
  roleHas(role: string, permission: string): Promise<boolean>
  // Politiky zachycené v policy_snapshot podprocesu daného typu podle kontraktu (ADR-74).
  snapshotPolicies(processType: string): string[]
  policyCatalog: { keys: string[]; defaultOf(key: string): unknown }
  permissionCatalog: Map<string, { roles: string[]; sensitive: boolean }>
  // Parametry dotazu operace z kontraktu a jejich validace, například pro filtry uložených pohledů (ADR-121).
  queryParams: { names(operationId: string): string[]; validate(operationId: string, values: Record<string, unknown>): FieldError[] }
  // Spustí účastníky sloučení všech modulů v téže transakci (ADR-68, ADR-82).
  mergeParticipants(entity: MergeEntity, mergedId: string, survivorId: string): Promise<void>
  // Výjimka z rozsahu dat pro přidělené řešitele, jen u operací s x-scope-exception. Použití se audituje (ADR-99).
  scopeAllowed(entityType: string, id: string): Promise<boolean>
}

// Účastník sloučení (ADR-68, ADR-82). Modul v téže transakci přepojí své odkazy ze sloučeného záznamu na přeživší.
export type MergeEntity = 'account' | 'contact' | 'lead'
export type MergeParticipant = (ctx: RequestContext, entity: MergeEntity, mergedId: string, survivorId: string) => Promise<void>

export type ScopeExceptionProvider = (db: Db | Tx, principal: Principal, entityType: string, id: string) => Promise<boolean>

// Rozsah výmazu předaný modulu ve fázi (ADR-67, ADR-89). records jsou všechny zahrnuté záznamy.
export type ErasureRecord = { record_type: 'contact' | 'lead'; record_id: string }
export type ErasureScope = {
  requestId: string
  subjectType: 'contact' | 'lead'
  subjectId: string
  records: ErasureRecord[]
  contactIds: string[]
  leadIds: string[]
}
// Anonymizace modulu ve své fázi. Musí být idempotentní, opakování po selhání ji spustí znovu (ADR-67).
// Vrací počty anonymizovaných záznamů podle typu, bez osobních údajů.
export type ErasureHandler = (tx: Tx, scope: ErasureScope) => Promise<Record<string, number>>

// Ukazatel pro Prometheus, například počet žádostí po lhůtě (ADR-95).
export type Gauge = { name: string; help: string; read(db: Db): Promise<number> }

export type HandlerResult = { status: number; body?: unknown; headers?: Record<string, string> }
export type OperationHandler = (ctx: RequestContext) => Promise<HandlerResult>

// Modul v registru (ADR-33). Graf závislostí musí být acyklický (ADR-37).
// Modul s osobními údaji musí mít fázi výmazu (ADR-67).
export type ModuleDefinition = {
  id: string
  category: ModuleCategory
  dependsOn: string[]
  migrations: string | null
  personalData: boolean
  erasurePhase: number | null
  operations: Record<string, OperationHandler>
  eventHandlers?: EventHandler[]
  scopeExceptions?: ScopeExceptionProvider
  mergeParticipant?: MergeParticipant
  jobs?: Job[]
  erase?: ErasureHandler
  gauges?: Gauge[]
  // Poskytovatelé globálního hledání pro typy záznamů modulu (ADR-112).
  search?: SearchProvider[]
  // Ověřovače podpisu inbound operací podle operationId (ADR-141). Operace s ověřovačem nesmí být v operations.
  inboundVerifiers?: InboundSource[]
  // Uložení ověřené příchozí události do inboxu. Dodává právě jeden modul.
  inboundStore?: InboundStore
  // Zdroje příchozích událostí, které modul zpracovává. Zdroj lze zapnout, jen když ho některý modul deklaruje a odebírá inbound.event_received.
  inboundSources?: string[]
}

export function checkRegistry(modules: ModuleDefinition[]): string[] {
  const errors: string[] = []
  const ids = new Map(modules.map((m) => [m.id, m]))
  for (const m of modules) {
    for (const d of m.dependsOn) if (!ids.has(d)) errors.push(`${m.id}: neznámá závislost ${d}`)
    if (m.personalData && m.erasurePhase === null) errors.push(`${m.id}: drží osobní údaje bez fáze výmazu`)
    if (m.personalData && !m.erase) errors.push(`${m.id}: drží osobní údaje bez obsluhy výmazu`)
    if (m.erase && m.erasurePhase === null) errors.push(`${m.id}: obsluha výmazu bez fáze`)
  }
  const verified = new Map<string, string>()
  for (const m of modules) {
    for (const v of m.inboundVerifiers ?? []) {
      const other = verified.get(v.operationId)
      if (other) errors.push(`${m.id}: ověřovač operace ${v.operationId} už dodává modul ${other}`)
      else verified.set(v.operationId, m.id)
    }
  }
  const searchTypes = new Map<string, string>()
  for (const m of modules) {
    for (const p of m.search ?? []) {
      const other = searchTypes.get(p.type)
      if (other) errors.push(`${m.id}: hledání typu ${p.type} už poskytuje modul ${other}`)
      else searchTypes.set(p.type, m.id)
    }
  }
  const state = new Map<string, 'visiting' | 'done'>()
  const visit = (id: string, path: string[]) => {
    if (state.get(id) === 'done') return
    if (state.get(id) === 'visiting') {
      errors.push(`cyklus závislostí: ${[...path, id].join(' -> ')}`)
      return
    }
    state.set(id, 'visiting')
    for (const d of ids.get(id)?.dependsOn ?? []) visit(d, [...path, id])
    state.set(id, 'done')
  }
  for (const m of modules) visit(m.id, [])
  return errors
}

// Pořadí migrací podle závislostí, závislost vždy dřív.
export function migrationOrder(modules: ModuleDefinition[]): string[] {
  const ids = new Map(modules.map((m) => [m.id, m]))
  const out: string[] = []
  const seen = new Set<string>()
  const visit = (id: string) => {
    if (seen.has(id)) return
    seen.add(id)
    for (const d of ids.get(id)?.dependsOn ?? []) visit(d)
    const dir = ids.get(id)?.migrations
    if (dir && !out.includes(dir)) out.push(dir)
  }
  for (const m of modules) visit(m.id)
  return out
}
