import { readFileSync } from 'node:fs'
import { parse } from 'yaml'
import { describe, expect, it } from 'vitest'
import { checkPermissionRules, checkQuotaRules } from '../src/platform/contract.js'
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

  it('x-audit-denied odkazuje na existující parametr cesty a getEmailBody ho má (ADR-149)', () => {
    expect(contract.operations.get('getEmailBody')?.auditDenied).toEqual({ action: 'mail.body_read', entityType: 'activity', entityParam: 'id' })
    const doc = raw()
    doc.paths['/v1/activities/{id}/body'].get['x-audit-denied'].entity_param = 'neexistuje'
    expect(checkPermissionRules(doc)).toContain('getEmailBody: x-audit-denied odkazuje na neexistující parametr cesty neexistuje')
    const doc2 = raw()
    delete doc2.paths['/v1/activities/{id}/body'].get['x-audit-denied'].action
    expect(checkPermissionRules(doc2)).toContain('getEmailBody: x-audit-denied nemá položku action')
  })
})

describe('ceny operací v x-quota-cost (ADR-163)', () => {
  it('platný kontrakt projde a drahé operace mají cenu ze zadání, ostatní 1', () => {
    expect(checkQuotaRules(raw())).toEqual([])
    expect(['getEmailBody', 'searchRecords', 'initAttachmentUpload', 'listAccounts'].map((id) => contract.operations.get(id)!.quotaCost)).toEqual([5, 2, 2, 1])
    expect(contract.maxQuotaCost).toBe(5)
  })

  it('neplatná cena, cena u inbound operace a neznámé rozšíření kvóty zastaví start', () => {
    const doc = raw()
    doc.paths['/v1/accounts'].get['x-quota-cost'] = 0
    doc.paths['/v1/contacts'].get['x-quota-cost'] = 1.5
    doc.paths['/v1/deals'].get['x-quota-weight'] = 2
    const inbound = Object.values<any>(doc.paths).flatMap((item) => Object.values<any>(item)).find((op) => Array.isArray(op?.security) && op.security.length === 0)
    inbound['x-quota-cost'] = 1
    const errors = checkQuotaRules(doc)
    expect(errors).toContain('listAccounts: x-quota-cost musí být kladné celé číslo')
    expect(errors).toContain('listContacts: x-quota-cost musí být kladné celé číslo')
    expect(errors).toContain('listDeals: neznámé rozšíření kvóty x-quota-weight')
    expect(errors).toContain(`${inbound.operationId}: inbound operace s x-quota-cost`)
  })

  it('operace dražší než nejmenší povolená kapacita bucketu zastaví start', () => {
    const doc = raw()
    doc.paths['/v1/accounts'].get['x-quota-cost'] = 6
    expect(checkQuotaRules(doc)).toEqual(['listAccounts: x-quota-cost 6 je vyšší než nejmenší povolená kapacita bucketu 5'])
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

describe('tvar kontraktu', () => {
  // Čárka v popisu uvnitř inline mapy YAML rozdělí mapu a vznikne nesmyslný klíč (oprava ve v1.6).
  it('klíče schémat neobsahují mezery', () => {
    const bad: string[] = []
    const walk = (o: unknown, path: string) => {
      if (Array.isArray(o)) o.forEach((v, i) => walk(v, `${path}[${i}]`))
      else if (o && typeof o === 'object') {
        for (const [k, v] of Object.entries(o)) {
          if (/\s/.test(k)) bad.push(`${path}.${k}`)
          walk(v, `${path}.${k}`)
        }
      }
    }
    walk(raw().components, 'components')
    expect(bad).toEqual([])
  })

  it('pole jen pro čtení se v těle požadavku nevyžadují (OpenAPI 3.1)', () => {
    expect(contract.validateBody('updateMyPreferences', { locale: null })).toEqual([])
  })
})

describe('texty chyb API (ADR-96, ADR-110)', () => {
  it('každý klíč msg() v kódu má text ve zdrojovém jazyce', async () => {
    const { readdirSync, statSync } = await import('node:fs')
    const { join } = await import('node:path')
    const { MESSAGES } = await import('./helpers.js')
    const source = MESSAGES.bundles.get('cs-CZ')!
    const files: string[] = []
    const walk = (d: string) => {
      for (const f of readdirSync(d)) {
        const p = join(d, f)
        if (statSync(p).isDirectory()) walk(p)
        else if (p.endsWith('.ts')) files.push(p)
      }
    }
    walk(join(import.meta.dirname, '../src'))
    const missing: string[] = []
    for (const f of files) {
      const text = readFileSync(f, 'utf8')
      for (const m of text.matchAll(/msg\(\s*'([^']+)'/g)) if (!(m[1]! in source)) missing.push(`${f}: ${m[1]}`)
      // Titulek chyby je text klíče api.problem.<slug> (ProblemError.title). Bez textu by API vrátilo v titulku klíč.
      for (const m of text.matchAll(/new ProblemError\(\s*\d+\s*,\s*'([a-z-]+)'/g)) {
        const key = `api.problem.${m[1]!.replaceAll('-', '_')}`
        if (!(key in source)) missing.push(`${f}: ${key}`)
      }
    }
    expect(missing).toEqual([])
  })
})
