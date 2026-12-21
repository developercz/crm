import Fastify, { type FastifyInstance } from 'fastify'
import { sql } from 'kysely'
import type { Db } from './db.js'
import type { Gauge } from './modules.js'
import { countDeadLetters } from './dead-letter.js'

const BUCKETS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500]

// Metriky pro Prometheus bez osobních údajů. Štítky jen operationId, stavový kód a typ problému odpovědi.
// Operace mimo kontrakt (neexistující trasa) má štítek operation="unmatched", aby surová URL nevznikla jako štítek.
export class Metrics {
  private readonly requests = new Map<string, number>()
  private readonly inbound = new Map<string, number>()
  private readonly durations = new Map<string, { buckets: number[]; sum: number; count: number }>()
  // Posluchač změn nastavení (ADR-136): stav připojení, zneplatnění cache podle důvodu a nová připojení.
  private listenerConnected = 0
  private readonly invalidations = new Map<string, number>()
  private listenerReconnects = 0
  // Neúspěšné kontroly stavu uživatele v Keycloaku podle kódu chyby (ADR-138).
  private readonly userStatusFailures = new Map<string, number>()
  // Přístupové tokeny odmítnuté kvůli platnosti delší než limit nebo bez iat či exp (ADR-156).
  private rejectedTokens = 0
  // Prostředí DocuSign nasazení a zda je konektor zapnutý, aby monitoring ukázal, proti kterému prostředí pod běží (ADR-144).
  private docusign: { environment: string; enabled: boolean } | null = null

  // problem je typ problem+json odpovědi (slug ProblemError), například module-disabled. Podle něj pravidla SLO
  // rozliší záměrně vypnutý modul od selhání (docs/provoz/observabilita-slo.md). Hodnoty jsou z kódu, ne od klienta.
  observe(operationId: string, status: number, ms: number, problem?: string) {
    const key = `operation="${operationId}",status="${status}"${problem ? `,problem="${problem}"` : ''}`
    this.requests.set(key, (this.requests.get(key) ?? 0) + 1)
    const d = this.durations.get(operationId) ?? { buckets: BUCKETS.map(() => 0), sum: 0, count: 0 }
    BUCKETS.forEach((b, i) => {
      if (ms <= b) d.buckets[i]! += 1
    })
    d.sum += ms / 1000
    d.count += 1
    this.durations.set(operationId, d)
  }

  // Příchozí webhooky podle operace, výsledku a kódu důvodu. Odmítnuté požadavky se počítají, ale neukládají (ADR-141).
  observeInbound(operationId: string, result: 'accepted' | 'duplicate' | 'rejected' | 'error', reason: string) {
    const key = `operation="${operationId}",result="${result}",reason="${reason}"`
    this.inbound.set(key, (this.inbound.get(key) ?? 0) + 1)
  }

  settingsListenerConnected(connected: boolean) {
    this.listenerConnected = connected ? 1 : 0
  }

  settingsInvalidated(reason: string) {
    this.invalidations.set(reason, (this.invalidations.get(reason) ?? 0) + 1)
  }

  settingsListenerReconnected() {
    this.listenerReconnects += 1
  }

  accessTokenRejected() {
    this.rejectedTokens += 1
  }

  docusignEnvironment(environment: string, enabled: boolean) {
    this.docusign = { environment, enabled }
  }

  userStatusCheckFailed(code: string) {
    this.userStatusFailures.set(code, (this.userStatusFailures.get(code) ?? 0) + 1)
  }

  render(extra: string[] = []): string {
    const lines = ['# TYPE crm_http_requests_total counter']
    for (const [k, v] of this.requests) lines.push(`crm_http_requests_total{${k}} ${v}`)
    lines.push('# TYPE crm_inbound_requests_total counter')
    for (const [k, v] of this.inbound) lines.push(`crm_inbound_requests_total{${k}} ${v}`)
    lines.push('# TYPE crm_settings_listener_connected gauge', `crm_settings_listener_connected ${this.listenerConnected}`)
    lines.push('# TYPE crm_settings_cache_invalidations_total counter')
    for (const [reason, v] of this.invalidations) lines.push(`crm_settings_cache_invalidations_total{reason="${reason}"} ${v}`)
    lines.push('# TYPE crm_settings_listener_reconnects_total counter', `crm_settings_listener_reconnects_total ${this.listenerReconnects}`)
    lines.push('# TYPE crm_auth_token_lifetime_rejected_total counter', `crm_auth_token_lifetime_rejected_total ${this.rejectedTokens}`)
    lines.push('# TYPE crm_user_status_check_failures_total counter')
    for (const [code, v] of this.userStatusFailures) lines.push(`crm_user_status_check_failures_total{code="${code}"} ${v}`)
    if (this.docusign) {
      lines.push('# HELP crm_docusign_info Prostředí DocuSign nasazení (demo nebo production) a zapnutí konektoru', '# TYPE crm_docusign_info gauge')
      lines.push(`crm_docusign_info{environment="${this.docusign.environment}",enabled="${this.docusign.enabled}"} 1`)
    }
    lines.push('# TYPE crm_http_request_duration_seconds histogram')
    for (const [op, d] of this.durations) {
      BUCKETS.forEach((b, i) => lines.push(`crm_http_request_duration_seconds_bucket{operation="${op}",le="${b / 1000}"} ${d.buckets[i]}`))
      lines.push(`crm_http_request_duration_seconds_bucket{operation="${op}",le="+Inf"} ${d.count}`)
      lines.push(`crm_http_request_duration_seconds_sum{operation="${op}"} ${d.sum}`)
      lines.push(`crm_http_request_duration_seconds_count{operation="${op}"} ${d.count}`)
    }
    return [...lines, ...extra, ''].join('\n')
  }
}

// Sondy a metriky na odděleném portu mimo API, aby trasy API zůstaly jen z kontraktu (ADR-94, ADR-103).
// handlers jsou názvy odběratelů z registru. crm_inbox_dead má řadu pro každého z nich i s nulou a navíc pro odběratele
// mimo registr, kteří položky dead ještě mají (ADR-135). Názvy odběratelů nejsou osobní údaje.
export async function buildManagement(db: Db, metrics: Metrics, gauges: Gauge[] = [], handlers: string[] = []): Promise<FastifyInstance> {
  const app = Fastify({ logger: false })
  app.get('/healthz', async () => ({ status: 'ok' }))
  app.get('/readyz', async (_req, reply) => {
    try {
      await sql`SELECT 1`.execute(db)
      return { status: 'ready' }
    } catch {
      return reply.status(503).send({ status: 'not-ready' })
    }
  })
  app.get('/metrics', async (_req, reply) => {
    const outbox = await sql<{ pending: string }>`SELECT count(*) AS pending FROM platform.outbox WHERE published_at IS NULL`.execute(db)
    const row = outbox.rows[0]
    const dead = new Map(handlers.map((h) => [h, 0]))
    for (const d of await countDeadLetters(db)) dead.set(d.handler, d.count)
    const extra: string[] = []
    for (const g of gauges) extra.push(`# HELP ${g.name} ${g.help}`, `# TYPE ${g.name} gauge`, `${g.name} ${await g.read(db)}`)
    reply.type('text/plain; version=0.0.4')
    return metrics.render([
      ...extra,
      '# TYPE crm_outbox_pending gauge',
      `crm_outbox_pending ${row?.pending ?? 0}`,
      '# HELP crm_inbox_dead Položky inboxu ve stavu dead podle odběratele, přehrávají se nástrojem replay-cli',
      '# TYPE crm_inbox_dead gauge',
      ...[...dead].sort(([a], [b]) => a.localeCompare(b)).map(([h, n]) => `crm_inbox_dead{handler="${h}"} ${n}`),
    ])
  })
  return app
}
