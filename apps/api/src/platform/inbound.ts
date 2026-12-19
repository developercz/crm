import { definePort } from './modules.js'
import { createHash, timingSafeEqual } from 'node:crypto'
import type { Contract } from './contract.js'
import type { Tx } from './db.js'
import type { EventWriter } from './events.js'
import type { ModuleDefinition } from './modules.js'

// Příchozí webhooky na hostu inbound (ADR-25, ADR-29, ADR-141).
// Kódy důvodů odmítnutí jsou jediné, co jde do metriky a logu. Tělo ani hodnota podpisu se nikdy neloguje.
export const INBOUND_REASONS = ['missing_signature', 'bad_signature', 'stale_timestamp', 'source_disabled', 'bad_client_state', 'wrong_host', 'too_large', 'invalid_body', 'module_disabled'] as const
export type InboundReason = (typeof INBOUND_REASONS)[number]

// Známé zdroje. Zdroj se zapíná v konfiguraci až s konektorem, který jeho události zpracuje.
export const INBOUND_SOURCE_NAMES = ['docusign', 'graph', 'eshop', 'telephony'] as const

// Požadavek pro ověřovač. Tělo jsou surové bajty tak, jak přišly, před jakýmkoli parsováním.
export type InboundRequest = {
  operationId: string
  rawBody: Buffer
  headers: Record<string, string | undefined>
  query: Record<string, unknown>
  now: Date
  // Tajemství zdroje z konfigurace, u více hodnot platí kterákoli (rotace klíčů).
  secrets: string[]
  toleranceSeconds: number
}

export type VerifyResult =
  | {
      ok: true
      // Tělo upravené ověřovačem, například Graph bez položek s cizím clientState. Bez něj se parsuje surové tělo.
      body?: unknown
      // Počet zahozených položek dávky, zapíše se do auditu.
      dropped?: number
      // False, když po zahození nezbylo nic k uložení. Odesílatel dostane přesto 202.
      store?: boolean
    }
  | { ok: false; reason: InboundReason }

export type InboundSource = {
  operationId: string
  source: string
  // Stav odpovědi, když je zdroj vypnutý. Graph odpovídá 404, aby vypnutý zdroj nic neprozradil.
  disabledStatus?: 401 | 404
  // Operace odpovídá na dotaz validationToken bez těla (Graph).
  validationToken?: boolean
  // Ověřovač čte X-Timestamp a okno z politiky inbound_timestamp_tolerance_seconds.
  usesTimestamp?: boolean
  verify(req: InboundRequest): VerifyResult
  // Z ověřeného a naparsovaného těla vybere jen pole z povoleného seznamu bez osobních údajů (ADR-142).
  extract(body: unknown, headers: Record<string, string | undefined>): { extract: Record<string, unknown>; senderEventId: string | null }
}

export type InboundStoreInput = {
  tx: Tx
  events: EventWriter
  source: string
  operationId: string
  bodyHash: string
  senderEventId: string | null
  extract: Record<string, unknown>
  correlationId: string
}
// Uloží ověřenou událost a zapíše ji do outboxu v téže transakci. Duplicitu pozná podle otisku těla nebo id odesílatele.
export type InboundStore = (input: InboundStoreInput) => Promise<{ id: string; duplicate: boolean }>
// Port platformy (ADR-139): uložení ověřené příchozí události do inboxu. Implementuje modul inbound.
export const inboundStorePort = definePort<InboundStore>('platform', 'inbound_store')

// Porovnání v konstantním čase bez závislosti na délce vstupu.
export function safeEqual(a: string | Buffer, b: string | Buffer): boolean {
  const ha = createHash('sha256').update(a).digest()
  const hb = createHash('sha256').update(b).digest()
  return timingSafeEqual(ha, hb)
}

export function bodyHash(raw: Buffer): string {
  return createHash('sha256').update(raw).digest('hex')
}

// Vybere z objektu jen uvedené tečkové cesty.
export function pickPaths(source: unknown, paths: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const path of paths) {
    let node: unknown = source
    for (const key of path.split('.')) node = node && typeof node === 'object' ? (node as Record<string, unknown>)[key] : undefined
    if (node === undefined) continue
    const keys = path.split('.')
    let target = out
    for (const key of keys.slice(0, -1)) target = (target[key] ??= {}) as Record<string, unknown>
    target[keys.at(-1)!] = node
  }
  return out
}

// Pokrytí inbound operací kontraktu ověřovači a kontrola zapnutých zdrojů. Chyby zastaví start (ADR-141).
export function checkInbound(
  contract: Contract,
  modules: ModuleDefinition[],
  config: { host: string; sources: string[]; secrets: Record<string, string[]> },
): string[] {
  const errors: string[] = []
  if (!config.host) errors.push('inbound: chybí host inbound')
  const inbound = [...contract.operations.values()].filter((o) => o.inbound)
  const verifiers = new Map<string, InboundSource[]>()
  for (const m of modules) for (const v of m.inboundVerifiers ?? []) verifiers.set(v.operationId, [...(verifiers.get(v.operationId) ?? []), v])
  for (const op of inbound) {
    const found = verifiers.get(op.operationId) ?? []
    if (found.length === 0) errors.push(`${op.operationId}: inbound operace nemá ověřovač podpisu`)
    if (found.length > 1) errors.push(`${op.operationId}: inbound operace má ${found.length} ověřovačů`)
  }
  for (const id of verifiers.keys()) {
    const op = contract.operations.get(id)
    if (!op) errors.push(`${id}: ověřovač patří operaci, která není v kontraktu`)
    else if (!op.inbound) errors.push(`${id}: ověřovač patří operaci, která není inbound`)
  }
  for (const m of modules) {
    for (const id of Object.keys(m.operations)) {
      if (contract.operations.get(id)?.inbound) errors.push(`${id}: inbound operaci implementuje modul ${m.id} přes operations, patří jen do rámce inbound`)
    }
  }
  const known = new Set<string>(INBOUND_SOURCE_NAMES)
  for (const s of config.sources) {
    if (!known.has(s)) errors.push(`inbound: neznámý zdroj ${s}`)
    if (!(config.secrets[s]?.length)) errors.push(`inbound: zapnutý zdroj ${s} nemá tajemství`)
    const connector = modules.some((m) => m.inboundSources?.includes(s) && (m.eventHandlers ?? []).some((h) => h.types.includes('inbound.event_received')))
    if (!connector) errors.push(`inbound: zapnutý zdroj ${s} nemá modul, který odebírá inbound.event_received a zdroj deklaruje`)
  }
  return errors
}
