import { createHash, createHmac } from 'node:crypto'

// Podpis požadavků AWS Signature Version 4 (ADR-273). Vlastní implementace místo AWS SDK, protože odchozí volání smí jít
// jen přes bránu odchozích volání s ochranou proti SSRF (ADR-255) a adaptér potřebuje tři operace SES v2. Shodu s
// referenčním podpisovačem @smithy/signature-v4 a s oficiálním testovacím vektorem AWS hlídá test/sigv4.test.ts.

export type AwsCredentials = { accessKeyId: string; secretAccessKey: string; sessionToken?: string }

export type SignInput = {
  method: string
  // Adresa s už zakódovanou cestou a dotazem, jak půjde po síti.
  url: URL
  headers: Record<string, string>
  body: string
  region: string
  service: string
  credentials: AwsCredentials
  now: Date
  // Hlavička x-amz-content-sha256 s otiskem těla, výchozí ano. Bez ní jde ověřit oficiální testovací vektor AWS.
  contentSha256Header?: boolean
}

const sha256hex = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data).digest()

// Kódování podle RFC 3986 jako escapeUri v AWS SDK: nerezervované znaky zůstávají, ostatní jako %XX velkými písmeny.
export const escapeUri = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)

// Kanonická cesta pro služby mimo S3: normalizace segmentů a druhé zakódování už zakódované cesty.
function canonicalPath(path: string): string {
  const segments: string[] = []
  for (const s of path.split('/')) {
    if (!s || s === '.') continue
    if (s === '..') segments.pop()
    else segments.push(s)
  }
  const normalized = `${path.startsWith('/') ? '/' : ''}${segments.join('/')}${segments.length && path.endsWith('/') ? '/' : ''}`
  return escapeUri(normalized).replace(/%2F/g, '/')
}

function canonicalQuery(url: URL): string {
  const pairs: [string, string][] = []
  for (const [k, v] of url.searchParams) pairs.push([escapeUri(k), escapeUri(v)])
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
  return pairs.map(([k, v]) => `${k}=${v}`).join('&')
}

const amzDate = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')

// Vrátí hlavičky požadavku doplněné o host, x-amz-date, x-amz-content-sha256, případně token relace, a Authorization.
// Podepisují se všechny předané hlavičky, proto volající nepředává nic, co by cestou změnil prostředník.
export function signRequest(input: SignInput): Record<string, string> {
  const date = amzDate(input.now)
  const day = date.slice(0, 8)
  const payloadHash = sha256hex(input.body)
  const headers: Record<string, string> = {}
  for (const [k, v] of Object.entries(input.headers)) headers[k.toLowerCase()] = v
  headers.host = input.url.host
  headers['x-amz-date'] = date
  if (input.contentSha256Header !== false) headers['x-amz-content-sha256'] = payloadHash
  if (input.credentials.sessionToken) headers['x-amz-security-token'] = input.credentials.sessionToken
  delete headers.authorization
  const names = Object.keys(headers).sort()
  const canonicalHeaders = names.map((n) => `${n}:${headers[n]!.trim().replace(/\s+/g, ' ')}\n`).join('')
  const signedHeaders = names.join(';')
  const canonicalRequest = [input.method.toUpperCase(), canonicalPath(input.url.pathname), canonicalQuery(input.url), canonicalHeaders, signedHeaders, payloadHash].join('\n')
  const scope = `${day}/${input.region}/${input.service}/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', date, scope, sha256hex(canonicalRequest)].join('\n')
  const kDate = hmac(`AWS4${input.credentials.secretAccessKey}`, day)
  const kSigning = hmac(hmac(hmac(kDate, input.region), input.service), 'aws4_request')
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex')
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
  return headers
}
