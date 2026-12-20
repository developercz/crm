import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { BASE_SECURITY_CONF, cspDirective, securityHeaders } from '../e2e/securityHeaders'

// Overlay nahrazují security.conf z image ConfigMapou (ADR-116). Test e2e ověřuje otisky stylů React Aria
// proti nginx/security.conf, proto každé overlay musí mít style-src a script-src stejné jako image (CSP-K1).
const OVERLAYS = join(import.meta.dirname, '../../../deploy/overlays')
const base = securityHeaders(BASE_SECURITY_CONF)['Content-Security-Policy']!

describe('CSP webu v overlay', () => {
  const envs = readdirSync(OVERLAYS)
  it('každé prostředí má vlastní security.conf', () => {
    expect(envs.sort()).toEqual(['dev', 'prod', 'staging'])
  })

  it.each(envs)('%s má style-src a script-src jako image', (env) => {
    const csp = securityHeaders(join(OVERLAYS, env, 'web/security.conf'))['Content-Security-Policy']!
    for (const name of ['style-src', 'script-src']) expect(cspDirective(csp, name)).toEqual(cspDirective(base, name))
  })

  it('style-src nepovoluje unsafe-inline', () => {
    expect(cspDirective(base, 'style-src')).not.toContain("'unsafe-inline'")
  })
})
