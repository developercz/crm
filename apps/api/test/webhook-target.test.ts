import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { checkTargetUrl, domainAllowed, isPublicAddress, resolvePublic } from '@crm/outbound-gateway'
import { newSecret as newWebhookSecret, sign as signWebhook } from '@crm/standard-webhooks'
import { SecretBox } from '../src/platform/secret-box.js'
import { backoffSeconds } from '../src/modules/webhooks/index.js'
import { fakeResolver, verifyStandardWebhook } from './webhook-receiver.js'

describe('cíl webhooku a ochrana proti SSRF (ADR-218)', () => {
  it('neveřejné adresy IPv4 a IPv6 včetně metadat cloudu a IPv4 uvnitř IPv6 jsou blokované', () => {
    for (const ip of ['10.1.2.3', '127.0.0.1', '169.254.169.254', '172.20.0.1', '192.168.1.1', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '198.18.0.1', '::1', '::', 'fe80::1', 'fd00:ec2::254', 'fc00::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:7f00:1', '0:0:0:0:0:ffff:a9fe:a9fe', '64:ff9b::a00:1', '2002:a00:1::1', '2001:db8::1', 'ff02::1']) {
      expect(isPublicAddress(ip), ip).toBe(false)
    }
    for (const ip of ['93.184.215.14', '8.8.8.8', '2a00:1450:4001:80b::200e', '::ffff:8.8.8.8']) expect(isPublicAddress(ip), ip).toBe(true)
    expect(isPublicAddress('není adresa')).toBe(false)
  })

  it('statická kontrola: jen https na 443, bez přihlašovacích údajů, fragmentu a IP literálu, doména z allowlistu', () => {
    const allowed = ['hooks.example.com', '*.partner.example.net']
    expect('url' in checkTargetUrl('https://hooks.example.com/x?a=1', allowed)).toBe(true)
    expect('url' in checkTargetUrl('https://a.partner.example.net/x', allowed)).toBe(true)
    const err = (u: string) => (checkTargetUrl(u, allowed) as { error: string }).error
    expect(err('http://hooks.example.com/x')).toBe('scheme_not_https')
    expect(err('https://hooks.example.com:8443/x')).toBe('port_not_allowed')
    expect(err('https://user:pw@hooks.example.com/x')).toBe('credentials_in_url')
    expect(err('https://hooks.example.com/x#frag')).toBe('fragment_in_url')
    expect(err('https://127.0.0.1/x')).toBe('ip_literal')
    expect(err('https://[::1]/x')).toBe('ip_literal')
    expect(err('https://2130706433/x')).toBe('ip_literal')
    expect(err('https://0x7f000001/x')).toBe('ip_literal')
    expect(err('https://partner.example.net/x')).toBe('domain_not_allowed')
    expect(err('https://evil.com/x')).toBe('domain_not_allowed')
    expect(err('https://hooks.example.com.evil.com/x')).toBe('domain_not_allowed')
    expect(err('https://localhost/x')).toBe('domain_not_allowed')
    expect(err('https://metadata.google.internal/x')).toBe('domain_not_allowed')
    expect(err('nic')).toBe('invalid_url')
    expect(domainAllowed('x.partner.example.net', ['*.partner.example.net'])).toBe(true)
    expect(domainAllowed('evilpartner.example.net', ['*.partner.example.net'])).toBe(false)
    // Prázdný allowlist nedovolí nic.
    expect((checkTargetUrl('https://hooks.example.com/x', []) as { error: string }).error).toBe('domain_not_allowed')
  })

  it('překlad DNS odmítne jméno, pokud je kterákoli adresa neveřejná', async () => {
    const resolve = fakeResolver({ 'ok.example.com': ['93.184.215.14'], 'mixed.example.com': ['93.184.215.14', '10.0.0.1'], 'meta.example.com': ['fd00:ec2::254'] })
    expect(await resolvePublic('ok.example.com', resolve)).toEqual({ address: '93.184.215.14', family: 4 })
    expect(await resolvePublic('mixed.example.com', resolve)).toEqual({ error: 'blocked_address' })
    expect(await resolvePublic('meta.example.com', resolve)).toEqual({ error: 'blocked_address' })
    expect(await resolvePublic('nic.example.com', resolve)).toEqual({ error: 'dns' })
  })
})

describe('podpis, tajemství a odstup (ADR-218)', () => {
  it('podpis odpovídá referenčnímu ověření Standard Webhooks, během rotace platí oba', () => {
    const a = newWebhookSecret()
    const b = newWebhookSecret()
    expect(a).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/)
    const body = '{"id":"x"}'
    const ts = Math.floor(Date.now() / 1000)
    const headers = (secrets: string[]) => ({ 'webhook-id': 'msg_1', 'webhook-timestamp': String(ts), 'webhook-signature': signWebhook(secrets, 'msg_1', ts, body) })
    expect(verifyStandardWebhook(a, headers([a]), body)).toBe(true)
    expect(verifyStandardWebhook(b, headers([a]), body)).toBe(false)
    expect(verifyStandardWebhook(a, headers([b, a]), body)).toBe(true)
    expect(verifyStandardWebhook(b, headers([b, a]), body)).toBe(true)
    expect(verifyStandardWebhook(a, headers([a]), `${body} `)).toBe(false)
    expect(verifyStandardWebhook(a, headers([a]), body, ts + 600)).toBe(false)
    // Známý vektor ze specifikace Standard Webhooks.
    const spec = signWebhook(['whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw'], 'msg_p5jXN8AQM9LWM0D4loKWxJek', 1614265330, '{"test": 2432232314}')
    expect(spec).toBe('v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=')
  })

  it('šifrování tajemství klíčem ze správce klíčů s rotací klíče', () => {
    const old = new SecretBox([{ id: 'k1', key: randomBytes(32) }])
    const sealed = old.seal('whsec_abc')
    expect(sealed.keyId).toBe('k1')
    expect(sealed.ciphertext).not.toContain('abc')
    const rotated = new SecretBox([{ id: 'k2', key: randomBytes(32) }, { id: 'k1', key: (old as unknown as { keys: Map<string, Buffer> }).keys.get('k1')! }])
    expect(rotated.open(sealed)).toBe('whsec_abc')
    expect(rotated.seal('x').keyId).toBe('k2')
    // Podstrčené id klíče neprojde ověřením.
    expect(() => rotated.open({ keyId: 'k2', ciphertext: sealed.ciphertext })).toThrow()
    expect(() => SecretBox.fromEnv('k1:krátký')).toThrow()
    expect(SecretBox.fromEnv('')).toBeNull()
  })

  it('exponenciální odstup s náhodnou složkou do poloviny a stropem', () => {
    expect(backoffSeconds(1, 30, 3600, () => 0)).toBe(15)
    expect(backoffSeconds(1, 30, 3600, () => 1)).toBe(30)
    expect(backoffSeconds(3, 30, 3600, () => 0.5)).toBe(90)
    expect(backoffSeconds(20, 30, 3600, () => 1)).toBe(3600)
    expect(backoffSeconds(20, 30, 3600, () => 0)).toBe(1800)
  })
})
