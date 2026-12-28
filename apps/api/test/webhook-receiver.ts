import { execFileSync } from 'node:child_process'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type Server } from 'node:https'
import { connect } from 'node:tls'
import type { AddressInfo } from 'node:net'
import type { Dialer, Resolver } from '../src/platform/webhook-target.js'

// Testovací příjemce webhooků: lokální HTTPS server s certifikátem vlastní testovací CA. Produkční transport se k němu
// připojí přes náhradu připojení (dial), která jen nasměruje už ověřenou veřejnou adresu na lokální server a důvěřuje
// testovací CA. Kontrola adresy, podpis, časový limit i zákaz přesměrování běží beze změny.

export type Received = { headers: Record<string, string>; body: string; path: string }
export type Reply = { status: number; headers?: Record<string, string>; delayMs?: number; body?: string }

// Certifikát CA a serveru pro jména z testu přes openssl. Soubory jsou v dočasném adresáři a po testu se smažou.
function certificates(names: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'crm-webhook-ca-'))
  const run = (...args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' })
  run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '2', '-subj', '/CN=CRM test CA')
  run('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key', '-out', 'server.csr', '-subj', `/CN=${names[0]}`)
  writeFileSync(join(dir, 'ext.cnf'), `subjectAltName=${names.map((n) => `DNS:${n}`).join(',')}\n`)
  run('x509', '-req', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'server.crt', '-days', '2', '-extfile', 'ext.cnf')
  const read = (f: string) => readFileSync(join(dir, f), 'utf8')
  const out = { ca: read('ca.crt'), key: read('server.key'), cert: read('server.crt') }
  rmSync(dir, { recursive: true, force: true })
  return out
}

export async function webhookReceiver(names: string[]) {
  const tls = certificates(names)
  const received: Received[] = []
  const replies: Reply[] = []
  let fallback: Reply = { status: 200 }
  const server: Server = createServer({ key: tls.key, cert: tls.cert }, (req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const headers: Record<string, string> = {}
      for (const [k, v] of Object.entries(req.headers)) headers[k] = Array.isArray(v) ? v.join(',') : String(v)
      received.push({ headers, body: Buffer.concat(chunks).toString('utf8'), path: req.url ?? '' })
      const reply = replies.shift() ?? fallback
      const send = () => {
        res.writeHead(reply.status, reply.headers ?? {})
        res.end(reply.body ?? '')
      }
      if (reply.delayMs) setTimeout(send, reply.delayMs)
      else send()
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as AddressInfo).port

  // Připojení na lokální server se jménem pro SNI a ověřením certifikátu testovací CA.
  const dial: Dialer = (target) => connect({ host: '127.0.0.1', port, servername: target.servername, ca: tls.ca })

  return {
    received,
    dial,
    reply(...r: Reply[]) {
      replies.push(...r)
    },
    setFallback(r: Reply) {
      fallback = r
    },
    clear() {
      received.length = 0
      replies.length = 0
      fallback = { status: 200 }
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  }
}

// Náhrada DNS z tabulky jmen. Hodnota funkce dovolí měnit odpověď mezi voláními (DNS rebinding).
export function fakeResolver(table: Record<string, string[] | (() => string[])>): Resolver & { calls: string[] } {
  const calls: string[] = []
  const resolve = async (host: string) => {
    calls.push(host)
    const entry = table[host]
    const list = typeof entry === 'function' ? entry() : entry
    if (!list) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
    return list.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))
  }
  return Object.assign(resolve, { calls })
}

// Referenční ověření podpisu podle specifikace Standard Webhooks, napsané nezávisle na implementaci CRM:
// podepsaný obsah id.časové_razítko.tělo, klíč je base64 za předponou whsec_, hlavička nese podpisy v1,<base64>
// oddělené mezerou a časové razítko se přijme jen v toleranci 5 minut.
export function verifyStandardWebhook(secret: string, headers: Record<string, string>, body: string, nowSeconds = Math.floor(Date.now() / 1000)): boolean {
  const id = headers['webhook-id']
  const ts = headers['webhook-timestamp']
  const sigs = headers['webhook-signature']
  if (!id || !ts || !sigs) return false
  if (Math.abs(nowSeconds - Number(ts)) > 300) return false
  const key = Buffer.from(secret.split('_')[1]!, 'base64')
  const expected = createHmac('sha256', key).update(`${id}.${ts}.${body}`).digest()
  return sigs.split(' ').some((s) => {
    const [version, value] = s.split(',')
    if (version !== 'v1' || !value) return false
    const given = Buffer.from(value, 'base64')
    return given.length === expected.length && timingSafeEqual(given, expected)
  })
}
