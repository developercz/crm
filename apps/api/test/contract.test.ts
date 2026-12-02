import { readFileSync } from 'node:fs'
import { parse } from 'yaml'
import { describe, expect, it } from 'vitest'
import { checkPermissionRules } from '../src/platform/contract.js'
import { CONTRACT_PATH, contract } from './helpers.js'

const raw = () => parse(readFileSync(CONTRACT_PATH, 'utf8'))

describe('pravidla oprávnění v kontraktu (ADR-94)', () => {
  it('platný kontrakt projde', () => {
    expect(checkPermissionRules(raw())).toEqual([])
  })

  it('neznámé rozšíření oprávnění zastaví start', () => {
    const doc = raw()
    doc.paths['/v1/accounts'].get['x-required-permissions-all'] = ['crm:accounts:read']
    expect(checkPermissionRules(doc)).toContain('listAccounts: neznámé rozšíření oprávnění x-required-permissions-all')
  })

  it('prázdný seznam mimo x-authenticated-only zastaví start', () => {
    const doc = raw()
    doc.paths['/v1/accounts'].get['x-required-permissions'] = []
    expect(checkPermissionRules(doc)).toContain('listAccounts: prázdná oprávnění mimo x-authenticated-only')
  })

  it('chybějící x-required-permissions zastaví start', () => {
    const doc = raw()
    delete doc.paths['/v1/accounts'].get['x-required-permissions']
    expect(checkPermissionRules(doc)).toContain('listAccounts: chybí x-required-permissions')
  })

  it('oprávnění mimo katalog zastaví start', () => {
    const doc = raw()
    doc.paths['/v1/accounts'].get['x-required-permissions'] = ['crm:accounts:nonsense']
    expect(checkPermissionRules(doc)).toContain('listAccounts: oprávnění crm:accounts:nonsense není v katalogu')
  })
})

describe('validace podle kontraktu', () => {
  it('odmítne tělo, které neodpovídá schématu', () => {
    const errors = contract.validateBody('createAccount', { name: 'Alfa', ico: '123' })
    expect(errors.map((e) => e.field)).toEqual(expect.arrayContaining(['owner_id', 'ico']))
  })

  it('doplní výchozí limit a převede typ parametru', () => {
    const q: Record<string, unknown> = { limit: '20' }
    expect(contract.validateParams('listAccounts', 'query', q)).toEqual([])
    expect(q.limit).toBe(20)
    const empty: Record<string, unknown> = {}
    contract.validateParams('listAccounts', 'query', empty)
    expect(empty.limit).toBe(50)
  })
})
