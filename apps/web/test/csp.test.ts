import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { BASE_SECURITY_CONF, cspDirective, permission, securityHeaders, storageOrigins } from '../e2e/securityHeaders'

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

  // Hlasová poznámka: náhled nahrávky z blob: a přehrávač u aktivity z úložiště příloh, mikrofon jen vlastní původ (ADR-169).
  it.each(envs)('%s má media-src image a adresu úložiště a mikrofon jen pro vlastní původ', (env) => {
    const headers = securityHeaders(join(OVERLAYS, env, 'web/security.conf'))
    const csp = headers['Content-Security-Policy']!
    expect(storageOrigins(csp)).toHaveLength(1)
    expect(cspDirective(csp, 'media-src')).toEqual([...cspDirective(base, 'media-src'), ...storageOrigins(csp)])
    expect(permission(headers['Permissions-Policy']!, 'microphone')).toBe('microphone=(self)')
  })

  it('image povoluje média z vlastního původu a blob:, mikrofon jen vlastní původ, kameru ani polohu ne', () => {
    expect(cspDirective(base, 'media-src')).toEqual(["'self'", 'blob:'])
    const policy = securityHeaders(BASE_SECURITY_CONF)['Permissions-Policy']!
    expect([permission(policy, 'microphone'), permission(policy, 'camera'), permission(policy, 'geolocation')]).toEqual(['microphone=(self)', 'camera=()', 'geolocation=()'])
  })

  it('style-src nepovoluje unsafe-inline', () => {
    expect(cspDirective(base, 'style-src')).not.toContain("'unsafe-inline'")
  })
})
