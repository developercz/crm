import { execFileSync } from 'node:child_process'
import { createSign, generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect } from 'node:tls'
import type { Dialer, Resolver } from '@crm/outbound-gateway'
import { stringToSign, type SnsMessage } from '../src/modules/delivery/sns.js'

// Náhradní Amazon SES v2 a SNS pro testy (ADR-273, ADR-275): lokální HTTPS server s certifikátem vlastní testovací CA
// pro jména email.eu-central-1.amazonaws.com a sns.eu-central-1.amazonaws.com. Produkční transport brány se k němu
// připojí náhradou dial až po ověření veřejné adresy, takže allowlist, ochrana proti SSRF a zákaz přesměrování běží
// beze změny. Skutečná AWS se v testech ani v CI nevolá.

export const REGION = 'eu-central-1'
export const SES_HOST = `email.${REGION}.amazonaws.com`
export const SNS_HOST = `sns.${REGION}.amazonaws.com`
export const CERT_URL = `https://${SNS_HOST}/SimpleNotificationService-test0001.pem`
export const TOPIC = `arn:aws:sns:${REGION}:123456789012:mk-default-ses-events`

export type Recorded = { method: string; path: string; headers: Record<string, string>; body: string }
export type Reply = { status: number; headers?: Record<string, string>; body?: string; destroy?: boolean; delayMs?: number }

function run(dir: string, ...args: string[]) {
  execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' })
}

// CA, certifikát serveru pro jména AWS a certifikát podpisu SNS (sns.amazonaws.com) vydaný stejnou CA.
function certificates() {
  const dir = mkdtempSync(join(tmpdir(), 'mk-fake-aws-'))
  run(dir, 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '2', '-subj', '/CN=Marketing test CA')
  run(dir, 'req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key', '-out', 'server.csr', '-subj', `/CN=${SES_HOST}`)
  writeFileSync(join(dir, 'ext.cnf'), `subjectAltName=DNS:${SES_HOST},DNS:${SNS_HOST}\n`)
  run(dir, 'x509', '-req', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'server.crt', '-days', '2', '-extfile', 'ext.cnf')
  run(dir, 'req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'sns.key', '-out', 'sns.csr', '-subj', '/CN=sns.amazonaws.com')
  run(dir, 'x509', '-req', '-in', 'sns.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'sns.crt', '-days', '2')
  const read = (f: string) => readFileSync(join(dir, f), 'utf8')
  const out = { ca: read('ca.crt'), key: read('server.key'), cert: read('server.crt'), snsKey: read('sns.key'), snsCert: read('sns.crt') }
  rmSync(dir, { recursive: true, force: true })
  return out
}

export async function fakeAws() {
  const tls = certificates()
  const received: Recorded[] = []
  const replies: Reply[] = []
  const state = { account: { MaxSendRate: 14, Max24HourSend: 50000, SentLast24Hours: 10 }, identity: { dkim: 'SUCCESS', mailFrom: 'SUCCESS', verified: true } }
  const server: Server = createServer({ key: tls.key, cert: tls.cert }, (req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const headers: Record<string, string> = {}
      for (const [k, v] of Object.entries(req.headers)) headers[k] = Array.isArray(v) ? v.join(',') : String(v)
      const rec = { method: req.method ?? '', path: req.url ?? '', headers, body: Buffer.concat(chunks).toString('utf8') }
      received.push(rec)
      const answer = (r: Reply) => {
        if (r.destroy) return req.socket.destroy()
        res.writeHead(r.status, r.headers ?? {})
        res.end(r.body ?? '')
      }
      const queued = rec.path.startsWith('/v2/email/outbound-emails') ? replies.shift() : undefined
      if (queued) return queued.delayMs ? setTimeout(() => answer(queued), queued.delayMs) : answer(queued)
      if (rec.method === 'POST' && rec.path === '/v2/email/outbound-emails') return answer({ status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ MessageId: `0100-${randomUUID()}` }) })
      if (rec.method === 'GET' && rec.path === '/v2/email/account') return answer({ status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ SendQuota: state.account, SendingEnabled: true, ProductionAccessEnabled: true }) })
      if (rec.method === 'GET' && rec.path.startsWith('/v2/email/identities/')) return answer({ status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ VerifiedForSendingStatus: state.identity.verified, DkimAttributes: { Status: state.identity.dkim, SigningEnabled: true }, MailFromAttributes: { MailFromDomain: 'bounce.news.example.cz', MailFromDomainStatus: state.identity.mailFrom } }) })
      if (rec.method === 'GET' && rec.path === new URL(CERT_URL).pathname) return answer({ status: 200, body: tls.snsCert })
      if (rec.method === 'GET' && rec.path.startsWith('/?Action=ConfirmSubscription')) return answer({ status: 200, body: '<ConfirmSubscriptionResponse/>' })
      return answer({ status: 404 })
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as AddressInfo).port
  const dial: Dialer = (target) => connect({ host: '127.0.0.1', port, servername: target.servername, ca: tls.ca })
  // Veřejné adresy z dokumentačně nepoužívaného, ale veřejného rozsahu. Jiná jména neexistují.
  const resolve: Resolver = async (host) => {
    if (host === SES_HOST || host === SNS_HOST) return [{ address: '52.94.0.10', family: 4 }]
    throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
  }

  // Zpráva SNS podepsaná testovacím klíčem podpisu verzí 2 (SHA256withRSA) nebo 1 (SHA1withRSA).
  const sign = (m: Omit<SnsMessage, 'Signature' | 'SignatureVersion' | 'SigningCertURL'> & { SignatureVersion?: string; SigningCertURL?: string }, key: string = tls.snsKey): SnsMessage => {
    const msg = { SignatureVersion: '2', SigningCertURL: CERT_URL, ...m, Signature: '' } as SnsMessage
    msg.Signature = createSign(msg.SignatureVersion === '1' ? 'RSA-SHA1' : 'RSA-SHA256').update(stringToSign(msg)).sign(key, 'base64')
    return msg
  }
  const notification = (sesEvent: Record<string, unknown>, over: Partial<SnsMessage> = {}) =>
    sign({ Type: 'Notification', MessageId: randomUUID(), TopicArn: TOPIC, Message: JSON.stringify(sesEvent), Timestamp: new Date().toISOString(), ...over })
  const foreignKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

  return {
    received,
    state,
    dial,
    resolve,
    sign,
    notification,
    foreignKey,
    reply: (...r: Reply[]) => replies.push(...r),
    sends: () => received.filter((r) => r.method === 'POST' && r.path === '/v2/email/outbound-emails').map((r) => ({ ...r, json: JSON.parse(r.body) as Record<string, any> })),
    clear() {
      received.length = 0
      replies.length = 0
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  }
}

// Událost SES v publikaci konfigurační sady (eventType) se značkami zprávy.
export function sesEvent(type: 'Send' | 'Delivery' | 'Bounce' | 'Complaint' | 'Reject' | 'DeliveryDelay', o: { providerMessageId: string; messageId?: string; tenantId: string; bounceType?: string; feedbackType?: string }) {
  const now = new Date().toISOString()
  const tags: Record<string, string[]> = { mk_tenant: [o.tenantId], mk_stream: ['bulk'] }
  if (o.messageId) tags.mk_message = [o.messageId]
  const e: Record<string, unknown> = { eventType: type, mail: { timestamp: now, messageId: o.providerMessageId, source: 'novinky@news.example.cz', destination: ['prijemce@example.com'], tags } }
  if (type === 'Bounce') e.bounce = { bounceType: o.bounceType ?? 'Permanent', bounceSubType: 'General', bouncedRecipients: [{ emailAddress: 'prijemce@example.com' }], timestamp: now }
  if (type === 'Complaint') e.complaint = { complainedRecipients: [{ emailAddress: 'prijemce@example.com' }], timestamp: now, ...(o.feedbackType ? { complaintFeedbackType: o.feedbackType } : {}) }
  if (type === 'Delivery') e.delivery = { timestamp: now, recipients: ['prijemce@example.com'] }
  return e
}
