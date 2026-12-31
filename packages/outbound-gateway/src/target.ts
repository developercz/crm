import { lookup as dnsLookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
import { request as httpsRequest, type RequestOptions } from 'node:https'
import type { TLSSocket } from 'node:tls'

// Cíl odchozího volání na adresu zadanou uživatelem nebo integrací, například odběr webhooků (ADR-217, ADR-218), vyčleněný
// z CRM do sdíleného balíčku (ADR-246). Ochrana proti SSRF má tři vrstvy: statická kontrola adresy (https, port 443, bez
// přihlašovacích údajů a IP literálu, doména z allowlistu), překlad DNS s odmítnutím každé neveřejné adresy a připnutí
// spojení na adresu ověřenou těsně před připojením, takže změna DNS mezi kontrolou a spojením (DNS rebinding) nic neobejde.
// Přesměrování se nikdy nesleduje.

export type TargetError =
  | 'invalid_url'
  | 'scheme_not_https'
  | 'port_not_allowed'
  | 'credentials_in_url'
  | 'fragment_in_url'
  | 'ip_literal'
  | 'domain_not_allowed'
  | 'dns'
  | 'blocked_address'

// Neveřejné rozsahy: privátní, loopback, link-local včetně metadat cloudu (169.254.169.254, fd00:ec2::254), sdílené adresy
// operátora, dokumentační a testovací rozsahy, multicast, rezervované a přechodové rozsahy IPv6, které nesou IPv4 uvnitř.
const BLOCKED = new BlockList()
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  BLOCKED.addSubnet(net, prefix, 'ipv4')
}
for (const [net, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  BLOCKED.addSubnet(net, prefix, 'ipv6')
}

// Je adresa veřejná? IPv4 uvnitř IPv6 (::ffff:a.b.c.d) se posuzuje jako IPv4. Rozsah ::ffff:0:0/96 proto v seznamu není,
// BlockList by podle něj blokoval každou adresu IPv4.
export function isPublicAddress(address: string): boolean {
  const family = isIP(address)
  const v4 = family === 6 ? mappedIPv4(address) : null
  if (v4) return isPublicAddress(v4)
  if (family === 4) return !BLOCKED.check(address, 'ipv4')
  if (family === 6) return !BLOCKED.check(address, 'ipv6')
  return false
}

// IPv4 uvnitř IPv6 ve tvaru ::ffff:a.b.c.d i ::ffff:7f00:1, jinak null.
function mappedIPv4(address: string): string | null {
  let a = address.toLowerCase().replace(/%.*$/, '')
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(a)
  if (dotted) {
    const n = dotted[1]!.split('.').map(Number)
    a = `${a.slice(0, dotted.index)}${((n[0]! << 8) | n[1]!).toString(16)}:${((n[2]! << 8) | n[3]!).toString(16)}`
  }
  const [head, tail] = a.includes('::') ? a.split('::') : [a, null]
  const h = head ? head.split(':') : []
  const t = tail ? tail.split(':') : []
  const groups = tail === null ? h : [...h, ...Array(8 - h.length - t.length).fill('0'), ...t]
  if (groups.length !== 8) return null
  const g = groups.map((x) => parseInt(x || '0', 16))
  if (g.slice(0, 5).some((x) => x !== 0) || g[5] !== 0xffff) return null
  return `${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`
}

// Jména, která nikdy nevedou ven, ani kdyby je allowlist omylem obsahoval.
const INTERNAL_SUFFIXES = ['.local', '.localhost', '.internal', '.svc', '.cluster.local', '.home.arpa', '.lan']

// Doména odpovídá položce allowlistu: přesná doména, nebo *.doména pro poddomény (ne doménu samotnou).
export function domainAllowed(host: string, allowed: string[]): boolean {
  const h = host.toLowerCase()
  return allowed.some((a) => {
    const d = a.toLowerCase()
    return d.startsWith('*.') ? h.endsWith(d.slice(1)) && h.length > d.length - 1 : h === d
  })
}

// Statická kontrola adresy odběru. Vrací normalizovanou URL, nebo kód chyby.
export function checkTargetUrl(raw: string, allowedDomains: string[]): { url: URL } | { error: TargetError } {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return { error: 'invalid_url' }
  }
  if (url.protocol !== 'https:') return { error: 'scheme_not_https' }
  if (url.username || url.password) return { error: 'credentials_in_url' }
  if (url.hash || raw.includes('#')) return { error: 'fragment_in_url' }
  if (url.port && url.port !== '443') return { error: 'port_not_allowed' }
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (isIP(host) || /^[0-9.]+$/.test(host) || /^0x/i.test(host)) return { error: 'ip_literal' }
  const lower = host.toLowerCase().replace(/\.$/, '')
  if (lower === 'localhost' || !lower.includes('.') || INTERNAL_SUFFIXES.some((s) => lower.endsWith(s))) return { error: 'domain_not_allowed' }
  if (!domainAllowed(lower, allowedDomains)) return { error: 'domain_not_allowed' }
  return { url }
}

export type Resolver = (host: string) => Promise<{ address: string; family: number }[]>
export const systemResolver: Resolver = (host) => dnsLookup(host, { all: true, verbatim: true })

// Přeloží jméno a vrátí první adresu jen tehdy, když jsou veřejné všechny adresy. Jediná neveřejná adresa celé jméno
// odmítne, protože jinak by útočník mohl střídat veřejnou a interní odpověď.
export async function resolvePublic(host: string, resolve: Resolver): Promise<{ address: string; family: number } | { error: TargetError }> {
  let addresses: { address: string; family: number }[]
  try {
    addresses = await resolve(host)
  } catch {
    return { error: 'dns' }
  }
  if (!addresses.length) return { error: 'dns' }
  if (addresses.some((a) => !isPublicAddress(a.address))) return { error: 'blocked_address' }
  return addresses[0]!
}

// Chyba doručení s kódem bez textu, do historie a metrik (ADR-142).
export class DeliveryError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

// Připojení k ověřené adrese. V produkci TLS spojení na adresu se jménem serveru pro SNI a ověření certifikátu, v testu
// náhrada, která spojí na lokální testovací server. Ověření adresy proběhne vždy před voláním.
export type Dialer = (target: { address: string; family: number; port: number; servername: string }, options: RequestOptions) => TLSSocket

export type TransportOptions = {
  resolve?: Resolver
  dial?: Dialer
  // Nejvíc bajtů odpovědi, které se přečtou. Zbytek se zahodí a spojení zavře, tělo se nikam neukládá.
  maxResponseBytes?: number
}

// readBody vrátí tělo a hlavičky odpovědi (adaptér API poskytovatele, certifikát SNS, ADR-273 a ADR-275). Bez něj se tělo
// zahodí jako dosud u doručení webhooků. GET nemá tělo požadavku.
export type TransportRequest = { url: URL; method: 'POST' | 'GET'; headers: Record<string, string>; body?: string; timeoutMs: number; signal?: AbortSignal; readBody?: boolean }
export type TransportResponse = { status: number; retryAfter: string | null; headers?: Record<string, string>; body?: Buffer }

// Odeslání jednoho požadavku (například doručení webhooku). Přeložení a kontrola adresy, spojení na tuto adresu (lookup
// vrací jen ji), časový limit na celý pokus, bez sledování přesměrování a s přečtením nejvýš maxResponseBytes. S readBody
// je delší odpověď chyba response_too_large, protože useknuté tělo by adaptér četl špatně. Chyby jsou DeliveryError s kódem.
export function pinnedHttpsTransport(opts: TransportOptions = {}) {
  const resolve = opts.resolve ?? systemResolver
  const maxBytes = opts.maxResponseBytes ?? 64 * 1024
  return async (req: TransportRequest): Promise<TransportResponse> => {
    const host = req.url.hostname.replace(/^\[|\]$/g, '')
    const target = await resolvePublic(host, resolve)
    if ('error' in target) throw new DeliveryError(target.error)
    const port = Number(req.url.port || 443)
    return new Promise<TransportResponse>((resolveP, reject) => {
      let settled = false
      const finish = (fn: () => void) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        fn()
      }
      const options: RequestOptions = {
        method: req.method,
        host,
        port,
        path: `${req.url.pathname}${req.url.search}`,
        servername: isIP(host) ? undefined : host,
        headers: req.body === undefined ? { ...req.headers } : { ...req.headers, 'content-length': String(Buffer.byteLength(req.body)) },
        // Bez agenta, každé doručení má vlastní spojení. S náhradou připojení musí agent chybět úplně, jinak by ji Node nepoužil.
        ...(opts.dial ? {} : { agent: false }),
        // Spojení jen na ověřenou adresu, druhý překlad DNS se nekoná.
        lookup: ((_h: string, o: { all?: boolean }, cb: (...a: unknown[]) => void) =>
          o?.all ? cb(null, [{ address: target.address, family: target.family }]) : cb(null, target.address, target.family)) as unknown as RequestOptions['lookup'],
        ...(opts.dial ? { createConnection: (o: RequestOptions) => opts.dial!({ ...target, port, servername: host }, o) } : {}),
      }
      const request = httpsRequest(options, (res) => {
        const retryAfter = typeof res.headers['retry-after'] === 'string' ? res.headers['retry-after'] : null
        const chunks: Buffer[] = []
        const done = () => {
          if (!req.readBody) return resolveP({ status: res.statusCode ?? 0, retryAfter })
          const headers: Record<string, string> = {}
          for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) headers[k] = Array.isArray(v) ? v.join(', ') : String(v)
          resolveP({ status: res.statusCode ?? 0, retryAfter, headers, body: Buffer.concat(chunks) })
        }
        let read = 0
        res.on('data', (chunk: Buffer) => {
          read += chunk.length
          if (read > maxBytes) {
            res.destroy()
            if (req.readBody) finish(() => reject(new DeliveryError('response_too_large')))
            else finish(() => resolveP({ status: res.statusCode ?? 0, retryAfter }))
            return
          }
          if (req.readBody) chunks.push(chunk)
        })
        res.on('end', () => finish(done))
        res.on('error', () => finish(() => (req.readBody ? reject(new DeliveryError('connection_reset')) : resolveP({ status: res.statusCode ?? 0, retryAfter }))))
      })
      const timer = setTimeout(() => {
        request.destroy()
        finish(() => reject(new DeliveryError('timeout')))
      }, req.timeoutMs)
      request.on('error', (e: NodeJS.ErrnoException) => finish(() => reject(new DeliveryError(errorCode(e)))))
      req.signal?.addEventListener('abort', () => {
        request.destroy()
        finish(() => reject(new DeliveryError('aborted')))
      })
      if (req.body === undefined) request.end()
      else request.end(req.body)
    })
  }
}

function errorCode(e: NodeJS.ErrnoException): string {
  const code = e.code ?? ''
  if (/CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS/i.test(code)) return 'tls'
  if (code === 'ECONNREFUSED') return 'connection_refused'
  if (code === 'ECONNRESET' || code === 'EPIPE') return 'connection_reset'
  if (code === 'ETIMEDOUT') return 'timeout'
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return 'unreachable'
  return 'network'
}
