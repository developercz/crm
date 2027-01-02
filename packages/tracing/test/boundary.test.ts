import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// Jedna implementace trasování (ADR-330, ADR-333). Závislost na OpenTelemetry deklaruje jen tento balíček a kód mimo něj
// API OpenTelemetry neimportuje, takže v aplikacích ani v jiném sdíleném balíčku nevznikne další kopie instrumentace.

const ROOT = resolve(import.meta.dirname, '../../..')
const SELF = resolve(import.meta.dirname, '..')
const SKIP = new Set(['node_modules', 'dist', 'coverage', 'playwright-report', 'test-results', '.vite'])

function sources(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...sources(p))
    else if (/\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(name) && !name.endsWith('.d.ts')) out.push(p)
  }
  return out
}

const workspaces = ['apps', 'packages', 'tools'].flatMap((group) =>
  readdirSync(join(ROOT, group))
    .map((name) => join(ROOT, group, name))
    .filter((dir) => {
      try {
        return statSync(join(dir, 'package.json')).isFile()
      } catch {
        return false
      }
    }),
)

describe('trasování jen v @crm/tracing', () => {
  it('závislost @opentelemetry/* deklaruje jen packages/tracing', () => {
    expect(workspaces.length).toBeGreaterThan(5)
    const found: string[] = []
    for (const dir of workspaces) {
      if (dir === SELF) continue
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, Record<string, string> | undefined>
      for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
        for (const name of Object.keys(pkg[field] ?? {})) if (name.startsWith('@opentelemetry/')) found.push(`${relative(ROOT, dir)} ${field} ${name}`)
      }
    }
    expect(found).toEqual([])
  })

  it('kód mimo packages/tracing neimportuje @opentelemetry/*', () => {
    const found: string[] = []
    for (const dir of workspaces) {
      if (dir === SELF) continue
      for (const file of sources(dir)) {
        if (/['"]@opentelemetry\//.test(readFileSync(file, 'utf8'))) found.push(relative(ROOT, file))
      }
    }
    expect(found).toEqual([])
  })
})
