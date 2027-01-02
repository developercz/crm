import Fastify, { type FastifyInstance } from 'fastify'
import { sql } from 'kysely'
import type { Db } from './db.js'
import type { Gauge } from './modules.js'
import { countDeadLetters } from './dead-letter.js'
import { sensitiveGrantsTotal } from './users.js'

const BUCKETS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500]
// Latence kontroly příchozí kvóty v sekundách, cíl p99 pod 5 ms (zadání kvót 3.9).
const QUOTA_BUCKETS = [0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1]
// Čekání odchozího volání na token v sekundách (ADR-163).
const WAIT_BUCKETS = [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60]

type Histogram = { buckets: number[]; sum: number; count: number }
const histogram = (bounds: number[]): Histogram => ({ buckets: bounds.map(() => 0), sum: 0, count: 0 })
function record(h: Histogram, bounds: number[], value: number) {
  bounds.forEach((b, i) => {
    if (value <= b) h.buckets[i]! += 1
  })
  h.sum += value
  h.count += 1
}
function renderHistogram(lines: string[], name: string, labels: string, h: Histogram, bounds: number[]) {
  const prefix = labels ? `${labels},` : ''
  bounds.forEach((b, i) => lines.push(`${name}_bucket{${prefix}le="${b}"} ${h.buckets[i]}`))
  lines.push(`${name}_bucket{${prefix}le="+Inf"} ${h.count}`)
  lines.push(`${name}_sum${labels ? `{${labels}}` : ''} ${h.sum}`)
  lines.push(`${name}_count${labels ? `{${labels}}` : ''} ${h.count}`)
}
const inc = (m: Map<string, number>, key: string) => m.set(key, (m.get(key) ?? 0) + 1)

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
  // Kvóty (ADR-163), štítky bez uživatele kvůli kardinalitě (ADR-61). Stav Redisu jen tam, kde je Redis nakonfigurovaný.
  private readonly quotaDecisions = new Map<string, number>()
  private quotaUp: number | null = null
  private readonly quotaErrors = new Map<string, number>()
  private readonly quotaDuration = histogram(QUOTA_BUCKETS)
  private readonly quotaDaily = new Map<string, number>()
  private readonly outbound = new Map<string, number>()
  private readonly outboundThrottledCount = new Map<string, number>()
  private readonly outboundWaits = new Map<string, Histogram>()
  // Přijetí vyhodnocení reportů v podu (ADR-191): ihned, po čekání, nebo odmítnuto po vypršení čekání. A počet běžících.
  private readonly reportAdmissions = new Map<string, number>()
  private reportsRunningNow = 0
  // Integrační klienti (ADR-214, ADR-216) a odchozí webhooky (ADR-218). Štítky jen kódy, bez id klienta a odběru.
  private integrationRequests = 0
  private readonly integrationRejections = new Map<string, number>()
  private readonly webhookAttempts = new Map<string, number>()
  // Položky smazané úklidem technických úložišť podle tabulky (ADR-326). Štítek je jen název tabulky.
  private readonly retentionDeletedCount = new Map<string, number>()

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

  quotaDecision(pool: string, result: string) {
    inc(this.quotaDecisions, `pool="${pool}",result="${result}"`)
  }

  quotaBackendUp(up: boolean) {
    this.quotaUp = up ? 1 : 0
  }

  quotaBackendError(kind: string) {
    inc(this.quotaErrors, `kind="${kind}"`)
  }

  quotaCheckDuration(seconds: number) {
    record(this.quotaDuration, QUOTA_BUCKETS, seconds)
  }

  quotaDailyLimited(quota: string) {
    inc(this.quotaDaily, `quota="${quota}"`)
  }

  outboundRequest(system: string, pool: string, statusClass: string) {
    inc(this.outbound, `system="${system}",pool="${pool}",status_class="${statusClass}"`)
  }

  outboundThrottled(system: string, source: 'local' | 'remote') {
    inc(this.outboundThrottledCount, `system="${system}",source="${source}"`)
  }

  outboundWait(system: string, pool: string, seconds: number) {
    const key = `system="${system}",pool="${pool}"`
    const h = this.outboundWaits.get(key) ?? histogram(WAIT_BUCKETS)
    record(h, WAIT_BUCKETS, seconds)
    this.outboundWaits.set(key, h)
  }

  userStatusCheckFailed(code: string) {
    this.userStatusFailures.set(code, (this.userStatusFailures.get(code) ?? 0) + 1)
  }

  reportAdmission(outcome: 'immediate' | 'queued' | 'rejected') {
    inc(this.reportAdmissions, `outcome="${outcome}"`)
  }

  reportsRunning(count: number) {
    this.reportsRunningNow = count
  }

  integrationRequest() {
    this.integrationRequests += 1
  }

  integrationRejected(reason: string) {
    inc(this.integrationRejections, `reason="${reason}"`)
  }

  // Výsledek pokusu o doručení webhooku: succeeded, nebo kód chyby (timeout, http_5xx, blocked_address a další).
  webhookAttempt(result: string) {
    inc(this.webhookAttempts, `result="${result}"`)
  }

  retentionDeleted(table: string, count: number) {
    const key = `table="${table}"`
    this.retentionDeletedCount.set(key, (this.retentionDeletedCount.get(key) ?? 0) + count)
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
    lines.push('# HELP crm_quota_decisions_total Rozhodnutí příchozí kvóty podle poolu, local je obchvat Redisu lokálním bucketem', '# TYPE crm_quota_decisions_total counter')
    for (const [k, v] of this.quotaDecisions) lines.push(`crm_quota_decisions_total{${k}} ${v}`)
    if (this.quotaUp !== null) lines.push('# HELP crm_quota_backend_up 1 když je jistič Redisu kvót zavřený', '# TYPE crm_quota_backend_up gauge', `crm_quota_backend_up ${this.quotaUp}`)
    lines.push('# TYPE crm_quota_backend_errors_total counter')
    for (const [k, v] of this.quotaErrors) lines.push(`crm_quota_backend_errors_total{${k}} ${v}`)
    lines.push('# TYPE crm_quota_check_duration_seconds histogram')
    renderHistogram(lines, 'crm_quota_check_duration_seconds', '', this.quotaDuration, QUOTA_BUCKETS)
    lines.push('# TYPE crm_quota_daily_limited_total counter')
    for (const [k, v] of this.quotaDaily) lines.push(`crm_quota_daily_limited_total{${k}} ${v}`)
    lines.push('# TYPE crm_outbound_requests_total counter')
    for (const [k, v] of this.outbound) lines.push(`crm_outbound_requests_total{${k}} ${v}`)
    lines.push('# HELP crm_outbound_throttled_total Čekání na vlastní bucket brány (local) a odpovědi 429 nebo 503 zdroje (remote)', '# TYPE crm_outbound_throttled_total counter')
    for (const [k, v] of this.outboundThrottledCount) lines.push(`crm_outbound_throttled_total{${k}} ${v}`)
    lines.push('# TYPE crm_outbound_wait_seconds histogram')
    for (const [k, h] of this.outboundWaits) renderHistogram(lines, 'crm_outbound_wait_seconds', k, h, WAIT_BUCKETS)
    lines.push('# HELP crm_report_admissions_total Přijetí vyhodnocení reportů v podu: ihned, po čekání na pool, odmítnuto 429', '# TYPE crm_report_admissions_total counter')
    for (const [k, v] of this.reportAdmissions) lines.push(`crm_report_admissions_total{${k}} ${v}`)
    lines.push('# HELP crm_report_evaluations_running Vyhodnocení reportů, která v podu právě běží', '# TYPE crm_report_evaluations_running gauge', `crm_report_evaluations_running ${this.reportsRunningNow}`)
    lines.push('# TYPE crm_integration_requests_total counter', `crm_integration_requests_total ${this.integrationRequests}`)
    lines.push('# HELP crm_integration_rejected_total Odmítnuté požadavky integračních klientů podle důvodu', '# TYPE crm_integration_rejected_total counter')
    for (const [k, v] of this.integrationRejections) lines.push(`crm_integration_rejected_total{${k}} ${v}`)
    lines.push('# HELP crm_webhook_attempts_total Pokusy o doručení webhooků podle výsledku', '# TYPE crm_webhook_attempts_total counter')
    for (const [k, v] of this.webhookAttempts) lines.push(`crm_webhook_attempts_total{${k}} ${v}`)
    lines.push('# HELP crm_retention_deleted_total Položky v konečném stavu smazané úklidem podle tabulky', '# TYPE crm_retention_deleted_total counter')
    for (const [k, v] of this.retentionDeletedCount) lines.push(`crm_retention_deleted_total{${k}} ${v}`)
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
// lines jsou další řádky metrik se štítky čtené při každém sběru, například dnešní spotřeba odchozích volání (ADR-163).
export async function buildManagement(db: Db, metrics: Metrics, gauges: Gauge[] = [], handlers: string[] = [], lines: (() => Promise<string[]>)[] = []): Promise<FastifyInstance> {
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
    for (const l of lines) extra.push(...(await l()))
    reply.type('text/plain; version=0.0.4')
    return metrics.render([
      ...extra,
      // Čítač z databáze, každý pod hlásí stejnou hodnotu. Alert CrmSensitiveAccessGranted počítá nárůst maxima přes pody,
      // takže změnu zachytí i při restartu podů (ADR-90, docs/provoz/citliva-opravneni.md).
      '# HELP crm_sensitive_access_grants_total Počet získaných citlivých oprávnění uživatelů, podrobnosti v auditu user.sensitive_access_changed',
      '# TYPE crm_sensitive_access_grants_total counter',
      `crm_sensitive_access_grants_total ${await sensitiveGrantsTotal(db)}`,
      '# TYPE crm_outbox_pending gauge',
      `crm_outbox_pending ${row?.pending ?? 0}`,
      '# HELP crm_inbox_dead Položky inboxu ve stavu dead podle odběratele, přehrávají se nástrojem replay-cli',
      '# TYPE crm_inbox_dead gauge',
      ...[...dead].sort(([a], [b]) => a.localeCompare(b)).map(([h, n]) => `crm_inbox_dead{handler="${h}"} ${n}`),
    ])
  })
  return app
}
