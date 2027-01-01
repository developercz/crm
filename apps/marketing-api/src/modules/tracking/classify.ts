import { BlockList, isIPv4, isIPv6 } from 'node:net'

// Rozpoznání strojových otevření a skenerů odkazů (ADR-294). Vstupem jsou jen vlastnosti požadavku v okamžiku události,
// nic z nich se neukládá: IP adresa a user agent slouží jen k rozhodnutí, uloží se výsledek a kódy signálů.
// Rozpoznaná událost se označí (machine u otevření, suspected_bot u kliku), nezahazuje se, aby šlo heuristiky zpětně
// posoudit a přehled ukázal strojové události zvlášť.

export type Signal = 'apple_proxy' | 'prefetch_header' | 'scanner_user_agent' | 'scanner_timing' | 'scanner_burst' | 'head_request'
export type Classification = 'human' | 'machine' | 'suspected_bot'

export type ClassifyRules = {
  // Událost dřív než za tolik sekund od složení zprávy je skener (doručení a lidská reakce trvají déle).
  windowSeconds: number
  // Části user agenta skenerů a nástrojů, porovnávají se bez ohledu na velikost písmen.
  userAgentTokens: string[]
  // Rozsahy adres proxy Apple Mail Privacy Protection.
  appleProxy: BlockList
}

export type RequestFacts = {
  type: 'open' | 'click'
  method: 'GET' | 'HEAD'
  ip: string
  userAgent: string | undefined
  headers: Record<string, string | undefined>
  secondsSinceComposed: number
}

// Hlavičky, kterými prohlížeče a klienti pošty označují přednačtení bez akce uživatele.
const PREFETCH: [string, RegExp][] = [
  ['purpose', /prefetch|preview/i],
  ['sec-purpose', /prefetch|prerender/i],
  ['x-purpose', /prefetch|preview/i],
  ['x-moz', /prefetch/i],
]

// Seznam rozsahů CIDR z politiky. Neplatná položka se přeskočí, schéma politiky ji odmítne už při uložení.
export function blockListOf(cidrs: string[]): BlockList {
  const list = new BlockList()
  for (const c of cidrs) {
    const [net, bits] = c.split('/')
    const prefix = Number(bits)
    if (!net || !Number.isInteger(prefix)) continue
    try {
      if (isIPv4(net) && prefix >= 0 && prefix <= 32) list.addSubnet(net, prefix, 'ipv4')
      else if (isIPv6(net) && prefix >= 0 && prefix <= 128) list.addSubnet(net, prefix, 'ipv6')
    } catch {
      // Neplatný rozsah nic nezablokuje.
    }
  }
  return list
}

// IPv4 zabalená v IPv6 (::ffff:a.b.c.d) se porovná jako IPv4.
export function inList(list: BlockList, ip: string): boolean {
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1]
  if (v4 && isIPv4(v4)) return list.check(v4, 'ipv4')
  if (isIPv4(ip)) return list.check(ip, 'ipv4')
  if (isIPv6(ip)) return list.check(ip, 'ipv6')
  return false
}

export function classify(f: RequestFacts, rules: ClassifyRules): { classification: Classification; signals: Signal[] } {
  const signals: Signal[] = []
  if (f.type === 'click' && f.method === 'HEAD') signals.push('head_request')
  if (f.type === 'open' && inList(rules.appleProxy, f.ip)) signals.push('apple_proxy')
  if (PREFETCH.some(([h, re]) => re.test(f.headers[h] ?? ''))) signals.push('prefetch_header')
  const ua = (f.userAgent ?? '').trim().toLowerCase()
  if (!ua || rules.userAgentTokens.some((t) => t.trim() && ua.includes(t.trim().toLowerCase()))) signals.push('scanner_user_agent')
  if (f.secondsSinceComposed < rules.windowSeconds) signals.push('scanner_timing')
  if (!signals.length) return { classification: 'human', signals }
  return { classification: f.type === 'open' ? 'machine' : 'suspected_bot', signals }
}
