import Fastify, { type FastifyInstance } from 'fastify'

// Metriky pro Prometheus bez osobních údajů a bez vysoké kardinality: žádná adresa, id odběratele ani tenanta (ADR-161, plán oddíl 15).
// Sondy a metriky běží na portu 9000 mimo API, takže pravidlo trasy mimo kontrakt platí bez výjimek (ADR-103).

type Labels = Record<string, string>

const esc = (v: string) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')
const key = (labels: Labels) =>
  Object.keys(labels)
    .sort()
    .map((k) => `${k}="${esc(labels[k]!)}"`)
    .join(',')

class Counter {
  private readonly values = new Map<string, number>()
  constructor(
    readonly name: string,
    readonly help: string,
  ) {}
  inc(labels: Labels = {}, by = 1) {
    const k = key(labels)
    this.values.set(k, (this.values.get(k) ?? 0) + by)
  }
  render(): string[] {
    return [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`, ...[...this.values].map(([k, v]) => `${this.name}${k ? `{${k}}` : ''} ${v}`)]
  }
}

const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]

class Histogram {
  private readonly series = new Map<string, { counts: number[]; sum: number; count: number }>()
  constructor(
    readonly name: string,
    readonly help: string,
  ) {}
  observe(labels: Labels, seconds: number) {
    const k = key(labels)
    const s = this.series.get(k) ?? { counts: BUCKETS.map(() => 0), sum: 0, count: 0 }
    BUCKETS.forEach((b, i) => {
      if (seconds <= b) s.counts[i]! += 1
    })
    s.sum += seconds
    s.count += 1
    this.series.set(k, s)
  }
  render(): string[] {
    const out = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`]
    for (const [k, s] of this.series) {
      const pre = k ? `${k},` : ''
      BUCKETS.forEach((b, i) => out.push(`${this.name}_bucket{${pre}le="${b}"} ${s.counts[i]}`))
      out.push(`${this.name}_bucket{${pre}le="+Inf"} ${s.count}`, `${this.name}_sum${k ? `{${k}}` : ''} ${s.sum}`, `${this.name}_count${k ? `{${k}}` : ''} ${s.count}`)
    }
    return out
  }
}

// Hodnota nastavená kódem, například limity účtu poskytovatele z posledního čtení.
class SetGauge {
  private readonly values = new Map<string, number>()
  constructor(
    readonly name: string,
    readonly help: string,
  ) {}
  set(labels: Labels, value: number) {
    this.values.set(key(labels), value)
  }
  render(): string[] {
    if (!this.values.size) return []
    return [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} gauge`, ...[...this.values].map(([k, v]) => `${this.name}${k ? `{${k}}` : ''} ${v}`)]
  }
}

export class Metrics {
  readonly httpRequests = new Counter('marketing_http_requests_total', 'Odpovědi API podle procesu, operace a stavového kódu')
  readonly httpDuration = new Histogram('marketing_http_request_duration_seconds', 'Doba odpovědi podle procesu a operace')
  readonly inbound = new Counter('marketing_inbound_requests_total', 'Příchozí webhooky podle zdroje a výsledku')
  readonly formSubmissions = new Counter('marketing_form_submissions_total', 'Odeslání formulářů podle výsledku, bez adresy a formuláře')
  readonly consentChanges = new Counter('marketing_consent_changes_total', 'Změny souhlasu podle akce a kanálu')
  readonly journalWrites = new Counter('marketing_journal_writes_total', 'Zápisy do deníků souhlasů a výmazů podle deníku a výsledku')
  readonly queueProcessed = new Counter('marketing_queue_processed_total', 'Zpracované položky inboxu a outboxu podle fronty, typu a výsledku')
  readonly messagesSent = new Counter('marketing_messages_total', 'Zprávy podle druhu a výsledku')
  readonly crmSync = new Counter('marketing_crm_sync_total', 'Synchronizace s CRM podle druhu a výsledku')
  readonly quotaFallback = new Counter('marketing_quota_backend_fallback_total', 'Rozhodnutí kvóty lokálně při nedostupném Valkey')
  readonly tokenRejected = new Counter('marketing_access_token_rejected_total', 'Odmítnuté přístupové tokeny s platností nad limit')
  readonly jobRuns = new Counter('marketing_job_runs_total', 'Běhy úloh workeru podle úlohy a výsledku')
  readonly crmAttributeValues = new Counter('marketing_crm_attribute_values_total', 'Převod hodnot polí CRM na atributy podle výsledku a kódu varování, bez hodnot')
  readonly erasureRequests = new Counter('marketing_erasure_requests_total', 'Žádosti o výmaz v Marketingu podle výsledku')
  readonly providerEvents = new Counter('marketing_provider_events_total', 'Zpracované události poskytovatele e-mailu podle typu, bez adres (ADR-275)')
  readonly deliveryDeduplicated = new Counter('marketing_delivery_deduplicated_total', 'Zprávy, které brána odesílání nezařadila podruhé podle dedupe_key (ADR-276)')
  readonly deliveryUncertainResent = new Counter('marketing_delivery_uncertain_resent_total', 'Nejisté zprávy vrácené do fronty po lhůtě bez události send (ADR-276)')
  readonly warmupTransitions = new Counter('marketing_delivery_warmup_transitions_total', 'Změny stavu hromadného odesílání podle cílového stavu a důvodu (ADR-278)')
  readonly providerAccountErrors = new Counter('marketing_provider_account_errors_total', 'Chyby účtu poskytovatele (pozastavení, přístup, konfigurační sada) podle kódu')
  readonly outboundRequests = new Counter('marketing_outbound_requests_total', 'Odchozí volání brány podle systému, poolu a třídy stavu')
  readonly outboundThrottled = new Counter('marketing_outbound_throttled_total', 'Zdržení odchozích volání bránou podle systému a zdroje limitu')
  readonly outboundWait = new Histogram('marketing_outbound_wait_seconds', 'Čekání odchozích volání na token a semafor podle systému a poolu')
  readonly trackingInstrumented = new Counter('marketing_tracking_instrumented_total', 'Zprávy s měřením podle druhu, jen se souhlasem s měřením (ADR-292)')
  readonly trackingEvents = new Counter('marketing_tracking_events_total', 'Zapsané události měření podle typu a označení human, machine, suspected_bot (ADR-294)')
  readonly trackingSignals = new Counter('marketing_tracking_signals_total', 'Signály rozpoznání strojových událostí podle typu události a signálu (ADR-294)')
  readonly trackingSkipped = new Counter('marketing_tracking_skipped_total', 'Nezapsané události měření podle typu a důvodu (odpojená zpráva, bez souhlasu, kvóta, chyba)')
  readonly trackingRejected = new Counter('marketing_tracking_rejected_total', 'Odmítnuté tokeny a odkazy měření podle důvodu (ADR-293)')
  readonly trackingDetached = new Counter('marketing_tracking_detached_total', 'Zprávy odpojené od odběratele odvoláním souhlasu s měřením nebo výmazem (ADR-295)')
  readonly trackingRetention = new Counter('marketing_tracking_retention_total', 'Zprávy shrnuté a smazané podle uchování (ADR-296)')
  readonly sequenceRuns = new Counter('marketing_sequence_runs_total', 'Vstupy do řad a konce běhů podle události a důvodu, bez odběratelů (ADR-302, ADR-304)')
  readonly sequenceSteps = new Counter('marketing_sequence_steps_total', 'Proběhlé kroky řad podle druhu a výsledku (ADR-305)')
  readonly deliveryFrequencyCapped = new Counter('marketing_delivery_frequency_capped_total', 'Obchodní sdělení odložená stropem zpráv na odběratele podle okna (ADR-309)')
  readonly scoringPoints = new Counter('marketing_scoring_points_total', 'Záznamy bodů skóre podle zdroje a výsledku (awarded, capped, duplicate), bez odběratelů (ADR-310)')
  readonly scoringHandovers = new Counter('marketing_scoring_handovers_total', 'Předání do CRM podle způsobu (create, update) a výsledku nebo kódu zablokování (ADR-313)')
  readonly scoringCrmWrites = new Counter('marketing_scoring_crm_writes_total', 'Zápisy skóre do polí CRM spravovaných integrací podle výsledku (ADR-313)')
  readonly scoringResets = new Counter('marketing_scoring_resets_total', 'Vynulování skóre podle důvodu (ADR-314)')
  readonly providerLimit = new SetGauge('marketing_provider_limit', 'Limity účtu poskytovatele z posledního čtení (per_second, daily, sent_24h)')
  private readonly gauges = new Map<string, { help: string; read: () => Promise<{ labels: Labels; value: number }[]> }>()

  // Metriky brány odchozích volání sdíleného balíčku (ADR-255).
  outbound() {
    return {
      outboundRequest: (system: string, pool: string, statusClass: string) => this.outboundRequests.inc({ system, pool, status: statusClass }),
      outboundThrottled: (system: string, source: 'local' | 'remote') => this.outboundThrottled.inc({ system, source }),
      outboundWait: (system: string, pool: string, seconds: number) => this.outboundWait.observe({ system, pool }, seconds),
    }
  }

  gauge(name: string, help: string, read: () => Promise<{ labels: Labels; value: number }[]>) {
    this.gauges.set(name, { help, read })
  }

  async render(): Promise<string> {
    const lines: string[] = []
    for (const m of [this.httpRequests, this.httpDuration, this.inbound, this.formSubmissions, this.consentChanges, this.journalWrites, this.queueProcessed, this.messagesSent, this.crmSync, this.quotaFallback, this.tokenRejected, this.jobRuns, this.crmAttributeValues, this.erasureRequests, this.providerEvents, this.deliveryDeduplicated, this.deliveryUncertainResent, this.warmupTransitions, this.providerAccountErrors, this.outboundRequests, this.outboundThrottled, this.outboundWait, this.trackingInstrumented, this.trackingEvents, this.trackingSignals, this.trackingSkipped, this.trackingRejected, this.trackingDetached, this.trackingRetention, this.providerLimit, this.sequenceRuns, this.sequenceSteps, this.deliveryFrequencyCapped, this.scoringPoints, this.scoringHandovers, this.scoringCrmWrites, this.scoringResets]) lines.push(...m.render())
    for (const [name, g] of this.gauges) {
      lines.push(`# HELP ${name} ${g.help}`, `# TYPE ${name} gauge`)
      for (const v of await g.read()) lines.push(`${name}${Object.keys(v.labels).length ? `{${key(v.labels)}}` : ''} ${v.value}`)
    }
    return `${lines.join('\n')}\n`
  }
}

// Server sond a metrik. /healthz jen běh procesu, /readyz dostupnost databáze. Valkey připravenost neovlivní (ADR-163 bod 4).
export async function buildManagement(metrics: Metrics, ready: () => Promise<boolean>): Promise<FastifyInstance> {
  const app = Fastify({ logger: false })
  app.get('/healthz', async () => ({ status: 'ok' }))
  app.get('/readyz', async (_req, reply) => ((await ready().catch(() => false)) ? { status: 'ready' } : reply.status(503).send({ status: 'not_ready' })))
  app.get('/metrics', async (_req, reply) => reply.type('text/plain; version=0.0.4').send(await metrics.render()))
  return app
}
