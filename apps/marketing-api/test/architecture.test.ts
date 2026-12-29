import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { findDestructive, readMigrations } from '../src/platform/migrate.js'
import { MODULE_IDS } from '../src/modules/index.js'
import { MIGRATIONS_DIR, ROOT } from './helpers.js'

// Architektonické testy Marketingu (ADR-37, ADR-222, ADR-240). Běží v CI v úloze marketing.

const SKIP = new Set(['node_modules', 'dist', 'coverage', 'playwright-report', 'test-results', '.vite'])

function files(dir: string, exts = ['.ts', '.tsx', '.mjs', '.js', '.cjs']): string[] {
  const out: string[] = []
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return out
  }
  for (const name of entries) {
    if (SKIP.has(name)) continue
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...files(p, exts))
    else if (exts.some((e) => name.endsWith(e)) && !name.endsWith('.d.ts')) out.push(p)
  }
  return out
}

// Specifikátory importů včetně dynamických, re-exportů a require.
export function importsOf(source: string): string[] {
  const out: string[] = []
  for (const re of [/(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]/g, /import\s*\(\s*['"]([^'"]+)['"]\s*\)/g, /import\s+['"]([^'"]+)['"]/g, /require\s*\(\s*['"]([^'"]+)['"]\s*\)/g]) {
    for (const m of source.matchAll(re)) out.push(m[1]!)
  }
  return out
}

type Area = 'marketing' | 'crm' | 'package' | 'tool' | 'other'
const areaOf = (abs: string): Area => {
  const r = relative(ROOT, abs).replaceAll('\\', '/')
  if (r.startsWith('apps/marketing-')) return 'marketing'
  if (r.startsWith('apps/api/') || r.startsWith('apps/web/') || r === 'apps/api' || r === 'apps/web') return 'crm'
  if (r.startsWith('packages/')) return 'package'
  if (r.startsWith('tools/')) return 'tool'
  return 'other'
}

// Balíčky workspace podle jména a umístění.
const workspacePackages = new Map<string, string>()
for (const group of ['apps', 'packages', 'tools']) {
  for (const name of readdirSync(join(ROOT, group))) {
    try {
      const pkg = JSON.parse(readFileSync(join(ROOT, group, name, 'package.json'), 'utf8')) as { name: string }
      workspacePackages.set(pkg.name, join(ROOT, group, name))
    } catch {
      // Adresář bez package.json není balíček.
    }
  }
}

// Nástroj sestavení v tools/ bez kódu aplikací smí používat i Marketing (generátor typů z kontraktu, ADR-246).
const ALLOWED_TOOLS = new Set(['@crm/api-types'])

function violations(fromAreas: Area[], forbidden: Area[]): string[] {
  const out: string[] = []
  const roots = [...workspacePackages.values()].filter((d) => fromAreas.includes(areaOf(d)))
  for (const root of roots) {
    for (const f of files(root)) {
      // Tento soubor obsahuje ukázky zakázaných importů v testu samotného testu.
      if (f === import.meta.filename) continue
      for (const spec of importsOf(readFileSync(f, 'utf8'))) {
        let target: string | null = null
        if (spec.startsWith('.')) target = resolve(dirname(f), spec)
        else {
          const name = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]!
          const dir = workspacePackages.get(name)
          if (dir) target = dir
          if (ALLOWED_TOOLS.has(name)) continue
        }
        if (target && forbidden.includes(areaOf(target))) out.push(`${relative(ROOT, f)} -> ${spec}`)
      }
    }
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Record<string, Record<string, string> | undefined>
    for (const dep of [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]) {
      const dir = workspacePackages.get(dep)
      if (dir && forbidden.includes(areaOf(dir)) && !ALLOWED_TOOLS.has(dep)) out.push(`${relative(ROOT, root)}/package.json -> ${dep}`)
    }
  }
  return out
}

describe('hranice aplikací (ADR-222)', () => {
  it('Marketing neimportuje nic z apps/api ani apps/web a sdílí jen packages/', () => {
    expect(violations(['marketing'], ['crm', 'tool'])).toEqual([])
  })

  it('CRM neimportuje nic z apps/marketing-*', () => {
    expect(violations(['crm'], ['marketing'])).toEqual([])
  })

  it('sdílené balíčky nezávisí na ničem z apps/', () => {
    expect(violations(['package'], ['crm', 'marketing'])).toEqual([])
  })

  it('test hranice pozná porušení ve všech tvarech importu', () => {
    expect(importsOf(`import { a } from '../../api/src/x.js'\nexport * from "@crm/web"\nconst m = await import('../web/y')\nimport './side'\nrequire('z')`)).toEqual(['../../api/src/x.js', '@crm/web', '../web/y', './side', 'z'])
  })
})

describe('moduly a schémata (ADR-35, ADR-240)', () => {
  const moduleDir = resolve(import.meta.dirname, '../src/modules')

  it('modul přistupuje jen do svého schématu', () => {
    // Skutečné tabulky z migrací. Typy zpráv a událostí (například privacy.erasure_completed) tabulkami nejsou.
    const tables = new Set(readMigrations(MIGRATIONS_DIR, MODULE_IDS).flatMap((m) => [...m.sql.matchAll(/CREATE TABLE ([a-z_]+\.[a-z_]+)/g)].map((x) => x[1]!)))
    expect(tables.size).toBeGreaterThan(20)
    const out: string[] = []
    for (const id of MODULE_IDS) {
      for (const f of files(join(moduleDir, id))) {
        const code = readFileSync(f, 'utf8').replace(/^\s*\/\/.*$/gm, '')
        const refs = [...code.matchAll(/['"`]([a-z_]+\.[a-z_]+)(?:\s+as\s+[a-z_]+)?['"`]/g), ...code.matchAll(/\b(?:FROM|JOIN|INTO|UPDATE|TABLE)\s+([a-z_]+\.[a-z_]+)/gi)].map((m) => m[1]!)
        for (const t of refs) if (tables.has(t) && t.split('.')[0] !== id) out.push(`${relative(ROOT, f)}: ${t}`)
      }
    }
    expect(out).toEqual([])
  })

  it('modul neimportuje vnitřek jiného modulu, jen jeho index s porty', () => {
    const out: string[] = []
    for (const id of MODULE_IDS) {
      for (const f of files(join(moduleDir, id))) {
        for (const spec of importsOf(readFileSync(f, 'utf8'))) {
          const m = /^\.\.\/([a-z_]+)\/(.+)$/.exec(spec)
          if (!m || m[1] === id) continue
          // Výjimka: pomocné funkce účelů (labelOf) používá i modul forms, jsou bez přístupu k datům cizího modulu.
          if (m[2] !== 'index.js' && !(id === 'forms' && spec === '../consent/purposes.js')) out.push(`${relative(ROOT, f)} -> ${spec}`)
        }
      }
    }
    expect(out).toEqual([])
  })

  it('každý modul má migrace ve vlastní složce a migrace jsou jen aditivní', () => {
    const migrations = readMigrations(MIGRATIONS_DIR, MODULE_IDS)
    for (const id of MODULE_IDS) expect(migrations.some((m) => m.module === id)).toBe(true)
    for (const m of migrations) expect(findDestructive(m.sql), `${m.module}/${m.name}`).toEqual([])
    for (const m of migrations.filter((x) => x.module !== 'platform')) {
      for (const s of m.sql.matchAll(/CREATE\s+(?:TABLE|SCHEMA(?:\s+IF\s+NOT\s+EXISTS)?)\s+([a-z_]+)/gi)) expect(s[1], `${m.module}/${m.name}`).toBe(m.module)
    }
  })
})

describe('texty a logy (ADR-110, ADR-161)', () => {
  const catalog = JSON.parse(readFileSync(join(ROOT, 'i18n/marketing/cs-CZ.json'), 'utf8')) as Record<string, string>

  it('každý klíč textu z kódu API je v katalogu a texty pro uživatele nemají odkazy na ADR', () => {
    const missing: string[] = []
    for (const f of files(resolve(import.meta.dirname, '../src'))) {
      const code = readFileSync(f, 'utf8')
      for (const m of code.matchAll(/msg\(\s*[`'"]([a-z][a-z0-9_.]+)[`'"]/g)) if (!(m[1]! in catalog)) missing.push(`${relative(ROOT, f)}: ${m[1]}`)
      for (const m of code.matchAll(/['"]((?:public|api|email)\.[a-z_]+\.[a-z_]+)['"]/g)) if (!(m[1]! in catalog)) missing.push(`${relative(ROOT, f)}: ${m[1]}`)
    }
    expect(missing).toEqual([])
    expect(Object.entries(catalog).filter(([, v]) => /ADR-\d+|\bP\d\b|\bC-M\d/.test(v))).toEqual([])
    expect(Object.values(catalog).filter((v) => v.includes(';'))).toEqual([])
  })

  it('logger API neloguje URL s dotazem ani tělo', () => {
    const app = readFileSync(resolve(import.meta.dirname, '../src/app.ts'), 'utf8')
    expect(app).toContain("req: (req) => ({ id: req.id, method: req.method, route: req.routeOptions?.url })")
    expect(app).not.toMatch(/req\.url\b/)
  })
})
