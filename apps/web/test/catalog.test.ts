import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MESSAGES } from './fakeApi'
import { PERMISSIONS, POLICIES } from '../src/api/catalog'

// Každý text UI má klíč v katalogu zdrojového jazyka (ADR-96, ADR-108). Dynamické klíče se ověřují výčtem.
describe('texty UI', () => {
  it('texty pro uživatele neobsahují interní odkazy na rozhodnutí ani položky plánu', () => {
    // Čísla ADR a značky backlogu uživateli nic neříkají, patří do dokumentace a komentářů v kódu.
    const internal = Object.entries(MESSAGES).filter(([, text]) => /\bADR-\d+|\b[A-F]\d{1,2}-K\d+\b/.test(text)).map(([key]) => key)
    expect(internal).toEqual([])
  })

  it('každý klíč t() v kódu je v i18n/messages/cs-CZ.json', () => {
    const files: string[] = []
    const walk = (d: string) => {
      for (const f of readdirSync(d)) {
        const p = join(d, f)
        if (statSync(p).isDirectory()) walk(p)
        else if (/\.tsx?$/.test(p) && !p.endsWith('.d.ts')) files.push(p)
      }
    }
    walk(join(import.meta.dirname, '../src'))
    const missing: string[] = []
    for (const f of files) {
      const src = readFileSync(f, 'utf8')
      for (const m of src.matchAll(/\bt\(\s*'([a-z][a-z0-9_.]*)'/g)) if (!(m[1]! in MESSAGES)) missing.push(`${f}: ${m[1]}`)
      for (const m of src.matchAll(/key: '([a-z][a-z0-9_.]*)'/g)) if (!(m[1]! in MESSAGES)) missing.push(`${f}: ${m[1]}`)
    }
    for (const s of ['active', 'archived']) if (!(`accounts.status_${s}` in MESSAGES)) missing.push(`accounts.status_${s}`)
    for (const s of ['open', 'won', 'lost']) if (!(`deals.status_${s}` in MESSAGES)) missing.push(`deals.status_${s}`)
    // Texty politik podle katalogu z kontraktu, i pro hodnoty výčtů (ADR-74).
    for (const p of POLICIES) {
      for (const k of [`policies.${p.key}.label`, `policies.${p.key}.help`]) if (!(k in MESSAGES)) missing.push(k)
      for (const v of p.enum ?? []) if (!(`policies.value.${p.key}.${v}` in MESSAGES)) missing.push(`policies.value.${p.key}.${v}`)
    }
    for (const p of PERMISSIONS) {
      const key = `permissions.${p.name.replace('crm:', '').replace(':', '.')}`
      if (!(key in MESSAGES)) missing.push(key)
    }
    for (const s of ['done', 'current', 'future']) if (!(`deals.stage_state_${s}` in MESSAGES)) missing.push(`deals.stage_state_${s}`)
    expect(missing).toEqual([])
  })
})
