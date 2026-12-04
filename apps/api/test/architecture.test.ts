import { readFileSync } from 'node:fs'
import { parse } from 'yaml'
import { describe, expect, it } from 'vitest'
import { checkRegistry, migrationOrder, type ModuleDefinition } from '../src/platform/modules.js'
import { findDestructive, readMigrations } from '../src/platform/migrate.js'
import { modules } from '../src/modules/index.js'
import { SEARCH_TYPES } from '../src/platform/search.js'
import { CONTRACT_PATH, MIGRATIONS_DIR, contract } from './helpers.js'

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
    expect(migrationOrder(modules)).toEqual(['platform', 'i18n', 'org', 'settings', 'core', 'deals', 'leads', 'processes', 'tasks', 'access', 'activities', 'dedupe', 'attachments', 'views', 'notifications', 'privacy'])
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

describe('migrace jsou aditivní (ADR-34, ADR-103)', () => {
  it('žádná migrace neobsahuje destruktivní příkaz', () => {
    for (const f of readMigrations(MIGRATIONS_DIR, migrationOrder(modules))) {
      expect(findDestructive(f.sql), `${f.module}/${f.name}`).toEqual([])
    }
  })

  it('kontrola pozná destruktivní příkazy', () => {
    expect(findDestructive('ALTER TABLE a DROP COLUMN b')).not.toEqual([])
    expect(findDestructive('ALTER TABLE a ALTER COLUMN b TYPE int')).not.toEqual([])
    expect(findDestructive('ALTER TABLE a RENAME TO b')).not.toEqual([])
    expect(findDestructive('-- drop table je jen v komentáři\nCREATE TABLE a (id int)')).toEqual([])
  })
})
