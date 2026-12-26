import { readFileSync, readdirSync } from 'node:fs'
import { posix, resolve } from 'node:path'
import ts from 'typescript5'

// Syntaktická analýza zdrojů API pro architektonické testy (ADR-37, ADR-139).
// Parser TypeScriptu 5 slouží jen k syntaktickému čtení, typy se nekontrolují.

export type Source = { file: string; text: string }
export type ImportRef = { spec: string; line: number; names: string[]; typeOnly: boolean }
export type Edge = { from: string; to: string; file: string; line: number }

const SRC_DIR = resolve(import.meta.dirname, '../src')

export function readSources(): Source[] {
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(resolve(dir, e.name)) : e.name.endsWith('.ts') ? [resolve(dir, e.name)] : []))
  return walk(SRC_DIR).map((f) => ({ file: f.slice(SRC_DIR.length + 1).split('\\').join('/'), text: readFileSync(f, 'utf8') }))
}

function parseFile(file: string, text: string): ts.SourceFile {
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
}

const lineOf = (sf: ts.SourceFile, node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1

// Importy, exporty s from, dynamické import() a typy import('...').T. Komentáře a řetězce mimo importy se ignorují.
export function importsOf(file: string, text: string): ImportRef[] {
  const sf = parseFile(file, text)
  const out: ImportRef[] = []
  const visit = (n: ts.Node) => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) {
      const c = n.importClause
      const names: string[] = []
      if (c?.name) names.push('default')
      if (c?.namedBindings) {
        if (ts.isNamespaceImport(c.namedBindings)) names.push('*')
        else for (const e of c.namedBindings.elements) names.push((e.propertyName ?? e.name).text)
      }
      out.push({ spec: n.moduleSpecifier.text, line: lineOf(sf, n.moduleSpecifier), names, typeOnly: !!c?.isTypeOnly })
    } else if (ts.isExportDeclaration(n) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) {
      const names = n.exportClause && ts.isNamedExports(n.exportClause) ? n.exportClause.elements.map((e) => (e.propertyName ?? e.name).text) : ['*']
      out.push({ spec: n.moduleSpecifier.text, line: lineOf(sf, n.moduleSpecifier), names, typeOnly: n.isTypeOnly })
    } else if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword && n.arguments[0] && ts.isStringLiteralLike(n.arguments[0])) {
      out.push({ spec: n.arguments[0].text, line: lineOf(sf, n.arguments[0]), names: ['*'], typeOnly: false })
    } else if (ts.isImportTypeNode(n) && ts.isLiteralTypeNode(n.argument) && ts.isStringLiteral(n.argument.literal)) {
      out.push({ spec: n.argument.literal.text, line: lineOf(sf, n.argument), names: ['*'], typeOnly: true })
    } else if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference) && ts.isStringLiteral(n.moduleReference.expression)) {
      out.push({ spec: n.moduleReference.expression.text, line: lineOf(sf, n.moduleReference.expression), names: ['*'], typeOnly: false })
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return out
}

// Kořeny skládání (registr modulů, spuštění, nástroje) do grafu modulů nepatří.
export function isRoot(file: string): boolean {
  return file === 'modules/index.ts' || file === 'main.ts' || file === 'app.ts' || /^[^/]+-cli\.ts$/.test(file)
}

// Vlastník souboru: id modulu, `platform`, nebo null pro kořeny skládání.
export function ownerOf(file: string): string | null {
  if (isRoot(file)) return null
  const m = /^modules\/([^/]+)\//.exec(file)
  if (m) return m[1]!
  return file.startsWith('platform/') ? 'platform' : null
}

// Soubor, na který relativní import ukazuje (bez přípony), nebo null pro balíček.
export function resolveImport(file: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null
  return posix.join(posix.dirname(file), spec).replace(/\.js$/, '')
}

export function ownerOfTarget(target: string): string | null {
  return ownerOf(`${target}.ts`)
}

export function importEdges(sources: Source[]): Edge[] {
  const edges: Edge[] = []
  for (const s of sources) {
    const from = ownerOf(s.file)
    if (!from) continue
    for (const i of importsOf(s.file, s.text)) {
      const t = resolveImport(s.file, i.spec)
      const to = t ? ownerOfTarget(t) : null
      if (to && to !== from) edges.push({ from, to, file: `src/${s.file}`, line: i.line })
    }
  }
  return edges
}

// Kontroly 1, 2 a 4 z ADR-139 nad zadanou množinou zdrojů. Vrací chyby s modulem, souborem a řádkem.
export function checkImportGraph(sources: Source[], registry: { id: string; dependsOn: string[] }[]): string[] {
  const errors: string[] = []
  const deps = new Map(registry.map((m) => [m.id, new Set(m.dependsOn)]))
  const edges = importEdges(sources)
  // 1. Import modulu do jiného modulu bez dependsOn.
  for (const e of edges) {
    if (e.from === 'platform' || e.to === 'platform') continue
    if (!deps.get(e.from)?.has(e.to)) errors.push(`${e.from}: importuje ${e.to} (${e.file}:${e.line}), dependsOn ho neuvádí`)
  }
  // 4. Platforma neimportuje z modulů.
  for (const e of edges) if (e.from === 'platform' && e.to !== 'platform') errors.push(`platform: importuje modul ${e.to} (${e.file}:${e.line})`)
  // 2. Cyklus v grafu importů mezi moduly.
  const graph = new Map<string, Edge[]>()
  for (const e of edges) if (e.from !== 'platform' && e.to !== 'platform') graph.set(e.from, [...(graph.get(e.from) ?? []), e])
  const state = new Map<string, 'visiting' | 'done'>()
  const visit = (id: string, path: Edge[]) => {
    if (state.get(id) === 'done') return
    if (state.get(id) === 'visiting') {
      const start = path.findIndex((e) => e.from === id)
      const cycle = path.slice(start)
      errors.push(`cyklus importů: ${[...cycle.map((e) => e.from), id].join(' -> ')} (${cycle.map((e) => `${e.file}:${e.line}`).join(', ')})`)
      return
    }
    state.set(id, 'visiting')
    for (const e of graph.get(id) ?? []) visit(e.to, [...path, e])
    state.set(id, 'done')
  }
  for (const id of [...graph.keys()].sort()) visit(id, [])
  return errors
}

// Kontrola 5: registr modulů importuje z modulů jen definice a továrny, ne implementace portů.
export function checkRegistryImports(sources: Source[]): string[] {
  const errors: string[] = []
  for (const s of sources.filter((x) => x.file === 'modules/index.ts')) {
    for (const i of importsOf(s.file, s.text)) {
      const t = resolveImport(s.file, i.spec)
      const to = t ? ownerOfTarget(t) : null
      if (!to || to === 'platform') continue
      for (const n of i.names) if (!/Module$/.test(n)) errors.push(`modules/index.ts: importuje ${n} z modulu ${to} (src/${s.file}:${i.line}), smí jen definici nebo továrnu modulu`)
    }
  }
  return errors
}

// ---------- odkazy na tabulky cizích schémat (ADR-139) ----------

// Jména tabulek `schema.tabulka` z klíčů typu Database v platform/db.ts.
export function tablesOf(dbText: string): string[] {
  const sf = parseFile('platform/db.ts', dbText)
  const out: string[] = []
  sf.forEachChild((n) => {
    if (ts.isTypeAliasDeclaration(n) && n.name.text === 'Database' && ts.isTypeLiteralNode(n.type)) {
      for (const m of n.type.members) if (m.name && ts.isStringLiteral(m.name)) out.push(m.name.text)
    }
  })
  return out
}

type Literal = { text: string; line: number }

// Řetězcové literály a části šablonových literálů (včetně šablon značky sql) a literály v indexovaných typech.
// Komentáře se neberou. Jméno tabulky složené za běhu z proměnných test nezachytí, proto se píše jen jako literál.
function literalsOf(file: string, text: string): Literal[] {
  const sf = parseFile(file, text)
  const out: Literal[] = []
  const visit = (n: ts.Node) => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) {
      out.push({ text: n.text, line: lineOf(sf, n) })
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return out
}

// Tabulky z množiny, na které literál odkazuje. Povoluje alias (`deals.deals as d`) a uvozovky (`"org"."assignments"`).
// Typy událostí jako `settings.role_permissions_changed` nejsou tabulky, protože za jménem tabulky nesmí následovat znak identifikátoru.
export function tableRefs(literal: string, tables: string[]): string[] {
  const plain = literal.replaceAll('"', '')
  return tables.filter((t) => {
    const i = plain.indexOf(t)
    for (let at = i; at >= 0; at = plain.indexOf(t, at + 1)) {
      const before = plain[at - 1]
      const after = plain[at + t.length]
      if ((before === undefined || !/[A-Za-z0-9_.]/.test(before)) && (after === undefined || !/[A-Za-z0-9_]/.test(after))) return true
    }
    return false
  })
}

// Modul smí odkazovat jen na tabulky svého schématu (schéma se jménem modulu, modul bez migrací schéma nemá).
// Platforma, registr, spuštění a nástroje smí odkazovat jen na schéma platform. Výjimka je platform/db.ts, který tabulky deklaruje.
export function checkSchemaRefs(sources: Source[], tables: string[], registry: { id: string; migrations: string | null }[]): string[] {
  const errors: string[] = []
  const own = new Map(registry.map((m) => [m.id, m.migrations === null ? null : m.id]))
  for (const s of sources) {
    if (s.file === 'platform/db.ts') continue
    const owner = ownerOf(s.file)
    const allowed = owner === null || owner === 'platform' ? 'platform' : (own.get(owner) ?? null)
    const who = owner ?? s.file
    for (const l of literalsOf(s.file, s.text)) {
      for (const t of tableRefs(l.text, tables)) {
        if (t.split('.')[0] !== allowed) errors.push(`${who}: odkazuje na tabulku ${t} cizího schématu (src/${s.file}:${l.line})`)
      }
    }
  }
  return errors
}

// ---------- zápis nastavení oznamuje změnu (ADR-136) ----------

// Tabulky, jejichž změna musí zneplatnit cache ve všech podech (ADR-136).
export const SETTINGS_TABLES = ['platform.role_permissions', 'settings.policies', 'platform.feature_flags', 'platform.custom_fields']

const WRITE_METHODS = new Set(['insertInto', 'updateTable', 'deleteFrom', 'mergeInto', 'replaceInto'])

export type SettingsWriteSite = { file: string; line: number; table: string; notified: boolean }

const isFunctionLike = (n: ts.Node): n is ts.FunctionLikeDeclaration =>
  ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n) || ts.isGetAccessor(n) || ts.isSetAccessor(n) || ts.isConstructorDeclaration(n)

function callsSettingsChanged(fn: ts.Node): boolean {
  let found = false
  const visit = (n: ts.Node) => {
    if (found) return
    if (ts.isCallExpression(n)) {
      const e = n.expression
      if ((ts.isIdentifier(e) && e.text === 'settingsChanged') || (ts.isPropertyAccessExpression(e) && e.name.text === 'settingsChanged')) found = true
    }
    ts.forEachChild(n, visit)
  }
  visit(fn)
  return found
}

// Tabulka, do které zápis Kysely (`insertInto('x.y as a')`) nebo SQL text (`UPDATE "x"."y"`) zapisuje.
function writtenTables(n: ts.Node, tables: string[]): string[] {
  if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && WRITE_METHODS.has(n.expression.name.text)) {
    const arg = n.arguments[0]
    if (arg && ts.isStringLiteralLike(arg)) {
      const name = arg.text.replaceAll('"', '').split(/\s+as\s+/i)[0]!.trim()
      return tables.filter((t) => t === name)
    }
  }
  if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) {
    const text = n.text.replaceAll('"', '')
    return tables.filter((t) => new RegExp(`\\b(insert\\s+into|update|delete\\s+from|merge\\s+into)\\s+${t.replace('.', '\\.')}(?![A-Za-z0-9_])`, 'i').test(text))
  }
  return []
}

// Místa zápisu do tabulek nastavení a zda stejná funkce volá settingsChanged.
export function settingsWriteSites(sources: Source[], tables: string[] = SETTINGS_TABLES): SettingsWriteSite[] {
  const out: SettingsWriteSite[] = []
  for (const s of sources) {
    if (s.file === 'platform/db.ts') continue
    const sf = parseFile(s.file, s.text)
    const visit = (n: ts.Node, fn: ts.Node | null) => {
      const scope = isFunctionLike(n) ? n : fn
      for (const table of writtenTables(n, tables)) out.push({ file: `src/${s.file}`, line: lineOf(sf, n), table, notified: scope !== null && callsSettingsChanged(scope) })
      ts.forEachChild(n, (c) => visit(c, scope))
    }
    visit(sf, null)
  }
  return out
}

export function checkSettingsWrites(sources: Source[], tables: string[] = SETTINGS_TABLES): string[] {
  return settingsWriteSites(sources, tables)
    .filter((w) => !w.notified)
    .map((w) => `${w.file}:${w.line}: zápis do ${w.table} bez volání settingsChanged ve stejné funkci (ADR-136)`)
}

// Přístup k deníku výmazů (ADR-148). Zapisovač bucketu deníku vytváří jen spuštění API a používá ho jen modul soukromí,
// čtenáře vytváří jen reapply-erasures a kontrola deníku. Ostatní moduly k deníku nedosáhnou ani přes registr.
export const JOURNAL_ACCESS: Record<string, string[]> = {
  s3ErasureJournalWriter: ['main.ts'],
  s3ErasureJournalReader: ['reapply-erasures-cli.ts', 'erasure-journal-cli.ts'],
  legacyErasureJournal: ['main.ts', 'reapply-erasures-cli.ts', 'erasure-journal-cli.ts'],
  writeJournalEntry: ['modules/privacy/index.ts'],
  migrateLegacyJournal: ['modules/privacy/index.ts'],
  ErasureJournalDeps: ['modules/index.ts', 'modules/privacy/index.ts'],
  ErasureJournalWriter: ['platform/storage.ts'],
  ErasureJournalReader: ['platform/storage.ts'],
  LegacyErasureJournal: ['platform/storage.ts'],
}

export function checkJournalImports(sources: Source[], access: Record<string, string[]> = JOURNAL_ACCESS): string[] {
  const errors: string[] = []
  for (const s of sources) {
    for (const ref of importsOf(s.file, s.text)) {
      const names = ref.names.includes('*') && /(erasure|storage)\.js$/.test(ref.spec) ? Object.keys(access) : ref.names
      for (const name of names) {
        const allowed = access[name]
        if (allowed && !allowed.includes(s.file)) errors.push(`${s.file}: importuje ${name} (src/${s.file}:${ref.line}), deník výmazů smí jen ${allowed.join(', ')}`)
      }
    }
  }
  return errors
}

// Volání sítě mimo bránu odchozích volání (ADR-163). Hlásí každý odkaz na globální fetch v modulech, i globalThis.fetch,
// kromě názvu vlastnosti nebo metody (například outbound.fetch nebo deps.fetch). Výsledek je soubor:řádek.
export function globalFetchUses(sources: Source[]): string[] {
  const out: string[] = []
  for (const s of sources) {
    if (!s.file.startsWith('modules/')) continue
    const sf = parseFile(s.file, s.text)
    const visit = (n: ts.Node) => {
      if (ts.isIdentifier(n) && n.text === 'fetch') {
        const p = n.parent
        const isName =
          (ts.isPropertyAccessExpression(p) && p.name === n && !(ts.isIdentifier(p.expression) && ['globalThis', 'window', 'global'].includes(p.expression.text))) ||
          ((ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isPropertySignature(p) || ts.isMethodSignature(p) || ts.isPropertyDeclaration(p)) && p.name === n)
        if (!isName) out.push(`src/${s.file}:${lineOf(sf, n)}`)
      }
      ts.forEachChild(n, visit)
    }
    visit(sf)
  }
  return out
}

// Soubory, které importují klienta Redisu. Smí jen platforma kvót a brána odchozích volání (ADR-163).
export const REDIS_CLIENT_ACCESS = ['platform/quota.ts', 'platform/outbound.ts']
export function redisClientImports(sources: Source[]): string[] {
  return sources.filter((s) => importsOf(s.file, s.text).some((i) => i.spec === 'redis' || i.spec.startsWith('@redis/'))).map((s) => s.file)
}
