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
