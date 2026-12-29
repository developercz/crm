import { describe, expect, it } from 'vitest'
import { newSecret, secretKey, sign, signedHeaders, verify } from '../src/index.js'

// Oficiální vektor ze standard-webhooks/standard-webhooks (libraries/go/webhook_test.go, TestWebhookSign, commit 0b7180a).
const VECTOR = {
  secret: 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw',
  id: 'msg_p5jXN8AQM9LWM0D4loKWxJek',
  timestamp: 1614265330,
  body: '{"test": 2432232314}',
  signature: 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=',
}
const AT = new Date(VECTOR.timestamp * 1000)
const headers = (signature = VECTOR.signature, timestamp = String(VECTOR.timestamp)) => ({ 'webhook-id': VECTOR.id, 'webhook-timestamp': timestamp, 'webhook-signature': signature })

describe('Standard Webhooks', () => {
  it('podpis odpovídá oficiálnímu vektoru', () => {
    expect(sign([VECTOR.secret], VECTOR.id, VECTOR.timestamp, VECTOR.body)).toBe(VECTOR.signature)
  })

  it('ověří oficiální vektor a odmítne změněné tělo, id a podpis', () => {
    expect(verify({ secrets: [VECTOR.secret], headers: headers(), body: VECTOR.body, now: AT })).toEqual({ ok: true, id: VECTOR.id, timestamp: VECTOR.timestamp })
    expect(verify({ secrets: [VECTOR.secret], headers: headers(), body: '{"test": 2432232315}', now: AT })).toEqual({ ok: false, reason: 'bad_signature' })
    expect(verify({ secrets: [VECTOR.secret], headers: { ...headers(), 'webhook-id': 'msg_jiny' }, body: VECTOR.body, now: AT }).ok).toBe(false)
    expect(verify({ secrets: [VECTOR.secret], headers: headers('v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLawdd'), body: VECTOR.body, now: AT }).ok).toBe(false)
  })

  it('přijme kterýkoli z více podpisů a kterékoli z více tajemství při rotaci', () => {
    const other = newSecret()
    const both = sign([other, VECTOR.secret], VECTOR.id, VECTOR.timestamp, VECTOR.body)
    expect(both.split(' ')).toHaveLength(2)
    expect(verify({ secrets: [VECTOR.secret], headers: headers(both), body: VECTOR.body, now: AT }).ok).toBe(true)
    expect(verify({ secrets: [newSecret(), VECTOR.secret], headers: headers(), body: VECTOR.body, now: AT }).ok).toBe(true)
    expect(verify({ secrets: [newSecret()], headers: headers(), body: VECTOR.body, now: AT })).toEqual({ ok: false, reason: 'bad_signature' })
  })

  it('odmítne razítko mimo toleranci v obou směrech a toleranci neprodlouží', () => {
    const late = new Date((VECTOR.timestamp + 301) * 1000)
    const early = new Date((VECTOR.timestamp - 301) * 1000)
    expect(verify({ secrets: [VECTOR.secret], headers: headers(), body: VECTOR.body, now: late })).toEqual({ ok: false, reason: 'timestamp_out_of_tolerance' })
    expect(verify({ secrets: [VECTOR.secret], headers: headers(), body: VECTOR.body, now: early })).toEqual({ ok: false, reason: 'timestamp_out_of_tolerance' })
    expect(verify({ secrets: [VECTOR.secret], headers: headers(), body: VECTOR.body, now: late, toleranceSeconds: 3600 }).ok).toBe(false)
    expect(verify({ secrets: [VECTOR.secret], headers: headers(), body: VECTOR.body, now: new Date((VECTOR.timestamp + 60) * 1000), toleranceSeconds: 30 }).ok).toBe(false)
  })

  it('odmítne chybějící hlavičky, neplatné razítko a neplatné tajemství', () => {
    expect(verify({ secrets: [VECTOR.secret], headers: { 'webhook-id': VECTOR.id }, body: VECTOR.body, now: AT })).toEqual({ ok: false, reason: 'missing_headers' })
    expect(verify({ secrets: [VECTOR.secret], headers: headers(VECTOR.signature, '1614265330.5'), body: VECTOR.body, now: AT })).toEqual({ ok: false, reason: 'bad_timestamp' })
    expect(verify({ secrets: ['abc'], headers: headers(), body: VECTOR.body, now: AT })).toEqual({ ok: false, reason: 'bad_secret' })
    expect(verify({ secrets: [], headers: headers(), body: VECTOR.body, now: AT })).toEqual({ ok: false, reason: 'bad_secret' })
    expect(() => secretKey('whsec_!!')).toThrow()
  })

  it('hlavičky odesílatele projdou ověřením nad bajty těla', () => {
    const secret = newSecret()
    const body = Buffer.from(JSON.stringify({ id: 'x', type: 'contact.updated' }))
    const h = signedHeaders([secret], 'msg_1', 1_800_000_000, body)
    expect(verify({ secrets: [secret], headers: h, body, now: new Date(1_800_000_000_000) }).ok).toBe(true)
  })
})
