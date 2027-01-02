import type { Principal } from './permissions.js'
import type { Db, Tx } from './db.js'
import type { EventWriter, Handler as EventHandler } from './events.js'
import type { Operation } from './contract.js'
import type { FieldError, Localization } from './problem.js'
import type { PolicyReader } from './policies.js'
import type { KnownUser } from './users.js'
import type { AnyJob } from './scheduler.js'
import type { SearchProvider } from './search.js'
import type { InboundSource } from './inbound.js'
import type { FeatureDefinition, FeatureReader } from './features.js'
import type { DailyQuota } from './quota-daily.js'
import type { ReportCatalog, ReportLookup, ReportSource } from './reports.js'
import type { CustomFieldsContext } from './custom-fields.js'
import type { ValidationRulesContext } from './validation-rules.js'
import type { RecordFieldCatalog } from './contract.js'
import type { ConfigKind, ConfigRefResolver } from './config-package.js'
import type { AnonymizationSpec } from './anonymize.js'
import type { RetentionTarget } from './retention.js'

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
  // Feature flagy a definice všech flagů pro nastavení (ADR-137).
  features: FeatureReader & { definitions: FeatureDefinition[] }
  // Oprávnění jiného uživatele podle rolí z posledního přihlášení (ADR-90).
  knownUser(id: string): Promise<KnownUser | null>
  roleHas(role: string, permission: string): Promise<boolean>
  // Politiky zachycené v policy_snapshot podprocesu daného typu podle kontraktu (ADR-74).
  snapshotPolicies(processType: string): string[]
  // maxQuotaCost je nejvyšší x-quota-cost operace, kapacita bucketu poolu nesmí být menší (ADR-163).
  policyCatalog: { keys: string[]; defaultOf(key: string): unknown; maxQuotaCost: number }
  permissionCatalog: Map<string, { roles: string[]; sensitive: boolean; clientOnly?: boolean }>
  // Necitlivá oprávnění operací pro integrace, která lze přiřadit integračnímu klientovi (ADR-215).
  integrationPermissions: string[]
  // Parametry dotazu operace z kontraktu a jejich validace, například pro filtry uložených pohledů (ADR-121).
  queryParams: { names(operationId: string): string[]; validate(operationId: string, values: Record<string, unknown>): FieldError[] }
  // Spustí účastníky sloučení všech modulů v téže transakci (ADR-68, ADR-82).
  mergeParticipants(entity: MergeEntity, mergedId: string, survivorId: string): Promise<void>
  // Vlastníci, jejichž záznamy uživatel vidí, podle rozsahu dat nad db téhož kontextu. Null znamená bez omezení (ADR-28, ADR-104).
  visibleOwners(): Promise<string[] | null>
  // Výjimka z rozsahu dat pro přidělené řešitele, jen u operací s x-scope-exception. Použití se audituje (ADR-99).
  scopeAllowed(entityType: string, id: string): Promise<boolean>
  // Denní stropy citlivých operací v Postgresu (ADR-163).
  dailyQuota: DailyQuota
  // Sémantická vrstva reportů z kontraktu (ADR-183).
  reportCatalog: ReportCatalog
  // Databáze pro čtení reportů: čtecí replika z konfigurace, jinak primární databáze přes samostatný pool (ADR-185).
  analytics: AnalyticsDb
  // Jazyk uživatele a překlad textů pro obsah odpovědi, který není chyba, například záhlaví exportu reportu (ADR-193).
  localization: Localization
  // Vlastní pole: metadata z cache, ověření zápisu v transakci a popisky odkazů (ADR-196 až ADR-198).
  customFields: CustomFieldsContext
  // Validační pravidla uživatelského zápisu v transakci (ADR-200, ADR-201).
  validationRules: ValidationRulesContext
  // Standardní pole entit z x-record-fields (ADR-200, ADR-202).
  recordFields: RecordFieldCatalog
  // Kontext jiné operace z kontraktu v téže transakci pro zápis položek balíčku konfigurace (ADR-211). Ověří oprávnění operace
  // podle kontraktu a tělo jejím schématem stejně jako platforma u požadavku, takže import nikdy nedá víc než ruční změna.
  // Chybějící oprávnění vyhodí 403, neplatné tělo 422. Volat se smí jen obsluha téhož modulu, který kontext vytvořil.
  asOperation(operationId: string, input: { params?: Record<string, unknown>; body?: unknown; ifMatch?: number | null }): RequestContext
}

// Pool pro dotazy reportů (ADR-185). replica true znamená čtecí repliku, která může mít malé zpoždění za primární databází.
// poolMax je velikost poolu (REPORTS_POOL_MAX), podle ní se omezuje souběh vyhodnocení v podu (ADR-191).
export type AnalyticsDb = { db: Db; replica: boolean; poolMax: number }

// Přijetí požadavku k operaci, která čerpá omezený zdroj podu, například pool reportů (ADR-191). Platforma ho volá po
// ověření oprávnění a validaci, ale před transakcí operace, takže čekání nedrží spojení hlavního poolu. Vrací uvolnění,
// které platforma zavolá po skončení operace, nebo vyhodí ProblemError (429 rate-limited po vypršení čekání).
export type AdmissionInput = { userId: string; analytics: AnalyticsDb; policies: PolicyReader; metrics: AdmissionMetrics | null }
export type AdmissionMetrics = { reportAdmission(outcome: 'immediate' | 'queued' | 'rejected'): void; reportsRunning(count: number): void }
export type Admission = (input: AdmissionInput) => Promise<() => void>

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
  // Výmaz uplatněný znovu po obnově ze zálohy (ADR-133). Žádost je už ukončená, zámek ani jiný průběžný stav se nezakládá.
  reapplied: boolean
}
// Anonymizace modulu ve své fázi. Musí být idempotentní, opakování po selhání ji spustí znovu (ADR-67).
// Vrací počty anonymizovaných záznamů podle typu, bez osobních údajů.
export type ErasureHandler = (tx: Tx, scope: ErasureScope) => Promise<Record<string, number>>

// Ukazatel pro Prometheus, například počet žádostí po lhůtě (ADR-95).
export type Gauge = { name: string; help: string; read(db: Db): Promise<number> }

export type HandlerResult = { status: number; body?: unknown; headers?: Record<string, string> }
export type OperationHandler = (ctx: RequestContext) => Promise<HandlerResult>

// Opakování požadavku se stejným klíčem idempotence (ADR-142). Klíč neukládá tělo odpovědi, jen stav a odkaz na záznam.
// Opakování vrátí aktuální stav záznamu tou čtecí cestou, kterou má modul, včetně oprávnění a rozsahu dat.
// Hodnoty odkazu jsou jen identifikátory, kódy a nezáporná celá čísla, nikdy volný text. Tvar ověřuje idempotency.ts.
export type ReplayValue = string | number | string[] | null
export type ReplayRef = { resourceId: string | null; resultIds: Record<string, ReplayValue> | null }
export type ReplaySpec = {
  // Odkaz z těla úspěšné odpovědi zápisu.
  ref(body: any): ReplayRef
  // Čtení: operationId čtecí operace GET téhož modulu s parametrem cesty id rovným resourceId, nebo vlastní čtení modulu,
  // které vrátí odpověď stejného tvaru jako zápis. Vlastní čtení dostane kontext zápisu a samo hlídá rozsah dat.
  read: string | ((ctx: RequestContext, ref: ReplayRef) => Promise<HandlerResult>)
  // Složení těla složené odpovědi z aktuálního čtení a result_ids, například lead a identifikátory z konverze.
  compose?(body: any, ref: ReplayRef): unknown
}

// Odkaz podle id záznamu v těle odpovědi.
export const refById = (body: { id: string | number }): ReplayRef => ({ resourceId: String(body.id), resultIds: null })

// Opakování podle id záznamu v těle odpovědi a čtecí operace GET.
export function replayById(read: string): ReplaySpec {
  return { ref: refById, read }
}

// Port (ADR-139): rozhraní vlastněné modulem, který cizí chování potřebuje. Implementuje ho jiný modul,
// který proto závisí na vlastníkovi. Typový parametr je typ implementace.
// Volitelný port implementuje vypnutelný modul, bez kterého vlastník běží dál (návrh ADR k C8). Vlastník implementaci
// použije jen se zapnutým modulem implementace a jinak operaci odmítne. Vypnutí implementujícího modulu proto
// volitelný port neblokuje, povinný ano (ADR-155 bod 1).
export type PortToken<T> = { readonly id: string; readonly owner: string; readonly optional: boolean; readonly implementation?: T }
export function definePort<T>(owner: string, name: string, opts: { optional?: boolean } = {}): PortToken<T> {
  return { id: `${owner}.${name}`, owner, optional: opts.optional ?? false }
}

// Vazba portu na implementaci. TypeScript kontroluje, že implementace odpovídá typu portu.
export type PortBinding = { readonly port: PortToken<any>; readonly impl: unknown }
export function implement<T>(port: PortToken<T>, impl: T): PortBinding {
  return { port, impl }
}

// Rozlišovač portů. Rozlišení je zpožděné: modul implementaci čte až při volání, takže nezáleží na pořadí vytváření modulů.
// implementer vrací id modulu, který port implementuje. Vlastník volitelného portu podle něj ověří, že je modul zapnutý.
export type PortResolver = { get<T>(port: PortToken<T>): T; implementer(port: PortToken<unknown>): string }

export function createPortResolver(): PortResolver & { fill(modules: ModuleDefinition[]): void } {
  let impls: Map<string, { impl: unknown; module: string }> | null = null
  const binding = (port: PortToken<unknown>) => {
    if (!impls) throw new Error(`Port ${port.id}: registr modulů ještě není sestavený`)
    const b = impls.get(port.id)
    if (!b) throw new Error(`Port ${port.id} nemá implementaci`)
    return b
  }
  return {
    fill(modules) {
      impls = new Map(modules.flatMap((m) => (m.implements ?? []).map((b) => [b.port.id, { impl: b.impl, module: m.id }] as const)))
    },
    get<T>(port: PortToken<T>): T {
      return binding(port).impl as T
    },
    implementer(port) {
      return binding(port).module
    },
  }
}

// Rozlišovač portů sestavený z registru modulů, pro platformu a nástroje mimo moduly.
export function portsOf(modules: ModuleDefinition[]): PortResolver {
  const resolver = createPortResolver()
  resolver.fill(modules)
  return resolver
}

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
  jobs?: AnyJob[]
  erase?: ErasureHandler
  gauges?: Gauge[]
  // Úložiště modulu s uchováním položek v konečném stavu. Maže je úloha platform.housekeeping po dávkách (ADR-326).
  retention?: RetentionTarget[]
  // Poskytovatelé globálního hledání pro typy záznamů modulu (ADR-112).
  search?: SearchProvider[]
  // Zdroje reportovatelných entit a popisky odkazů, které modul vlastní (ADR-183).
  reportSources?: ReportSource[]
  reportLookups?: ReportLookup[]
  // Rozsah dat záznamů, které nejsou v reportech ani ve vlastních polích, jen pro doručení webhooků, například aktivita (ADR-236).
  webhookLookups?: ReportLookup[]
  // Ověřovače podpisu inbound operací podle operationId (ADR-141). Operace s ověřovačem nesmí být v operations.
  inboundVerifiers?: InboundSource[]
  // Zdroje příchozích událostí, které modul zpracovává. Zdroj lze zapnout, jen když ho některý modul deklaruje a odebírá inbound.event_received.
  inboundSources?: string[]
  // Schopnosti, které modul dodává, například nákupní ceny produktů z ERP. Funkční flag je může vyžadovat (ADR-155).
  provides?: string[]
  // Porty, které modul vlastní, a porty jiných modulů, které implementuje (ADR-139).
  ports?: PortToken<any>[]
  implements?: PortBinding[]
  // Přijetí k operacím s omezeným zdrojem podu podle operationId (ADR-191).
  admission?: Record<string, Admission>
  // Klasifikace textových a JSON sloupců schématu modulu pro anonymizaci kopie databáze v sandboxu (ADR-213).
  anonymization?: AnonymizationSpec
  // Druhy položek balíčku konfigurace, které modul vlastní, a převod id jeho položek na stabilní klíče (ADR-211).
  configKinds?: ConfigKind[]
  configRefs?: ConfigRefResolver[]
  // Opakování operací s klíčem idempotence podle operationId (ADR-142). Každá implementovaná operace s parametrem
  // Idempotency-Key ho musí mít, jinak aplikace nenaběhne (checkReplays).
  replays?: Record<string, ReplaySpec>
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
  errors.push(...checkPorts(modules))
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

// Porty jsou povinné: každý má vlastníka a právě jednu implementaci v modulu, který závisí na vlastníkovi (ADR-139).
function checkPorts(modules: ModuleDefinition[]): string[] {
  const errors: string[] = []
  const owners = new Map<string, string>()
  for (const m of modules) {
    for (const p of m.ports ?? []) {
      if (p.owner !== m.id) errors.push(`${m.id}: port ${p.id} patří modulu ${p.owner}`)
      const other = owners.get(p.id)
      if (other) errors.push(`${m.id}: port ${p.id} už vlastní modul ${other}`)
      else owners.set(p.id, m.id)
    }
  }
  const impls = new Map<string, string[]>()
  for (const m of modules) {
    for (const b of m.implements ?? []) {
      impls.set(b.port.id, [...(impls.get(b.port.id) ?? []), m.id])
      if (!owners.has(b.port.id)) errors.push(`${m.id}: implementuje port ${b.port.id}, který žádný modul nevlastní`)
      else if (!m.dependsOn.includes(b.port.owner)) errors.push(`${m.id}: implementace portu ${b.port.id} musí záviset na vlastníkovi ${b.port.owner}`)
    }
  }
  for (const id of owners.keys()) {
    const by = impls.get(id) ?? []
    if (!by.length) errors.push(`port ${id} nemá implementaci`)
    else if (by.length > 1) errors.push(`port ${id} má víc implementací (${by.join(', ')})`)
  }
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
