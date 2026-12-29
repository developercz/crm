import { AsyncLocalStorage } from 'node:async_hooks'
import type { Db, Tx } from './db.js'
import type { User } from './auth.js'
import type { DataScope, Principal } from './permissions.js'
import { definePort } from './modules.js'

// Integrační klienti (ADR-214). Identitu a tajemství klienta drží Keycloak, registr klientů s oprávněními, rozsahem dat,
// stavem a kvótou vlastní modul integrations. Platforma ho čte přes port, protože klienta pozná hned po ověření tokenu,
// ještě před kvótou a autorizací (ADR-163).

export type IntegrationClientRecord = {
  id: string
  name: string
  keycloakClientId: string
  status: 'active' | 'suspended'
  permissions: string[]
  dataScope: DataScope
  legalEntityId: string
  ownerId: string
  quotaPerMinute: number | null
  quotaBurst: number | null
  dailyLimit: number | null
  serviceAccountSub: string | null
  // Externí účastník výmazu (ADR-232, ADR-233).
  erasureParticipant: boolean
}

// Výsledek rozpoznání tokenu. user je běžný uživatel, client registrovaný klient, unknown token účtu služby nebo azp
// klienta, který v registru není, a subject_mismatch token jiného účtu služby, než jaký CRM pro klienta zná.
export type ClientResolution =
  | { kind: 'user' }
  | { kind: 'client'; client: IntegrationClientRecord }
  | { kind: 'unknown'; clientId: string }
  | { kind: 'subject_mismatch'; client: IntegrationClientRecord }

export type IntegrationClients = {
  // Rozpozná klienta podle azp tokenu a nároku client_id účtu služby. Čte registr při každém požadavku, aby pozastavení
  // platilo od dalšího požadavku bez čekání na zneplatnění cache.
  resolve(db: Db, user: User): Promise<ClientResolution>
  // Je vlastník klienta aktivní uživatel? Klient neaktivního vlastníka je zastavený (ADR-214).
  ownerActive(db: Db, client: IntegrationClientRecord): Promise<boolean>
  // Zapíše čas posledního použití a při prvním použití sváže klienta s účtem služby (sub tokenu).
  touch(db: Db | Tx, client: IntegrationClientRecord, sub: string): Promise<void>
  // Klient podle id z registru, například pro ověření vlastníka pole spravovaného integrací (ADR-235).
  get(db: Db | Tx, id: string): Promise<IntegrationClientRecord | null>
}

// Klíč denního čítače požadavků integračního klienta v platform.quota_daily_usage (ADR-216).
export const INTEGRATION_DAILY_KEY = 'in:integration_requests'

export const integrationClientsPort = definePort<IntegrationClients>('platform', 'integration_clients', { optional: true })

// Principál integračního klienta. Oprávnění jsou jen necitlivá oprávnění operací pro integrace, takže ani chybně uložený
// registr klientovi nedá citlivé oprávnění ani oprávnění mimo operace pro integrace (fail-closed, ADR-215). Rozsah dat
// se počítá vůči vlastníkovi klienta (scopeUserId).
export function clientPrincipal(client: IntegrationClientRecord, user: User, assignable: readonly string[]): Principal {
  const allowed = new Set(assignable)
  const permissions = new Set(client.permissions.filter((p) => allowed.has(p)))
  return {
    id: client.id,
    roles: [],
    displayName: client.name,
    email: null,
    clientId: user.clientId,
    serviceClientId: user.serviceClientId,
    kind: 'client',
    scopeUserId: client.ownerId,
    integrationClient: client,
    permissions,
    scope: client.dataScope,
    has: (p) => permissions.has(p),
  }
}

// Aktér požadavku pro audit a události (ADR-214). Moduly zapisují aktéra jako uživatele s id principála, platforma ho
// u požadavku integračního klienta zapíše jako aktéra typu client na jednom místě, takže žádné místo zápisu nezapomene.
const requestActor = new AsyncLocalStorage<{ clientId: string }>()

export function runAsClient<T>(clientId: string, fn: () => Promise<T>): Promise<T> {
  return requestActor.run({ clientId }, fn)
}

export function actorTypeOf<T extends string>(type: T, id: string | null): T | 'client' {
  const current = requestActor.getStore()
  return current && type === 'user' && id === current.clientId ? 'client' : type
}

// Hlavičky stavu kvóty podle draftu IETF httpapi-ratelimit-headers-12 (ADR-216). V RateLimit-Policy je q kapacita bucketu
// a w doba plného doplnění v sekundách. V RateLimit je a dostupná kvóta a w sekundy do plného doplnění bucketu.
export function rateLimitHeaders(bucket: { capacity: number; perSecond: number }, remaining: number): Record<string, string> {
  const window = Math.max(1, Math.ceil(bucket.capacity / bucket.perSecond))
  const a = Math.max(0, Math.floor(remaining))
  const w = Math.max(0, Math.ceil((bucket.capacity - a) / bucket.perSecond))
  return { 'RateLimit-Policy': `"integration";q=${bucket.capacity};w=${window}`, RateLimit: `"integration";a=${a};w=${w}` }
}
