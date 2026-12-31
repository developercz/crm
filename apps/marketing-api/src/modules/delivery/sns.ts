import { createVerify, X509Certificate } from 'node:crypto'

// Ověření zprávy Amazon SNS (ADR-275) podle docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message.html.
// Přijímá se jen SignatureVersion 2 (SHA256withRSA). Certifikát se stahuje jen z https://sns.<region>.amazonaws.com
// přes bránu odchozích volání s allowlistem a drží se v paměti podu. Podpis SNS dokazuje jen původ v SNS, ne v našem
// účtu, proto se navíc ověří téma (TopicArn) proti tématům tenanta.

export type SnsMessage = {
  Type: 'Notification' | 'SubscriptionConfirmation' | 'UnsubscribeConfirmation'
  MessageId: string
  TopicArn: string
  Message: string
  Timestamp: string
  SignatureVersion: string
  Signature: string
  SigningCertURL: string
  Subject?: string
  Token?: string
  SubscribeURL?: string
}

export type SnsFailure = 'invalid_body' | 'unsupported_signature' | 'untrusted_certificate' | 'bad_signature' | 'stale' | 'unknown_topic'

const TYPES = ['Notification', 'SubscriptionConfirmation', 'UnsubscribeConfirmation'] as const

// Pole podepsaného řetězce podle typu zprávy v pořadí z dokumentace SNS.
const FIELDS: Record<SnsMessage['Type'], (keyof SnsMessage)[]> = {
  Notification: ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type'],
  SubscriptionConfirmation: ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'],
  UnsubscribeConfirmation: ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'],
}

export function stringToSign(m: SnsMessage): string {
  let out = ''
  for (const f of FIELDS[m.Type]) {
    const v = m[f]
    if (v === undefined) {
      if (f === 'Subject') continue
      throw new Error(`chybí ${f}`)
    }
    out += `${f}\n${v}\n`
  }
  return out
}

// Tvar zprávy bez ověření podpisu. Neznámý typ nebo chybějící pole je neplatné tělo.
export function parseSnsMessage(raw: Buffer): SnsMessage | null {
  let m: Record<string, unknown>
  try {
    m = JSON.parse(raw.toString('utf8'))
  } catch {
    return null
  }
  if (!m || typeof m !== 'object' || !TYPES.includes(m.Type as SnsMessage['Type'])) return null
  for (const k of ['MessageId', 'TopicArn', 'Message', 'Timestamp', 'SignatureVersion', 'Signature', 'SigningCertURL']) if (typeof m[k] !== 'string') return null
  if (m.Type !== 'Notification' && (typeof m.Token !== 'string' || typeof m.SubscribeURL !== 'string')) return null
  if (m.Subject !== undefined && typeof m.Subject !== 'string') return null
  return m as unknown as SnsMessage
}

// Adresa služby SNS v regionu: https, přesně host sns.<region>.amazonaws.com, port 443, bez přihlašovacích údajů.
export function isSnsUrl(raw: string, region: string, pathPattern: RegExp): boolean {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return false
  }
  return u.protocol === 'https:' && u.hostname === `sns.${region}.amazonaws.com` && (u.port === '' || u.port === '443') && !u.username && !u.password && !u.hash && pathPattern.test(u.pathname)
}

export const CERT_PATH = /^\/SimpleNotificationService-[A-Za-z0-9]+\.pem$/

export type CertFetcher = (url: string) => Promise<string>

// Cache certifikátů podle adresy s dobou platnosti. Platnost certifikátu se kontroluje při každém ověření.
export class SnsCertificates {
  private readonly cache = new Map<string, { cert: X509Certificate; until: number }>()
  constructor(
    private readonly fetch: CertFetcher,
    private readonly ttlMs = 24 * 3_600_000,
    private readonly now: () => number = Date.now,
  ) {}

  async get(url: string): Promise<X509Certificate> {
    const hit = this.cache.get(url)
    if (hit && hit.until > this.now()) return hit.cert
    const cert = new X509Certificate(await this.fetch(url))
    if (this.cache.size > 50) this.cache.clear()
    this.cache.set(url, { cert, until: this.now() + this.ttlMs })
    return cert
  }
}

export type VerifyInput = { message: SnsMessage; region: string; topics: string[]; now: Date; maxAgeSeconds: number; certificates: SnsCertificates }

// Pořadí kontrol: verze podpisu, téma tenanta, adresa certifikátu, certifikát, podpis a nakonec stáří. Stáří se kontroluje
// až po podpisu, aby nepodepsaná zpráva nic nevyzradila o toleranci.
export async function verifySns(input: VerifyInput): Promise<{ ok: true } | { ok: false; reason: SnsFailure }> {
  const m = input.message
  if (m.SignatureVersion !== '2') return { ok: false, reason: 'unsupported_signature' }
  if (!input.topics.includes(m.TopicArn)) return { ok: false, reason: 'unknown_topic' }
  if (!isSnsUrl(m.SigningCertURL, input.region, CERT_PATH)) return { ok: false, reason: 'untrusted_certificate' }
  if (m.Type !== 'Notification' && !isSnsUrl(m.SubscribeURL!, input.region, /^\/$/)) return { ok: false, reason: 'untrusted_certificate' }
  let cert: X509Certificate
  try {
    cert = await input.certificates.get(m.SigningCertURL)
  } catch {
    return { ok: false, reason: 'untrusted_certificate' }
  }
  const t = input.now.getTime()
  if (Date.parse(cert.validFrom) > t || Date.parse(cert.validTo) < t) return { ok: false, reason: 'untrusted_certificate' }
  const key = cert.publicKey
  if (key.asymmetricKeyType !== 'rsa' || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) return { ok: false, reason: 'untrusted_certificate' }
  let valid = false
  try {
    valid = createVerify('RSA-SHA256').update(stringToSign(m), 'utf8').verify(key, m.Signature, 'base64')
  } catch {
    valid = false
  }
  if (!valid) return { ok: false, reason: 'bad_signature' }
  const ts = Date.parse(m.Timestamp)
  if (Number.isNaN(ts) || Math.abs(t - ts) > input.maxAgeSeconds * 1000) return { ok: false, reason: 'stale' }
  return { ok: true }
}
