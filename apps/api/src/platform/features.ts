import { sql, type Selectable } from 'kysely'
import type { Database, Db, Tx } from './db.js'
import type { FeatureCatalogEntry } from './contract.js'
import type { ModuleDefinition } from './modules.js'
import { msg, ProblemError, problems, type FieldError } from './problem.js'
import { requireVersion } from './http.js'
import { settingsChanged } from './settings-version.js'

// Feature flagy a kill switch modulů (ADR-34, ADR-137, ADR-155). Hodnoty jsou v platform.feature_flags, chybějící řádek
// znamená výchozí hodnotu: modul zapnutý, funkční flag podle x-feature-catalog v kontraktu.

// Moduly, které vypnout nejde (ADR-137, ADR-151, ADR-155). Konstanta v kódu platformy, ne v databázi, aby je nešlo
// vypnout přes API. Změna seznamu znamená nový ADR. Doménové jádro (core, deals, leads, processes, dedupe) je uvedené
// výslovně podle ADR-155 bodu 4, problém v něm se řeší vrácením nasazení. Kontrola závislostí platí pro ostatní moduly.
export const LOCKED_MODULES: readonly string[] = ['platform', 'audit', 'access', 'settings', 'privacy', 'org', 'i18n', 'inbound', 'core', 'deals', 'leads', 'processes', 'dedupe']

const KEY = /^(module|feature)\.[a-z][a-z0-9_]*$/

export type FeatureKind = 'module' | 'feature'

// requires: moduly, které modul potřebuje, tedy dependsOn a moduly implementující porty, které modul vlastní a používá.
// dependents: opačný směr. provides: schopnosti modulu. requiresCapability: schopnost, kterou flag potřebuje (ADR-155).
export type FeatureDefinition = {
  key: string
  kind: FeatureKind
  moduleId: string
  defaultEnabled: boolean
  locked: boolean
  requires: string[]
  dependents: string[]
  provides: string[]
  requiresCapability: string | null
}

// Flag v odpovědi API podle schématu FeatureFlag.
export type FeatureFlagView = {
  key: string
  kind: FeatureKind
  module_id: string
  enabled: boolean
  default_enabled: boolean
  locked: boolean
  depends_on: string[]
  dependents: string[]
  requires_capability: string | null
  capability_available: boolean
  changed_by: string | null
  changed_at: string | null
  version: number
}

type FlagRow = Selectable<Database['platform.feature_flags']>

// Čtečka flagů pro platformu a moduly.
export type FeatureReader = {
  // Je modul zapnutý? Nevypnutelný modul je zapnutý vždy.
  moduleEnabled(moduleId: string): Promise<boolean>
  // Je zapnutý funkční flag z x-feature-catalog? Klíč bez prefixu, například margin_rules.
  featureEnabled(key: string): Promise<boolean>
}

// Moduly, které modul potřebuje: dependsOn a implementace povinných portů, které modul vlastní (ADR-139, ADR-155).
// Implementace volitelného portu mezi nimi není, vlastník ji použije jen se zapnutým modulem implementace.
function requiredModules(m: ModuleDefinition, modules: ModuleDefinition[]): string[] {
  const owned = new Set((m.ports ?? []).filter((p) => !p.optional).map((p) => p.id))
  const implementers = modules.filter((x) => x.id !== m.id && (x.implements ?? []).some((b) => owned.has(b.port.id))).map((x) => x.id)
  return [...new Set([...m.dependsOn, ...implementers])].sort()
}

// Definice všech flagů: kill switch každého registrovaného modulu a funkční flagy z katalogu.
// Nejdřív moduly, potom funkce, v obou skupinách abecedně podle klíče.
export function featureDefinitions(modules: ModuleDefinition[], catalog: FeatureCatalogEntry[]): FeatureDefinition[] {
  const requires = new Map(modules.map((m) => [m.id, requiredModules(m, modules)]))
  const dependents = (id: string) => modules.filter((m) => requires.get(m.id)!.includes(id)).map((m) => m.id).sort()
  const mods = [...modules]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((m) => ({
      key: `module.${m.id}`,
      kind: 'module' as const,
      moduleId: m.id,
      defaultEnabled: true,
      locked: LOCKED_MODULES.includes(m.id),
      requires: requires.get(m.id)!,
      dependents: dependents(m.id),
      provides: [...(m.provides ?? [])].sort(),
      requiresCapability: null,
    }))
  const features = [...catalog]
    .sort((a, b) => a.key.localeCompare(b.key))
    .map((f) => ({
      key: `feature.${f.key}`,
      kind: 'feature' as const,
      moduleId: f.module,
      defaultEnabled: f.defaultEnabled,
      locked: false,
      requires: [],
      dependents: [],
      provides: [],
      requiresCapability: f.requiresCapability,
    }))
  return [...mods, ...features]
}

// Kontrola registru proti flagům. Chyba zastaví start: nevypnutelný modul musí existovat, modul funkčního flagu
// musí být registrovaný, klíč musí odpovídat vzoru z kontraktu a schopnosti modulů i flagů musí být známé (ADR-155).
export function checkFeatures(modules: ModuleDefinition[], catalog: FeatureCatalogEntry[], capabilities: string[]): string[] {
  const errors: string[] = []
  const ids = new Set(modules.map((m) => m.id))
  const known = new Set(capabilities)
  for (const id of LOCKED_MODULES) if (!ids.has(id)) errors.push(`nevypnutelný modul ${id} není v registru`)
  const seen = new Set<string>()
  for (const f of catalog) {
    if (seen.has(f.key)) errors.push(`funkční flag ${f.key} je v katalogu dvakrát`)
    seen.add(f.key)
    if (!ids.has(f.module)) errors.push(`funkční flag ${f.key} patří neregistrovanému modulu ${f.module}`)
    if (f.requiresCapability !== null && !known.has(f.requiresCapability)) errors.push(`funkční flag ${f.key} vyžaduje neznámou schopnost ${f.requiresCapability}`)
  }
  for (const m of modules) for (const c of m.provides ?? []) if (!known.has(c)) errors.push(`${m.id}: dodává neznámou schopnost ${c}`)
  for (const d of featureDefinitions(modules, catalog)) if (!KEY.test(d.key)) errors.push(`klíč ${d.key} neodpovídá vzoru ${KEY.source}`)
  return errors
}

// Aktuální hodnoty všech flagů podle uložených řádků, nevypnutelné moduly jsou zapnuté vždy.
function stateOf(definitions: FeatureDefinition[], rows: Map<string, FlagRow>) {
  const byKey = new Map(definitions.map((d) => [d.key, d]))
  const enabled = (key: string) => {
    const d = byKey.get(key)
    if (!d) return false
    return d.locked ? true : (rows.get(key)?.enabled ?? d.defaultEnabled)
  }
  const moduleOn = (id: string) => enabled(`module.${id}`)
  // Schopnost je k dispozici, když ji dodává aspoň jeden zapnutý modul. except vynechá modul, který se právě vypíná.
  const capabilityAvailable = (capability: string, except?: string) =>
    definitions.some((d) => d.kind === 'module' && d.moduleId !== except && d.provides.includes(capability) && moduleOn(d.moduleId))
  return { enabled, moduleOn, capabilityAvailable }
}

type State = ReturnType<typeof stateOf>

function toView(d: FeatureDefinition, row: FlagRow | undefined, state: State): FeatureFlagView {
  return {
    key: d.key,
    kind: d.kind,
    module_id: d.moduleId,
    enabled: state.enabled(d.key),
    default_enabled: d.defaultEnabled,
    locked: d.locked,
    depends_on: d.requires,
    dependents: d.dependents,
    requires_capability: d.requiresCapability,
    capability_available: d.requiresCapability === null || state.capabilityAvailable(d.requiresCapability),
    changed_by: row?.changed_by ?? null,
    changed_at: row?.changed_at ? new Date(row.changed_at).toISOString() : null,
    version: row?.version ?? 0,
  }
}

// Služba flagů s cache v paměti podu. Cache zahazuje posluchač změn nastavení po commitu změny (ADR-136),
// doba platnosti cacheSeconds zůstává jen jako pojistka.
export class FeatureFlags implements FeatureReader {
  private readonly byKey: Map<string, FeatureDefinition>
  private cache: { at: number; values: Map<string, boolean> } | null = null
  // Načtení, které začalo před zneplatněním, výsledek do cache neuloží (stejně jako u oprávnění a politik).
  private generation = 0

  constructor(
    private readonly db: Db,
    readonly definitions: FeatureDefinition[],
    private readonly cacheSeconds = 60,
  ) {
    this.byKey = new Map(definitions.map((d) => [d.key, d]))
  }

  private async values(): Promise<Map<string, boolean>> {
    if (this.cache && Date.now() - this.cache.at < this.cacheSeconds * 1000) return this.cache.values
    const started = this.generation
    const at = Date.now()
    const rows = await this.db.selectFrom('platform.feature_flags').select(['key', 'enabled']).execute()
    const values = new Map(rows.map((r) => [r.key, r.enabled]))
    if (started === this.generation) this.cache = { at, values }
    return values
  }

  private async enabled(key: string): Promise<boolean> {
    const d = this.byKey.get(key)
    // Neznámý klíč je chyba v kódu, ne vstup od uživatele. Tichý výchozí stav by chybu skryl.
    if (!d) throw new Error(`Flag ${key} není v registru ani v katalogu`)
    if (d.locked) return true
    return (await this.values()).get(key) ?? d.defaultEnabled
  }

  moduleEnabled(moduleId: string): Promise<boolean> {
    return this.enabled(`module.${moduleId}`)
  }

  featureEnabled(key: string): Promise<boolean> {
    return this.enabled(`feature.${key}`)
  }

  // Zahodí cache. Volá ji jen posluchač změn nastavení (ADR-136).
  invalidate() {
    this.generation += 1
    this.cache = null
  }
}

async function readRows(db: Db | Tx): Promise<Map<string, FlagRow>> {
  return new Map((await db.selectFrom('platform.feature_flags').selectAll().execute()).map((r) => [r.key, r]))
}

// Všechny flagy s aktuální hodnotou přímo z databáze, bez cache, pro výpis v nastavení.
export async function listFeatureFlags(db: Db | Tx, definitions: FeatureDefinition[]): Promise<FeatureFlagView[]> {
  const rows = await readRows(db)
  const state = stateOf(definitions, rows)
  return definitions.map((d) => toView(d, rows.get(d.key), state))
}

export type FeatureFlagChange = { flag: FeatureFlagView; changed: boolean; settingsVersion: number | null }

const moduleErrors = (ids: string[], key: string): FieldError[] => ids.map((id) => ({ field: `module.${id}`, message: msg(key, { module: id }) }))

// Kontroly závislostí a schopností podle ADR-155. Vrací chybu 409, nebo null.
function dependencyProblem(d: FeatureDefinition, enabling: boolean, definitions: FeatureDefinition[], state: State): ProblemError | null {
  if (d.kind === 'module' && !enabling) {
    // Vypíná se od závislých modulů: zapnutý závislý modul vypnutí blokuje.
    const blocking = d.dependents.filter((id) => state.moduleOn(id))
    if (blocking.length) {
      return new ProblemError(409, 'module-dependency', msg('api.settings.modul_ma_zapnute_zavisle', { module: d.moduleId, modules: blocking.join(', ') }), moduleErrors(blocking, 'api.settings.zavisly_modul_zapnuty'))
    }
    // Schopnost, kterou modul dodává, nesmí zmizet zapnutému flagu, který ji vyžaduje.
    const features = definitions.filter(
      (f) => f.kind === 'feature' && f.requiresCapability !== null && d.provides.includes(f.requiresCapability) && state.enabled(f.key) && !state.capabilityAvailable(f.requiresCapability, d.moduleId),
    )
    if (features.length) {
      return new ProblemError(
        409,
        'capability-in-use',
        msg('api.settings.schopnost_pouziva_funkce', { module: d.moduleId, features: features.map((f) => f.key).join(', ') }),
        features.map((f) => ({ field: f.key, message: msg('api.settings.funkce_vyzaduje_schopnost', { feature: f.key, capability: f.requiresCapability! }) })),
      )
    }
  }
  if (d.kind === 'module' && enabling) {
    // Zapíná se od závislostí: vypnutá závislost zapnutí blokuje.
    const missing = d.requires.filter((id) => !state.moduleOn(id))
    if (missing.length) {
      return new ProblemError(409, 'module-dependency', msg('api.settings.modul_ma_vypnute_zavislosti', { module: d.moduleId, modules: missing.join(', ') }), moduleErrors(missing, 'api.settings.zavislost_vypnuta'))
    }
  }
  if (d.kind === 'feature' && enabling && d.requiresCapability !== null && !state.capabilityAvailable(d.requiresCapability)) {
    return new ProblemError(409, 'capability-missing', msg('api.settings.chybi_schopnost', { feature: d.key, capability: d.requiresCapability }), [
      { field: 'capability', message: msg('api.settings.funkce_vyzaduje_schopnost', { feature: d.key, capability: d.requiresCapability }) },
    ])
  }
  return null
}

// Zápis flagu. Podle ADR-139 jediná cesta do platform.feature_flags. V téže transakci zvýší verzi nastavení a pošle
// pg_notify, takže cache flagů zahodí po commitu všechny pody (ADR-136). Událost a audit s důvodem zapisuje volající
// operace modulu settings. První nastavení flagu bez uloženého řádku je bez If-Match, změna uloženého s ním.
// Změny flagů řadí transakční zámek, aby dvě souběžné změny nemohly obejít kontrolu závislostí (ADR-155).
// Po získání zámku čte každý dotaz stav potvrzený předchozí změnou.
export async function writeFeatureFlag(
  tx: Tx,
  definitions: FeatureDefinition[],
  input: { key: string; enabled: boolean; ifMatch: number | null; actorId: string },
): Promise<FeatureFlagChange> {
  const d = definitions.find((x) => x.key === input.key)
  if (!d) throw problems.notFound()
  if (d.locked) throw problems.validation([{ field: 'key', message: msg('api.settings.modul_nelze_vypnout', { module: d.moduleId }) }])
  await sql`SELECT pg_advisory_xact_lock(hashtext('platform.feature_flags'))`.execute(tx)
  const rows = await readRows(tx)
  const row = rows.get(d.key)
  if (row) {
    if (input.ifMatch === null) throw problems.preconditionRequired()
    requireVersion(input.ifMatch, row.version)
  }
  const state = stateOf(definitions, rows)
  if (state.enabled(d.key) === input.enabled) return { flag: toView(d, row, state), changed: false, settingsVersion: null }
  const problem = dependencyProblem(d, input.enabled, definitions, state)
  if (problem) throw problem
  const values = { enabled: input.enabled, version: (row?.version ?? 0) + 1, changed_by: input.actorId, changed_at: new Date() }
  const saved = row
    ? await tx.updateTable('platform.feature_flags').set(values).where('key', '=', d.key).returningAll().executeTakeFirstOrThrow()
    : await tx.insertInto('platform.feature_flags').values({ key: d.key, ...values }).returningAll().executeTakeFirstOrThrow()
  const settingsVersion = Number(await settingsChanged(tx, 'flags'))
  rows.set(d.key, saved)
  return { flag: toView(d, saved, stateOf(definitions, rows)), changed: true, settingsVersion }
}

// Kill switch modulů pro Prometheus (ADR-137, ADR-177). Alert konektoru, například chybějící kurzy, se podle něj ztiší,
// když je modul vypnutý, protože vypnutý konektor záměrně nic nestahuje. Hodnota 1 je zapnutý modul.
export async function moduleEnabledLines(features: Pick<FeatureReader, 'moduleEnabled'>, ids: string[]): Promise<string[]> {
  const lines = ['# HELP crm_module_enabled 1 když je modul zapnutý, 0 když ho vypnul kill switch', '# TYPE crm_module_enabled gauge']
  for (const id of ids) lines.push(`crm_module_enabled{module="${id}"} ${(await features.moduleEnabled(id)) ? 1 : 0}`)
  return lines
}
