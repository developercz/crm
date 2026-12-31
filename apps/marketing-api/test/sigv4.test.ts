import { createHash, createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { SignatureV4 } from '@smithy/signature-v4'
import { signRequest } from '../src/modules/delivery/sigv4.js'

// Vlastní podpis SigV4 (ADR-273) proti oficiálnímu testovacímu vektoru AWS a proti referenčnímu podpisovači AWS SDK
// @smithy/signature-v4, který je jen vývojová závislost testu.

const CREDS = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' }
const NOW = new Date('2015-08-30T12:36:00Z')

class Sha256 {
  private readonly h
  constructor(secret?: unknown) {
    this.h = secret ? createHmac('sha256', secret as Buffer) : createHash('sha256')
  }
  update(data: Uint8Array | string) {
    this.h.update(data)
  }
  async digest() {
    return new Uint8Array(this.h.digest())
  }
}

describe('podpis SigV4', () => {
  it('odpovídá testovacímu vektoru AWS get-vanilla', () => {
    const h = signRequest({ method: 'GET', url: new URL('https://example.amazonaws.com/'), headers: {}, body: '', region: 'us-east-1', service: 'service', credentials: CREDS, now: NOW, contentSha256Header: false })
    expect(h.authorization).toBe('AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31')
  })

  const cases: { method: string; url: string; body: string; headers: Record<string, string> }[] = [
    { method: 'POST', url: 'https://email.eu-central-1.amazonaws.com/v2/email/outbound-emails', body: JSON.stringify({ FromEmailAddress: 'Novinky <novinky@news.example.cz>', Content: { Simple: { Subject: { Data: 'Žluťoučký kůň' } } } }), headers: { 'content-type': 'application/json' } },
    { method: 'GET', url: 'https://email.eu-central-1.amazonaws.com/v2/email/identities/news.example.cz', body: '', headers: {} },
    { method: 'GET', url: 'https://email.eu-central-1.amazonaws.com/v2/email/account?b=2&a=1&a=0&x=%C5%BE%20y', body: '', headers: { 'x-custom': '  více   mezer  ' } },
  ]

  for (const [i, c] of cases.entries()) {
    it(`shoduje se s podpisovačem AWS SDK (${i + 1})`, async () => {
      for (const sessionToken of [undefined, 'TOKEN/relace+1==']) {
        const credentials = sessionToken ? { ...CREDS, sessionToken } : CREDS
        const url = new URL(c.url)
        const ours = signRequest({ method: c.method, url, headers: c.headers, body: c.body, region: 'eu-central-1', service: 'ses', credentials, now: new Date('2026-12-31T10:00:00Z') })
        const signer = new SignatureV4({ credentials, region: 'eu-central-1', service: 'ses', sha256: Sha256 as never, applyChecksum: true })
        const query: Record<string, string | string[]> = {}
        for (const [k, v] of url.searchParams) query[k] = k in query ? [query[k]!].flat().concat(v) : v
        const signed = await signer.sign(
          { method: c.method, protocol: 'https:', hostname: url.hostname, path: url.pathname, query, headers: { ...c.headers, host: url.host, 'x-amz-content-sha256': createHash('sha256').update(c.body).digest('hex') }, body: c.body },
          { signingDate: new Date('2026-12-31T10:00:00Z') },
        )
        expect(ours.authorization).toBe(signed.headers.authorization)
      }
    })
  }

  it('podepíše všechny předané hlavičky a nepřebírá cizí Authorization', () => {
    const h = signRequest({ method: 'GET', url: new URL('https://email.eu-central-1.amazonaws.com/v2/email/account'), headers: { Authorization: 'cizí' }, body: '', region: 'eu-central-1', service: 'ses', credentials: CREDS, now: NOW })
    expect(h.authorization).toMatch(/SignedHeaders=host;x-amz-content-sha256;x-amz-date,/)
  })
})
