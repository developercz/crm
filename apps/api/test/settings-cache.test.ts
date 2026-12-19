import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import { storedPolicies } from '../src/platform/policies.js'
import { PermissionService } from '../src/platform/permissions.js'
import type { Db } from '../src/platform/db.js'
import { contract, createTestApp, type TestApp } from './helpers.js'

const DATABASE_URL = process.env.TEST_DATABASE_URL

// Načtení cache souběžné se zneplatněním nesmí uložit stav z doby před změnou (ADR-136).
describe('cache politik a zneplatnění během načítání (ADR-136)', () => {
  it('načtení zahájené před zneplatněním výsledek neuloží', async () => {
    let calls = 0
    let release: (v: Record<string, unknown>) => void = () => {}
    const store = async () => {
      calls += 1
      if (calls === 1) return new Promise<Record<string, unknown>>((r) => (release = r))
      return { deal_level_discount: 'forbidden' }
    }
    const reader = storedPolicies(contract, {} as Db, store, 3600)
    const first = reader.get<string>('deal_level_discount')
    reader.invalidate()
    release({ deal_level_discount: 'allowed' })
    expect(await first).toBe('allowed')
    expect(await reader.get<string>('deal_level_discount')).toBe('forbidden')
    expect(await reader.get<string>('deal_level_discount')).toBe('forbidden')
    expect(calls).toBe(2)
  })

  it('bez zneplatnění platí cache po celou dobu platnosti', async () => {
    let calls = 0
    const reader = storedPolicies(contract, {} as Db, async () => ({ n: ++calls }), 3600)
    await reader.get('n')
    await reader.get('n')
    expect(calls).toBe(1)
    reader.invalidate()
    expect(await reader.get('n')).toBe(2)
  })
})

describe.skipIf(!DATABASE_URL)('cache oprávnění a zneplatnění během načítání (ADR-136)', () => {
  let t: TestApp
  beforeAll(async () => {
    t = await createTestApp(DATABASE_URL!)
  })
  afterAll(async () => {
    await t?.close()
  })

  it('načtení zahájené před zneplatněním výsledek neuloží', async () => {
    const svc = new PermissionService(t.db, contract, 3600)
    const pending = svc.roleHas('bi', 'crm:accounts:read')
    svc.invalidate()
    expect(await pending).toBe(true)
    // Test zapisuje přímo do tabulky, aby změna nešla přes zneplatnění.
    await sql`INSERT INTO platform.role_permissions (role, permissions, version, changed_by) VALUES ('bi', '{}', 2, ${randomUUID()})`.execute(t.db)
    expect(await svc.roleHas('bi', 'crm:accounts:read')).toBe(false)
  })
})
