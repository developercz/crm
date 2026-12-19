import type { Selectable } from 'kysely'
import type { Database, Db, Tx } from './db.js'
import type { FeatureCatalogEntry } from './contract.js'
import { msg, problems } from './problem.js'
import { requireVersion } from './http.js'
import { settingsChanged } from './settings-version.js'

// Feature flagy a kill switch modulů (ADR-34, ADR-137). Hodnoty jsou v platform.feature_flags, chybějící řádek
// znamená výchozí hodnotu: modul zapnutý, funkční flag podle x-feature-catalog v kontraktu.

// Moduly, které vypnout nejde (ADR-137, ADR-151). Konstanta v kódu platformy, ne v databázi, aby je nešlo vypnout přes API.
// Změna seznamu znamená nový ADR.
export const LOCKED_MODULES: readonly string[] = ['platform', 'audit', 'access', 'settings', 'privacy', 'org', 'i18n']

const KEY = /^(module|feature)\.[a-z][a-z0-9_]*$/

export type FeatureKind = 'module' | 'feature'

export type FeatureDefinition = { key: string; kind: FeatureKind; moduleId: string; defaultEnabled: boolean; locked: boolean }

// Flag v odpovědi API podle schématu FeatureFlag.
export type FeatureFlagView = {
  key: string
  kind: FeatureKind
  module_id: string
  enabled: boolean
  default_enabled: boolean
  locked: boolean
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

// Definice všech flagů: kill switch každého registrovaného modulu a funkční flagy z katalogu.
// Nejdřív moduly, potom funkce, v obou skupinách abecedně podle klíče.
export function featureDefinitions(moduleIds: string[], catalog: FeatureCatalogEntry[]): FeatureDefinition[] {
  const modules = [...new Set(moduleIds)].sort().map((id) => ({ key: `module.${id}`, kind: 'module' as const, moduleId: id, defaultEnabled: true, locked: LOCKED_MODULES.includes(id) }))
  const features = [...catalog].sort((a, b) => a.key.localeCompare(b.key)).map((f) => ({ key: `feature.${f.key}`, kind: 'feature' as const, moduleId: f.module, defaultEnabled: f.defaultEnabled, locked: false }))
  return [...modules, ...features]
}

// Kontrola registru proti flagům. Chyba zastaví start: nevypnutelný modul musí existovat, modul funkčního flagu
// musí být registrovaný a klíč musí odpovídat vzoru z kontraktu.
export function checkFeatures(moduleIds: string[], catalog: FeatureCatalogEntry[]): string[] {
  const errors: string[] = []
  const ids = new Set(moduleIds)
  for (const id of LOCKED_MODULES) if (!ids.has(id)) errors.push(`nevypnutelný modul ${id} není v registru`)
  const seen = new Set<string>()
  for (const f of catalog) {
    if (seen.has(f.key)) errors.push(`funkční flag ${f.key} je v katalogu dvakrát`)
    seen.add(f.key)
    if (!ids.has(f.module)) errors.push(`funkční flag ${f.key} patří neregistrovanému modulu ${f.module}`)
  }
  for (const d of featureDefinitions(moduleIds, catalog)) if (!KEY.test(d.key)) errors.push(`klíč ${d.key} neodpovídá vzoru ${KEY.source}`)
  return errors
}

function toView(d: FeatureDefinition, row: FlagRow | undefined): FeatureFlagView {
  return {
    key: d.key,
    kind: d.kind,
    module_id: d.moduleId,
    enabled: d.locked ? true : (row?.enabled ?? d.defaultEnabled),
    default_enabled: d.defaultEnabled,
    locked: d.locked,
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

// Všechny flagy s aktuální hodnotou přímo z databáze, bez cache, pro výpis v nastavení.
export async function listFeatureFlags(db: Db | Tx, definitions: FeatureDefinition[]): Promise<FeatureFlagView[]> {
  const rows = new Map((await db.selectFrom('platform.feature_flags').selectAll().execute()).map((r) => [r.key, r]))
  return definitions.map((d) => toView(d, rows.get(d.key)))
}

export type FeatureFlagChange = { flag: FeatureFlagView; changed: boolean; settingsVersion: number | null }

// Zápis flagu. Podle ADR-139 jediná cesta do platform.feature_flags. V téže transakci zvýší verzi nastavení a pošle
// pg_notify, takže cache flagů zahodí po commitu všechny pody (ADR-136). Událost a audit s důvodem zapisuje volající
// operace modulu settings. První nastavení flagu bez uloženého řádku je bez If-Match, změna uloženého s ním.
export async function writeFeatureFlag(
  tx: Tx,
  definitions: FeatureDefinition[],
  input: { key: string; enabled: boolean; ifMatch: number | null; actorId: string },
): Promise<FeatureFlagChange> {
  const d = definitions.find((x) => x.key === input.key)
  if (!d) throw problems.notFound()
  if (d.locked) throw problems.validation([{ field: 'key', message: msg('api.settings.modul_nelze_vypnout', { module: d.moduleId }) }])
  const row = await tx.selectFrom('platform.feature_flags').selectAll().where('key', '=', d.key).forUpdate().executeTakeFirst()
  if (row) {
    if (input.ifMatch === null) throw problems.preconditionRequired()
    requireVersion(input.ifMatch, row.version)
  }
  if ((row?.enabled ?? d.defaultEnabled) === input.enabled) return { flag: toView(d, row), changed: false, settingsVersion: null }
  const values = { enabled: input.enabled, version: (row?.version ?? 0) + 1, changed_by: input.actorId, changed_at: new Date() }
  let saved: FlagRow | undefined
  if (row) {
    saved = await tx.updateTable('platform.feature_flags').set(values).where('key', '=', d.key).returningAll().executeTakeFirstOrThrow()
  } else {
    // Souběžné první nastavení: řádek mezitím založil jiný požadavek, tato změna by ho přepsala bez kontroly verze.
    saved = await tx.insertInto('platform.feature_flags').values({ key: d.key, ...values }).onConflict((oc) => oc.column('key').doNothing()).returningAll().executeTakeFirst()
    if (!saved) throw problems.preconditionRequired()
  }
  const settingsVersion = Number(await settingsChanged(tx, 'flags'))
  return { flag: toView(d, saved), changed: true, settingsVersion }
}
