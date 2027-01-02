import { readFileSync, readdirSync } from 'node:fs'
import { relative, resolve, sep } from 'node:path'
import { parse } from 'yaml'
import { describe, expect, it } from 'vitest'
import { checkRegistry, createPortResolver, definePort, implement, migrationOrder, replayById, type ModuleDefinition } from '../src/platform/modules.js'
import { checkReplays } from '../src/platform/idempotency.js'
import { DESTRUCTIVE_EXCEPTIONS, destructiveException, findDestructive, readMigrations } from '../src/platform/migrate.js'
import { modules } from '../src/modules/index.js'
import { SEARCH_TYPES } from '../src/platform/search.js'
import { eventHandlersOf } from '../src/platform/erasure.js'
import { LOCKED_MODULES, checkFeatures, featureDefinitions } from '../src/platform/features.js'
import { jobsOf } from '../src/platform/scheduler.js'
import { REDIS_CLIENT_ACCESS, globalFetchUses, redisClientImports, SETTINGS_TABLES, checkImportGraph, checkJournalImports, JOURNAL_ACCESS, checkRegistryImports, checkSchemaRefs, checkSettingsWrites, importEdges, readSources, settingsWriteSites, tableRefs, tablesOf, type Source } from './arch-scan.js'
import { CONTRACT_PATH, EVENTS_DIR, MIGRATIONS_DIR, contract } from './helpers.js'
import { checkIntegrationRules, checkPermissionCatalog, INTEGRATION_FORBIDDEN_PREFIXES } from '../src/platform/contract.js'
import { WEBHOOK_EVENTS } from '../src/modules/webhooks/index.js'

const mod = (id: string, dependsOn: string[], extra: Partial<ModuleDefinition> = {}): ModuleDefinition => ({
  id,
  category: 'domain',
  dependsOn,
  migrations: id,
  personalData: false,
  erasurePhase: null,
  operations: {},
  ...extra,
})

describe('registr modulů (ADR-33, ADR-37)', () => {
  it('registr je platný a acyklický', () => {
    expect(checkRegistry(modules)).toEqual([])
  })

  it('odhalí cyklus závislostí', () => {
    expect(checkRegistry([mod('a', ['b']), mod('b', ['a'])]).join()).toContain('cyklus')
  })

  it('modul s osobními údaji musí mít fázi výmazu (ADR-67)', () => {
    expect(checkRegistry([mod('x', [], { personalData: true })])).toEqual(['x: drží osobní údaje bez fáze výmazu', 'x: drží osobní údaje bez obsluhy výmazu'])
    expect(checkRegistry([mod('y', [], { personalData: true, erasurePhase: 1 })])).toEqual(['y: drží osobní údaje bez obsluhy výmazu'])
    expect(checkRegistry([mod('z', [], { erasurePhase: null, erase: async () => ({}) })])).toEqual(['z: obsluha výmazu bez fáze'])
  })

  it('migrace závislosti běží dřív', () => {
    expect(migrationOrder(modules)).toEqual(['platform', 'i18n', 'org', 'settings', 'core', 'deals', 'leads', 'processes', 'tasks', 'access', 'activities', 'dedupe', 'attachments', 'views', 'notifications', 'inbound', 'import', 'fx', 'privacy', 'integrations', 'reports', 'webhooks', 'config'])
  })

  it('hledání pokrývá právě typy z kontraktu, každý jedním modulem (ADR-112)', () => {
    const types: string[] = parse(readFileSync(CONTRACT_PATH, 'utf8')).components.schemas.SearchType.enum
    expect([...SEARCH_TYPES]).toEqual(types)
    expect(modules.flatMap((m) => m.search ?? []).map((p) => p.type).sort()).toEqual([...types].sort())
    const twice = { search: [{ type: 'deal' as const, permission: 'x', find: async () => [] }] }
    expect(checkRegistry([mod('a', [], twice), mod('b', [], twice)])).toEqual(['b: hledání typu deal už poskytuje modul a'])
  })

  it('každá implementovaná operace je v kontraktu', () => {
    for (const m of modules) for (const id of Object.keys(m.operations)) expect(contract.operations.has(id), id).toBe(true)
  })
})

describe('feature flagy a kill switch (ADR-137, ADR-151, ADR-155)', () => {
  const ids = modules.map((m) => m.id)

  it('nevypnutelné moduly existují v registru, modul a schopnost každého funkčního flagu jsou známé', () => {
    expect(checkFeatures(modules, contract.featureCatalog, contract.capabilities)).toEqual([])
    expect([...LOCKED_MODULES].sort()).toEqual(['access', 'audit', 'core', 'deals', 'dedupe', 'i18n', 'inbound', 'leads', 'org', 'platform', 'privacy', 'processes', 'settings'])
  })

  it('kontrola pozná chybějící nevypnutelný modul, neznámý modul flagu, zdvojený flag a neznámou schopnost', () => {
    const catalog = [
      { key: 'x', module: 'neni', defaultEnabled: false, requiresCapability: null },
      { key: 'x', module: 'deals', defaultEnabled: false, requiresCapability: 'neznama' },
    ]
    const withProvider = [...modules.filter((m) => m.id !== 'audit'), mod('erp', ['platform'], { provides: ['jina'] })]
    expect(checkFeatures(withProvider, catalog, ['product_cost_prices'])).toEqual([
      'nevypnutelný modul audit není v registru',
      'funkční flag x patří neregistrovanému modulu neni',
      'funkční flag x je v katalogu dvakrát',
      'funkční flag x vyžaduje neznámou schopnost neznama',
      'erp: dodává neznámou schopnost jina',
    ])
  })

  it('každý modul má kill switch, funkční flagy jsou z katalogu kontraktu a margin_rules vyžaduje nákupní ceny', () => {
    const defs = featureDefinitions(modules, contract.featureCatalog)
    expect(defs.filter((d) => d.kind === 'module').map((d) => d.moduleId).sort()).toEqual([...ids].sort())
    expect(defs.filter((d) => d.kind === 'feature').map((d) => d.key)).toEqual(contract.featureCatalog.map((f) => `feature.${f.key}`))
    expect(contract.featureCatalog).toContainEqual({ key: 'margin_rules', module: 'processes', defaultEnabled: false, requiresCapability: 'product_cost_prices' })
    expect(contract.capabilities).toContain('product_cost_prices')
    // Dnes nákupní ceny nedodává žádný modul, adaptér ERP (C4) je přidá.
    expect(modules.filter((m) => m.provides?.includes('product_cost_prices'))).toEqual([])
  })

  it('závislosti modulů zahrnují dependsOn i implementace portů, které modul používá (ADR-155)', () => {
    const defs = new Map(featureDefinitions(modules, contract.featureCatalog).filter((d) => d.kind === 'module').map((d) => [d.moduleId, d]))
    // deals používá porty bran, které implementuje processes, processes závisí na deals podle dependsOn.
    expect(defs.get('deals')!.requires).toContain('processes')
    expect(defs.get('processes')!.dependents).toContain('deals')
    expect(defs.get('activities')!.dependents).toContain('attachments')
    expect(defs.get('attachments')!.requires).toContain('activities')
    for (const d of defs.values()) for (const r of d.requires) expect(defs.get(r)!.dependents, `${d.moduleId} -> ${r}`).toContain(d.moduleId)
  })

  it('každý handler a úloha mají modul z registru, běží vždy jen účastníci výmazu', () => {
    const handlers = eventHandlersOf(modules)
    for (const h of handlers) expect(ids, h.name).toContain(h.module)
    // Vždy běží účastníci výmazu v modulech a zápis oznámení výmazu pro externí účastníky (ADR-83, ADR-232).
    expect(handlers.filter((h) => h.always).map((h) => h.name).sort()).toEqual([...modules.filter((m) => m.erase).map((m) => `erasure:${m.id}`), 'integrations.erasure_notices'].sort())
    for (const h of handlers.filter((x) => x.name.startsWith('erasure:'))) expect(h.module).toBe(h.name.slice('erasure:'.length))
    const jobs = jobsOf(modules)
    for (const j of jobs) expect(ids, j.name).toContain(j.module)
    expect(jobs.find((j) => j.name === 'platform.housekeeping')!.module).toBe('platform')
    // Úloha patří modulu, jehož jménem začíná, aby se kill switch vztahoval na správný modul.
    for (const j of jobs) expect(j.name.split('.')[0], j.name).toBe(j.module)
  })

  it('503 mají právě operace vypnutelných modulů, nevypnutelné moduly a inbound operace ho nemají (ADR-155)', () => {
    const ops = (locked: boolean) => modules.filter((m) => LOCKED_MODULES.includes(m.id) === locked).flatMap((m) => Object.keys(m.operations))
    const missing = ops(false).filter((id) => !contract.operations.get(id)!.responses.includes('503'))
    expect(missing).toEqual([])
    // 503 u nevypnutelného modulu nikdy nenastane, výjimkou je selhání auditu odmítnutí u x-audit-denied (ADR-149).
    const extra = ops(true).filter((id) => contract.operations.get(id)!.responses.includes('503') && !contract.operations.get(id)!.auditDenied)
    expect(extra).toEqual([])
    expect(ops(false).length).toBeGreaterThan(0)
    const inbound = [...contract.operations.values()].filter((o) => o.inbound)
    expect(inbound.length).toBeGreaterThan(0)
    expect(inbound.filter((o) => o.responses.includes('503')).map((o) => o.operationId)).toEqual([])
  })
})

describe('kvóty v kontraktu (ADR-163)', () => {
  it('každá operace mimo inbound deklaruje 429 s Retry-After a inbound operace 429 nemají', () => {
    const doc = parse(readFileSync(CONTRACT_PATH, 'utf8'))
    const ops = [...contract.operations.values()]
    expect(ops.filter((o) => !o.inbound && !o.responses.includes('429')).map((o) => o.operationId)).toEqual([])
    expect(ops.filter((o) => o.inbound && o.responses.includes('429')).map((o) => o.operationId)).toEqual([])
    expect(ops.filter((o) => !o.inbound && !o.responseHeaders['429']?.includes('Retry-After')).map((o) => o.operationId)).toEqual([])
    expect(doc.components.headers.RetryAfter.schema).toEqual({ type: 'integer', minimum: 1 })
  })

  it('moduly nevolají síť globálním fetch, jen přes bránu odchozích volání platformy', () => {
    expect(globalFetchUses(readSources())).toEqual([])
  })

  it('kontrola fetch pozná přímé volání, globalThis.fetch i předání odkazu a nechá název vlastnosti', () => {
    const files = [
      src('modules/x/a.ts', 'export const a = () => fetch("https://x")'),
      src('modules/x/b.ts', 'export const b = () => globalThis.fetch("https://x")'),
      src('modules/x/c.ts', 'const f = fetch\nexport const c = f'),
      src('modules/x/d.ts', 'export const d = (o: { fetch(): void }) => o.fetch()\nconst e = { fetch: 1 }'),
      src('platform/e.ts', 'export const e = () => fetch("https://x")'),
    ]
    expect(globalFetchUses(files)).toEqual(['src/modules/x/a.ts:1', 'src/modules/x/b.ts:1', 'src/modules/x/c.ts:1'])
  })

  it('klienta Redisu importuje jen platforma kvót a brána odchozích volání', () => {
    const files = redisClientImports(readSources())
    expect(files.length).toBeGreaterThan(0)
    expect(files.filter((f) => !REDIS_CLIENT_ACCESS.includes(f))).toEqual([])
    expect(redisClientImports([src('modules/x/a.ts', "import { createClient } from 'redis'"), src('modules/x/b.ts', "import type { RedisClientType } from '@redis/client'")])).toEqual(['modules/x/a.ts', 'modules/x/b.ts'])
  })
})

describe('porty modulů (ADR-139)', () => {
  const port = definePort<{ run(): number }>('a', 'runner')
  const owner = mod('a', [], { ports: [port] })
  const impl = (id: string, dependsOn: string[]) => mod(id, dependsOn, { implements: [implement(port, { run: () => 1 })] })

  it('port s jednou implementací v modulu závislém na vlastníkovi je platný', () => {
    expect(checkRegistry([owner, impl('b', ['a'])])).toEqual([])
  })

  it('port bez implementace je chyba', () => {
    expect(checkRegistry([owner, mod('b', ['a'])])).toEqual(['port a.runner nemá implementaci'])
  })

  it('implementace musí záviset na vlastníkovi', () => {
    expect(checkRegistry([owner, impl('b', [])])).toEqual(['b: implementace portu a.runner musí záviset na vlastníkovi a'])
  })

  it('port nesmí mít víc implementací', () => {
    expect(checkRegistry([owner, impl('b', ['a']), impl('c', ['a'])])).toEqual(['port a.runner má víc implementací (b, c)'])
  })

  it('vazba na port, který nikdo nevlastní, je chyba', () => {
    expect(checkRegistry([mod('a', []), impl('b', ['a'])])).toEqual(['b: implementuje port a.runner, který žádný modul nevlastní'])
  })

  it('port musí vlastnit modul uvedený v tokenu a jen jednou', () => {
    expect(checkRegistry([mod('x', [], { ports: [port] }), impl('b', ['x'])]).join()).toContain('x: port a.runner patří modulu a')
    expect(checkRegistry([owner, mod('z', [], { ports: [definePort('z', 'q')] }), mod('y', [], { ports: [port] }), impl('b', ['a'])]).join()).toContain('y: port a.runner už vlastní modul a')
  })

  it('odebrání implementace bran z modulu podprocesů zastaví registr produkce', () => {
    const without = modules.map((m) => (m.id === 'processes' ? { ...m, implements: (m.implements ?? []).filter((b) => b.port.id !== 'deals.gate_evaluator') } : m))
    expect(checkRegistry(without)).toEqual(['port deals.gate_evaluator nemá implementaci'])
  })

  it('rozlišovač vrací implementaci až po sestavení a bez implementace selže', () => {
    const resolver = createPortResolver()
    expect(() => resolver.get(port)).toThrow('ještě není sestavený')
    resolver.fill([owner, impl('b', ['a'])])
    expect(resolver.get(port).run()).toBe(1)
    resolver.fill([owner])
    expect(() => resolver.get(port)).toThrow('a.runner nemá implementaci')
  })

  it('implementace volitelného portu vlastníka neváže, vypnout ji jde a vlastník zná její modul (ADR-155, C8)', () => {
    const soft = definePort<{ run(): number }>('a', 'soft', { optional: true })
    const registry = [mod('a', [], { ports: [port, soft] }), impl('b', ['a']), mod('c', ['a'], { implements: [implement(soft, { run: () => 2 })] })]
    expect(checkRegistry(registry)).toEqual([])
    const a = featureDefinitions(registry, []).find((d) => d.moduleId === 'a')!
    expect(a.requires).toEqual(['b'])
    const resolver = createPortResolver()
    resolver.fill(registry)
    expect(resolver.implementer(soft)).toBe('c')
    expect(resolver.get(soft).run()).toBe(2)
    // V produkčním registru podprocesy nevyžadují přílohy, takže kill switch příloh zůstává (ADR-137).
    expect(featureDefinitions(modules, contract.featureCatalog).find((d) => d.moduleId === 'processes')!.requires).not.toContain('attachments')
  })
})

describe('migrace jsou aditivní (ADR-34, ADR-103)', () => {
  it('žádná migrace neobsahuje destruktivní příkaz kromě jednorázové výjimky', () => {
    for (const f of readMigrations(MIGRATIONS_DIR, migrationOrder(modules))) {
      if (destructiveException(f)) continue
      expect(findDestructive(f.sql), `${f.module}/${f.name}`).toEqual([])
    }
  })

  it('seznam výjimek má právě přestavbu aktivit podle ADR-140, uvolnění kontroly měny podle ADR-182 a zdroje leadu podle ADR-317 s kontrolním součtem souboru', () => {
    expect(DESTRUCTIVE_EXCEPTIONS.map((e) => `${e.module}/${e.name} ${e.adr}`)).toEqual(['activities/0002_partition_activities.sql ADR-140', 'deals/0007_currency_format.sql ADR-182', 'leads/0009_source_marketing.sql ADR-317'])
    for (const e of DESTRUCTIVE_EXCEPTIONS) {
      const file = readMigrations(MIGRATIONS_DIR, migrationOrder(modules)).find((f) => f.module === e.module && f.name === e.name)
      expect(file?.checksum).toBe(e.checksum)
      // Výjimka je skutečně potřeba, jinak by v seznamu neměla být.
      expect(findDestructive(file!.sql)).not.toEqual([])
    }
  })

  it('výjimka ADR-182 jen uvolňuje kontrolu měny: nová kontrola formátu NOT VALID před zrušením staré a s lock_timeout', () => {
    const file = readMigrations(MIGRATIONS_DIR, migrationOrder(modules)).find((f) => f.module === 'deals' && f.name === '0007_currency_format.sql')!
    const code = file.sql.replace(/--.*$/gm, '')
    expect(findDestructive(code.replace(/ALTER TABLE deals\.deals DROP CONSTRAINT deals_currency_check;/, ''))).toEqual([])
    expect(code.indexOf('ADD CONSTRAINT deals_currency_format')).toBeLessThan(code.indexOf('DROP CONSTRAINT deals_currency_check'))
    expect(code).toMatch(/NOT VALID;/)
    expect(code).toContain("SET LOCAL lock_timeout")
  })

  it('výjimka ADR-317 jen uvolňuje kontrolu zdroje leadu: nová kontrola s původními hodnotami a marketing NOT VALID před zrušením staré a s lock_timeout', () => {
    const file = readMigrations(MIGRATIONS_DIR, migrationOrder(modules)).find((f) => f.module === 'leads' && f.name === '0009_source_marketing.sql')!
    const code = file.sql.replace(/--.*$/gm, '')
    expect(findDestructive(code.replace(/ALTER TABLE leads\.leads DROP CONSTRAINT leads_source_check;/, ''))).toEqual([])
    expect(code.indexOf('ADD CONSTRAINT leads_source_values')).toBeLessThan(code.indexOf('DROP CONSTRAINT leads_source_check'))
    expect(code).toContain("CHECK (source IN ('web', 'eshop', 'manual', 'import', 'referral', 'marketing')) NOT VALID;")
    expect(code).toContain("SET LOCAL lock_timeout")
  })

  it('výjimka neplatí pro změněný obsah ani pro jiný soubor', () => {
    const [e] = DESTRUCTIVE_EXCEPTIONS
    const file = readMigrations(MIGRATIONS_DIR, migrationOrder(modules)).find((f) => f.module === e!.module && f.name === e!.name)!
    expect(destructiveException(file)).toBe(e)
    expect(destructiveException({ ...file, checksum: 'x' })).toBeNull()
    expect(destructiveException({ ...file, name: '0003_jina.sql' })).toBeNull()
    expect(destructiveException({ ...file, module: 'deals' })).toBeNull()
  })

  it('kontrola pozná destruktivní příkazy', () => {
    expect(findDestructive('ALTER TABLE a DROP COLUMN b')).not.toEqual([])
    expect(findDestructive('ALTER TABLE a ALTER COLUMN b TYPE int')).not.toEqual([])
    expect(findDestructive('ALTER TABLE a RENAME TO b')).not.toEqual([])
    expect(findDestructive('-- drop table je jen v komentáři\nCREATE TABLE a (id int)')).toEqual([])
    // Index za provozu jen v souboru se značkou mimo transakci a jako jediný příkaz (ADR-210).
    expect(findDestructive('CREATE INDEX CONCURRENTLY a ON b (c)')).not.toEqual([])
    expect(findDestructive('-- crm:no-transaction\nCREATE INDEX a ON b (c)')).not.toEqual([])
    expect(findDestructive('-- crm:no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS a ON s.b (c) WHERE d = 1')).toEqual([])
    expect(findDestructive('-- crm:no-transaction\nCREATE INDEX CONCURRENTLY a ON s.b (c)')).not.toEqual([])
    expect(findDestructive('-- crm:no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS a ON s.b (c);\nDROP TABLE s.b')).not.toEqual([])
    expect(findDestructive('-- crm:no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS a ON s.b (c);\nCREATE INDEX CONCURRENTLY IF NOT EXISTS e ON s.b (f)')).not.toEqual([])
    expect(findDestructive('CREATE TABLE a (id int);\n-- crm:no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS e ON s.b (f)')).not.toEqual([])
  })
})

// ---------- katalog událostí proti kódu (ADR-61, ADR-75) ----------

type CatalogRow = { type: string; producer: string; withoutProducer: boolean; subscribers: string[] }

const SRC_DIR = resolve(import.meta.dirname, '../src')
const CATALOG_PATH = resolve(EVENTS_DIR, '../README.md')

function loadCatalog(): CatalogRow[] {
  const lines = readFileSync(CATALOG_PATH, 'utf8').split('\n')
  const header = lines.findIndex((l) => l.startsWith('| Typ |'))
  expect(header, 'tabulka událostí v katalogu').toBeGreaterThan(-1)
  const cols = lines[header]!.split('|').slice(1, -1).map((c) => c.trim())
  const at = (name: string) => cols.indexOf(name)
  const [iType, iProducer, iSubs] = [at('Typ'), at('Producent'), at('Odběratelé v kódu')]
  expect([iType, iProducer, iSubs].every((i) => i >= 0), 'sloupce Typ, Producent a Odběratelé v kódu').toBe(true)
  const rows: CatalogRow[] = []
  for (const l of lines.slice(header + 2)) {
    if (!l.startsWith('|')) break
    const c = l.split('|').slice(1, -1).map((x) => x.trim())
    const ids = [...c[iProducer]!.matchAll(/`([^`]+)`/g)].map((m) => m[1]!)
    expect(ids.length, `producent řádku ${c[iType]} je právě jedno id v zpětných apostrofech`).toBe(1)
    rows.push({
      type: c[iType]!.replaceAll('`', ''),
      producer: ids[0]!,
      withoutProducer: c[iProducer]!.includes('bez producenta'),
      subscribers: [...c[iSubs]!.matchAll(/`([^`]+)`/g)].map((m) => m[1]!),
    })
  }
  return rows
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? sourceFiles(resolve(dir, e.name)) : e.name.endsWith('.ts') ? [resolve(dir, e.name)] : []))
}

// Publikování události v kódu: `type: 'x.y'` v zápisu do outboxu nebo pomocná funkce typu `event(ctx, 'x.y', ...)`, `linkEvent(ctx, row, 'x.y', ...)`, `emit(tx, t, row, 'x.y', ...)` nebo `event(ctx, inst, 'x.y', ...)`.
// Odběr (`types: [...]`) ani audit (`action: ...`) se nepočítá. Typ složený za běhu by test nepoznal, proto se v kódu píše jen literálem.
const EMIT = /(?:\btype:\s*|\b(?:\w*[eE]vent|emit)\(\s*(?:(?:[^,()']|\([^)]*\))+,\s*){1,3})'([a-z_]+\.[a-z_]+)'/g

// Id modulu, který událost v kódu publikuje: podle adresáře modulu, kód platformy je `platform`.
function emittersByType(): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>()
  for (const f of sourceFiles(SRC_DIR)) {
    const rel = relative(SRC_DIR, f).split(sep)
    const owner = rel[0] === 'modules' ? rel[1]! : rel[0] === 'platform' ? 'platform' : `(${rel[0]})`
    for (const m of readFileSync(f, 'utf8').matchAll(EMIT)) found.set(m[1]!, (found.get(m[1]!) ?? new Set()).add(owner))
  }
  return found
}

// Známé výjimky: kód publikuje událost z jiného modulu, než uvádí katalog. Žádná zatím není.
const KNOWN_EMITTER_EXCEPTIONS: Record<string, string> = {}

describe('katalog událostí odpovídá kódu (ADR-61, ADR-75)', () => {
  const catalog = loadCatalog()
  const ids = new Set(modules.map((m) => m.id))

  it('každý typ z katalogu má schéma a naopak', () => {
    const schemas = readdirSync(EVENTS_DIR).filter((f) => /^[a-z_]+\.[a-z_]+\.v1\.json$/.test(f)).map((f) => f.replace(/\.v1\.json$/, ''))
    expect(catalog.map((r) => r.type).sort()).toEqual(schemas.sort())
  })

  it('typy v katalogu jsou jedinečné', () => {
    expect(new Set(catalog.map((r) => r.type)).size).toBe(catalog.length)
  })

  it('producent je id modulu z registru nebo platform, plánovaný modul nese poznámku bez producenta', () => {
    for (const r of catalog) {
      if (r.producer === 'platform' || ids.has(r.producer)) continue
      expect(r.withoutProducer, `${r.type}: producent ${r.producer} není v registru modulů`).toBe(true)
    }
  })

  it('událost publikuje v kódu právě modul uvedený jako producent', () => {
    const emitted = emittersByType()
    for (const r of catalog.filter((x) => !x.withoutProducer)) {
      const owners = [...(emitted.get(r.type) ?? [])]
      expect(owners.length, `${r.type}: v kódu se nepublikuje, katalog ji vede s producentem ${r.producer}`).toBeGreaterThan(0)
      if (KNOWN_EMITTER_EXCEPTIONS[r.type]) continue
      expect(owners, `${r.type}: katalog uvádí ${r.producer}`).toEqual([r.producer])
    }
  })

  it('řádky bez producenta se v kódu nepublikují', () => {
    const emitted = emittersByType()
    for (const r of catalog.filter((x) => x.withoutProducer)) expect([...(emitted.get(r.type) ?? [])], `${r.type}: producent v kódu už je, oprav katalog`).toEqual([])
  })

  it('kód nepublikuje událost, kterou katalog nezná', () => {
    const known = new Set(catalog.map((r) => r.type))
    const areas = new Set(catalog.map((r) => r.type.split('.')[0]))
    const unknown = [...emittersByType().keys()].filter((t) => areas.has(t.split('.')[0]!) && !known.has(t))
    expect(unknown).toEqual([])
  })

  it('odběratelé v katalogu jsou právě handlery z registru modulů', () => {
    const fromCode = eventHandlersOf(modules).flatMap((h) => h.types.map((t) => `${h.name} ${t}`)).sort()
    const fromCatalog = catalog.flatMap((r) => r.subscribers.map((s) => `${s} ${r.type}`)).sort()
    expect(fromCatalog).toEqual(fromCode)
  })

  it('každý odebíraný typ je v katalogu', () => {
    const known = new Set(catalog.map((r) => r.type))
    for (const h of eventHandlersOf(modules)) for (const t of h.types) expect(known.has(t), `${h.name} odebírá ${t}, který katalog nezná`).toBe(true)
  })
})

// ---------- skutečné importy (ADR-37, ADR-139) ----------

const src = (file: string, text: string): Source => ({ file, text })
const reg = (m: Record<string, string[]>) => Object.entries(m).map(([id, dependsOn]) => ({ id, dependsOn }))

describe('graf skutečných importů (ADR-37, ADR-139)', () => {
  it('produkční zdroje nemají import mimo dependsOn, cyklus ani import platformy z modulu', () => {
    expect(checkImportGraph(readSources(), modules)).toEqual([])
  })

  it('registr modulů neimportuje implementace portů ani funkce modulů (kontrola 5)', () => {
    expect(checkRegistryImports(readSources())).toEqual([])
  })

  it('každý port má jednu implementaci v modulu, který závisí na vlastníkovi a skutečně z něj importuje (kontrola 6)', () => {
    expect(checkRegistry(modules)).toEqual([])
    const edges = importEdges(readSources())
    const owned = modules.flatMap((m) => m.ports ?? [])
    expect(owned.length).toBeGreaterThan(0)
    for (const m of modules) {
      for (const b of m.implements ?? []) {
        expect(m.dependsOn, `${m.id} implementuje ${b.port.id}`).toContain(b.port.owner)
        expect(edges.some((e) => e.from === m.id && e.to === b.port.owner), `${m.id} implementuje ${b.port.id}, ale neimportuje z modulu ${b.port.owner}`).toBe(true)
      }
    }
  })

  it('k deníku výmazů přistupuje jen modul soukromí, spuštění API a nástroje deníku (ADR-148)', () => {
    expect(checkJournalImports(readSources())).toEqual([])
    expect(checkJournalImports([src('modules/attachments/x.ts', "import { s3ErasureJournalWriter } from '../../platform/storage.js'\nimport * as e from '../../platform/erasure.js'\n")])).toEqual([
      'modules/attachments/x.ts: importuje s3ErasureJournalWriter (src/modules/attachments/x.ts:1), deník výmazů smí jen main.ts',
      ...Object.entries(JOURNAL_ACCESS).map(([name, allowed]) => `modules/attachments/x.ts: importuje ${name} (src/modules/attachments/x.ts:2), deník výmazů smí jen ${allowed.join(', ')}`),
    ])
  })

  it('pozná import mimo dependsOn včetně souboru a řádku', () => {
    const errors = checkImportGraph([src('modules/a/x.ts', "import { y } from '../b/y.js'\n\nimport type { Z } from '../c/z.js'\n")], reg({ a: ['platform', 'b'], b: [], c: [] }))
    expect(errors).toEqual(['a: importuje c (src/modules/a/x.ts:3), dependsOn ho neuvádí'])
  })

  it('pozná cyklus importů s cestou, souborem a řádkem', () => {
    const errors = checkImportGraph(
      [src('modules/a/x.ts', "import { y } from '../b/y.js'"), src('modules/b/y.ts', "// komentář\nexport { x } from '../a/x.js'")],
      reg({ a: ['b'], b: ['a'] }),
    )
    expect(errors.join('\n')).toContain('cyklus importů: a -> b -> a (src/modules/a/x.ts:1, src/modules/b/y.ts:2)')
  })

  it('pozná dynamický import, import typu i víceřádkový import', () => {
    const text = "const m = await import('../b/y.js')\nlet t: import('../c/z.js').T\nimport {\n  d,\n} from '../d/q.js'\n"
    const errors = checkImportGraph([src('modules/a/x.ts', text)], reg({ a: [], b: [], c: [], d: [] }))
    expect(errors.map((e) => e.replace(/^.*\(/, '('))).toEqual(['(src/modules/a/x.ts:1), dependsOn ho neuvádí', '(src/modules/a/x.ts:2), dependsOn ho neuvádí', '(src/modules/a/x.ts:5), dependsOn ho neuvádí'])
  })

  it('nehlásí import v komentáři ani v řetězci a import platformy', () => {
    const text = "// import { y } from '../b/y.js'\nconst s = \"import x from '../b/y.js'\"\nimport { db } from '../../platform/db.js'\nimport { l } from './local.js'\n"
    expect(checkImportGraph([src('modules/a/x.ts', text)], reg({ a: [], b: [] }))).toEqual([])
  })

  it('platforma nesmí importovat z modulů', () => {
    const errors = checkImportGraph([src('platform/p.ts', "import { x } from '../modules/a/x.js'")], reg({ a: [] }))
    expect(errors).toEqual(['platform: importuje modul a (src/platform/p.ts:1)'])
  })

  it('registr modulů smí importovat jen definice a továrny modulů', () => {
    const ok = checkRegistryImports([src('modules/index.ts', "import { aModule } from './a/index.js'\nimport { createBModule } from './b/index.js'\nimport { erasurePlan } from '../platform/erasure.js'")])
    expect(ok).toEqual([])
    const bad = checkRegistryImports([src('modules/index.ts', "import { aModule, aImpl } from './a/index.js'")])
    expect(bad).toEqual(['modules/index.ts: importuje aImpl z modulu a (src/modules/index.ts:1), smí jen definici nebo továrnu modulu'])
  })

  it('kořeny skládání do grafu modulů nepatří', () => {
    expect(checkImportGraph([src('main.ts', "import { x } from './modules/a/x.js'"), src('reapply-cli.ts', "import { x } from './modules/a/x.js'")], reg({ a: [] }))).toEqual([])
  })
})

// ---------- odkazy na tabulky cizích schémat (ADR-35, ADR-139) ----------

describe('moduly a platforma odkazují jen na tabulky svého schématu (ADR-35, ADR-139)', () => {
  const tables = tablesOf(readFileSync(resolve(import.meta.dirname, '../src/platform/db.ts'), 'utf8'))
  const sreg = [
    { id: 'a', migrations: 'a' },
    { id: 'b', migrations: 'b' },
    { id: 'audit', migrations: null },
  ]
  const stables = ['a.items', 'b.things', 'platform.users', 'org.assignments']

  it('typ Database obsahuje tabulky všech schémat', () => {
    expect(tables.length).toBeGreaterThan(30)
    expect(tables).toContain('platform.users')
    expect(tables).toContain('org.assignments')
    expect(tables).toContain('settings.policies')
  })

  it('produkční zdroje neodkazují na tabulky cizích schémat ani platforma na tabulky modulů', () => {
    expect(checkSchemaRefs(readSources(), tables, modules)).toEqual([])
  })

  it('pozná odkaz v řetězcovém literálu, šabloně sql, uvozovkách, aliasu i typu', () => {
    const text = [
      "const q = db.selectFrom('b.things')",
      'const r = sql`SELECT 1 FROM "org"."assignments" WHERE id = ${x}`',
      "const j = db.selectFrom('a.items as i').innerJoin('platform.users as u', 'u.id', 'i.user_id')",
      "type Row = Selectable<Database['b.things']>",
    ].join('\n')
    const errors = checkSchemaRefs([src('modules/a/x.ts', text)], stables, sreg)
    expect(errors).toEqual([
      'a: odkazuje na tabulku b.things cizího schématu (src/modules/a/x.ts:1)',
      'a: odkazuje na tabulku org.assignments cizího schématu (src/modules/a/x.ts:2)',
      'a: odkazuje na tabulku platform.users cizího schématu (src/modules/a/x.ts:3)',
      'a: odkazuje na tabulku b.things cizího schématu (src/modules/a/x.ts:4)',
    ])
  })

  it('modul bez migrací nemá žádné schéma, platforma smí jen schéma platform', () => {
    expect(checkSchemaRefs([src('modules/audit/x.ts', "db.selectFrom('platform.users')")], stables, sreg)).toEqual(['audit: odkazuje na tabulku platform.users cizího schématu (src/modules/audit/x.ts:1)'])
    expect(checkSchemaRefs([src('platform/p.ts', "db.selectFrom('platform.users')")], stables, sreg)).toEqual([])
    expect(checkSchemaRefs([src('platform/p.ts', "db.selectFrom('org.assignments')")], stables, sreg)).toEqual(['platform: odkazuje na tabulku org.assignments cizího schématu (src/platform/p.ts:1)'])
    expect(checkSchemaRefs([src('main.ts', "db.selectFrom('a.items')")], stables, sreg)).toEqual(['main.ts: odkazuje na tabulku a.items cizího schématu (src/main.ts:1)'])
  })

  it('vlastní schéma, typ události, klíč textu a komentář chybu nedávají', () => {
    const text = ["db.selectFrom('a.items')", "type: 'a.items_changed'", "msg('api.a.items')", '// b.things je jen v komentáři', "const t = 'platform.users_x'"].join('\n')
    expect(checkSchemaRefs([src('modules/a/x.ts', text)], stables, sreg)).toEqual([])
  })

  it('platform/db.ts tabulky jen deklaruje', () => {
    expect(checkSchemaRefs([src('platform/db.ts', "type D = { 'a.items': {} }")], stables, sreg)).toEqual([])
    expect(tableRefs("a.items as i", stables)).toEqual(['a.items'])
  })
})

// ---------- zápis nastavení oznamuje změnu (ADR-136) ----------

describe('zápis oprávnění rolí, politik, flagů a metadat vlastních polí volá settingsChanged (ADR-136, ADR-197)', () => {
  const tables = tablesOf(readFileSync(resolve(import.meta.dirname, '../src/platform/db.ts'), 'utf8'))

  it('produkční zdroje zapisují nastavení jen s oznámením změny', () => {
    expect(checkSettingsWrites(readSources())).toEqual([])
  })

  it('kontrola najde skutečná místa zápisu oprávnění rolí a politik', () => {
    const sites = settingsWriteSites(readSources()).map((w) => `${w.file} ${w.table}`)
    expect(sites).toContain('src/platform/permissions.ts platform.role_permissions')
    expect(sites).toContain('src/modules/settings/index.ts settings.policies')
    expect(sites).toContain('src/platform/features.ts platform.feature_flags')
    expect(sites).toContain('src/platform/custom-fields.ts platform.custom_fields')
  })

  it('tabulky nastavení existují v typu Database', () => {
    for (const t of SETTINGS_TABLES) expect(tables).toContain(t)
  })

  it('pozná zápis Kysely i SQL bez oznámení a čtení nehlásí', () => {
    const text = [
      'async function a(tx) {',
      "  await tx.updateTable('settings.policies').set({}).execute()",
      '}',
      'async function b(tx) {',
      "  await tx.insertInto('platform.role_permissions as r').values({}).execute()",
      '  await settingsChanged(tx, "permissions")',
      '}',
      'const c = async (tx) => sql`UPDATE "platform"."feature_flags" SET enabled = ${x}`.execute(tx)',
      "const d = async (tx) => tx.selectFrom('settings.policies').selectAll().execute()",
      "const e = async (tx) => tx.deleteFrom('settings.policies_x').execute()",
    ].join('\n')
    expect(checkSettingsWrites([src('modules/x/y.ts', text)])).toEqual([
      'src/modules/x/y.ts:2: zápis do settings.policies bez volání settingsChanged ve stejné funkci (ADR-136)',
      'src/modules/x/y.ts:8: zápis do platform.feature_flags bez volání settingsChanged ve stejné funkci (ADR-136)',
    ])
  })

  it('volání v jiné funkci nestačí, ani ve vnější funkci pro zápis ve vnořené funkci', () => {
    const other = ["async function w(tx) { await tx.deleteFrom('settings.policies').execute() }", 'async function n(tx) { await settingsChanged(tx, "policies") }'].join('\n')
    expect(checkSettingsWrites([src('modules/x/y.ts', other)])).toHaveLength(1)
    const nested = ["async function w(tx) {", "  const run = () => tx.deleteFrom('settings.policies').execute()", '  await run()', '  await settingsChanged(tx, "policies")', '}'].join('\n')
    expect(checkSettingsWrites([src('modules/x/y.ts', nested)])).toHaveLength(1)
  })
})

describe('opakování podle klíče idempotence (ADR-142)', () => {
  it('každá implementovaná operace s Idempotency-Key má opakování a čtení je GET téhož modulu', () => {
    expect(checkReplays(contract, modules)).toEqual([])
    const idempotent = [...contract.operations.values()].filter((o) => o.parameters.some((p) => p.in === 'header' && p.name === 'Idempotency-Key')).map((o) => o.operationId)
    const implemented = new Set(modules.flatMap((m) => Object.keys(m.operations)))
    const replayed = new Set(modules.flatMap((m) => Object.keys(m.replays ?? {})))
    expect(idempotent.filter((id) => implemented.has(id)).sort()).toEqual([...replayed].sort())
  })

  it('čtení pro opakování vrací stejné schéma jako zápis, složené odpovědi skládá compose', () => {
    const doc = parse(readFileSync(CONTRACT_PATH, 'utf8'))
    const schemaOf = (id: string) => {
      for (const item of Object.values<any>(doc.paths)) {
        for (const op of Object.values<any>(item)) {
          if (op?.operationId !== id) continue
          const ok = Object.entries<any>(op.responses).find(([code]) => code.startsWith('2'))![1]
          return JSON.stringify(ok.content?.['application/json']?.schema ?? null)
        }
      }
      return 'missing'
    }
    for (const m of modules) {
      for (const [id, spec] of Object.entries(m.replays ?? {})) {
        if (typeof spec.read === 'string' && !spec.compose) expect(`${id}: ${schemaOf(spec.read)}`).toBe(`${id}: ${schemaOf(id)}`)
      }
    }
  })

  it('kontrola pozná chybějící opakování, čtení jiného modulu a čtení, které není GET', () => {
    const op = async () => ({ status: 200 })
    const a = { ...mod('a', []), operations: { createAccount: op } }
    expect(checkReplays(contract, [a])).toEqual(['a: operace createAccount s Idempotency-Key nemá opakování (replays)'])
    const b = { ...mod('b', []), operations: { createAccount: op }, replays: { createAccount: replayById('getAccount') } }
    expect(checkReplays(contract, [b])).toEqual(['b: čtení getAccount pro opakování createAccount neimplementuje tentýž modul'])
    const c = { ...mod('c', []), operations: { createAccount: op, archiveAccount: op }, replays: { createAccount: replayById('archiveAccount'), archiveAccount: replayById('getAccount'), listAccounts: replayById('getAccount') } }
    expect(checkReplays(contract, [c])).toEqual([
      'c: čtení archiveAccount pro opakování createAccount není operace GET kontraktu',
      'c: čtení getAccount pro opakování archiveAccount neimplementuje tentýž modul',
      'c: opakování operace listAccounts, kterou modul neimplementuje',
      'c: čtení getAccount pro opakování listAccounts neimplementuje tentýž modul',
    ])
    const d = { ...mod('d', []), operations: { listAccounts: op, getAccount: op }, replays: { listAccounts: replayById('getAccount') } }
    expect(checkReplays(contract, [d])).toEqual(['d: opakování operace listAccounts bez Idempotency-Key'])
  })

  it('do platform.idempotency_keys zapisuje jen idempotency.ts, úklid jen maže', () => {
    const sites = settingsWriteSites(readSources(), ['platform.idempotency_keys'])
    expect([...new Set(sites.map((s) => s.file))].sort()).toEqual(['src/platform/idempotency.ts'])
    // Úklid po lhůtě jen vybírá dávku ke smazání a maže ji přes deletePicked (ADR-326).
    const retention = readFileSync(resolve(import.meta.dirname, '../src/platform/retention.ts'), 'utf8')
    const statements = retention.split('\n').filter((l) => l.includes('idempotency_keys'))
    expect(statements.length).toBeGreaterThan(0)
    for (const l of statements) expect(l).toMatch(/table: 'platform\.idempotency_keys'|'platform\.idempotency_keys',$|SELECT .* FROM platform\.idempotency_keys (WHERE|ORDER)/)
  })
})

describe('operace pro integrace a odebíratelné události (ADR-215, ADR-217)', () => {
  it('operace pro integrace nevyžadují citlivé oprávnění, nejsou inbound ani pod zakázanými cestami a klient nemá citlivé oprávnění', () => {
    const ops = [...contract.operations.values()].filter((o) => o.integrationAccess)
    expect(ops.length).toBeGreaterThan(20)
    for (const o of ops) {
      expect(o.inbound, o.operationId).toBe(false)
      expect(o.auditDenied, o.operationId).toBeNull()
      expect(INTEGRATION_FORBIDDEN_PREFIXES.some((p) => o.path.startsWith(p)), o.operationId).toBe(false)
      expect(o.requiredPermissions.filter((p) => contract.permissions.get(p)!.sensitive), o.operationId).toEqual([])
    }
    expect(contract.integrationPermissions.filter((p) => contract.permissions.get(p)!.sensitive)).toEqual([])
    // Nikdy pro integrace: nastavení, role, výmaz, konfigurace, export reportů, tělo e-mailu, audit a import.
    for (const id of ['getEmailBody', 'exportReport', 'updatePolicies', 'updateRolePermissions', 'createErasureRequest', 'exportConfig', 'listAudit', 'createImportRun', 'convertLead', 'listIntegrationClients']) {
      const op = contract.operations.get(id)
      if (op) expect(op.integrationAccess, id).toBe(false)
    }
  })

  it('kontrola pravidel pozná citlivé oprávnění, inbound, zakázanou cestu, neplatnou hodnotu a neznámé rozšíření', () => {
    const doc = {
      'x-permission-catalog': { permissions: { 'a:read': {}, 'b:secret': { sensitive: true } } },
      paths: {
        '/v1/a': { get: { operationId: 'ok', 'x-integration-access': true, 'x-required-permissions': ['a:read'] } },
        '/v1/b': { get: { operationId: 'sens', 'x-integration-access': true, 'x-required-permissions': ['b:secret'] } },
        '/v1/settings/x': { get: { operationId: 'settings', 'x-integration-access': true, 'x-required-permissions': [] } },
        '/v1/inbound/x': { post: { operationId: 'inb', security: [], 'x-integration-access': true } },
        '/v1/c': { get: { operationId: 'val', 'x-integration-access': 'ano' }, post: { operationId: 'ext', 'x-integration-scope': 1 } },
        '/v1/d': { get: { operationId: 'any', 'x-integration-access': true, 'x-required-permissions': [], 'x-required-permissions-any': ['b:secret'] } },
      },
    }
    const r = checkIntegrationRules(doc)
    expect(r.permissions).toEqual(['a:read'])
    expect(r.errors).toEqual([
      'sens: operace pro integrace vyžaduje citlivé oprávnění b:secret',
      'settings: operace pro integrace pod zakázanou cestou /v1/settings/x',
      'inb: inbound operace pro integrace',
      'val: x-integration-access smí mít jen hodnotu true',
      'ext: neznámé rozšíření x-integration-scope',
      'any: x-required-permissions-any nejde splnit necitlivým oprávněním',
    ])
  })

  it('role admin má ve výchozím stavu všechna oprávnění kromě crm:mail:body a oprávnění jen pro integrační klienty (ADR-27, ADR-252)', () => {
    const notAdmin = [...contract.permissions].filter(([, d]) => !d.roles.includes('admin')).map(([p]) => p).sort()
    const clientOnly = [...contract.permissions].filter(([, d]) => d.clientOnly).map(([p]) => p).sort()
    expect(clientOnly).toEqual(['crm:privacy:participate'])
    expect(notAdmin).toEqual(['crm:mail:body', ...clientOnly].sort())
    // Oprávnění jen pro klienty jde přiřadit integračnímu klientovi.
    for (const p of clientOnly) expect(contract.integrationPermissions).toContain(p)
  })

  it('kontrola katalogu oprávnění pozná výchozí roli, citlivost a operaci bez x-integration-access u oprávnění jen pro klienty', () => {
    const doc = {
      'x-permission-catalog': {
        permissions: {
          'a:ok': { roles: [], 'x-client-only': true },
          'b:role': { roles: ['admin'], 'x-client-only': true },
          'c:sens': { roles: [], sensitive: true, 'x-client-only': true },
          'd:val': { roles: [], 'x-client-only': 'ano' },
          'e:ext': { roles: [], 'x-neco': 1 },
        },
      },
      paths: {
        '/v1/a': { get: { operationId: 'klient', 'x-integration-access': true, 'x-required-permissions': ['a:ok'] }, post: { operationId: 'uzivatel', 'x-required-permissions': ['a:ok'] } },
        '/v1/b': { get: { operationId: 'nektere', 'x-required-permissions': [], 'x-required-permissions-any': ['a:ok', 'e:ext'] } },
      },
    }
    expect(checkPermissionCatalog(doc)).toEqual([
      'b:role: oprávnění jen pro klienty nesmí mít výchozí role',
      'c:sens: oprávnění jen pro klienty nesmí být citlivé',
      'd:val: x-client-only smí mít jen hodnotu true',
      'e:ext: neznámá vlastnost x-neco',
      'uzivatel: oprávnění jen pro klienty a:ok bez x-integration-access',
      'nektere: oprávnění jen pro klienty a:ok bez x-integration-access',
    ])
  })

  it('odebíratelné události modulu webhooks odpovídají x-webhook-events a katalogu událostí', () => {
    expect(Object.keys(WEBHOOK_EVENTS).sort()).toEqual([...contract.webhookEvents.keys()].sort())
    const schemas = new Set(readdirSync(EVENTS_DIR))
    for (const [type, e] of contract.webhookEvents) {
      expect(WEBHOOK_EVENTS[type], type).toEqual({ version: e.version, record: e.record, permission: e.permission })
      expect(schemas.has(`${type}.v${e.version}.json`), type).toBe(true)
      expect(contract.integrationPermissions, type).toContain(e.permission)
    }
  })
})
