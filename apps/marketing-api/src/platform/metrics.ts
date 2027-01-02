import Fastify, { type FastifyInstance } from 'fastify'

// Metriky pro Prometheus bez osobních údajů a bez vysoké kardinality: žádná adresa, id odběratele ani tenanta (ADR-161, plán oddíl 15).
// Sondy a metriky běží na portu 9000 mimo API, takže pravidlo trasy mimo kontrakt platí bez výjimek (ADR-103).

type Labels = Record<string, string>

// Povolený seznam štítků (ADR-161, ADR-321). Každá metrika deklaruje klíče štítků předem a jiný klíč je chyba programu,
// kterou zachytí test. Hodnota štítku je kód z omezeného výčtu: řetězec mimo tvar kódu, UUID, e-mailová adresa, IP adresa
// nebo URL se nahradí hodnotou invalid, takže osobní údaj ani identifikátor záznamu se do metriky nedostane ani chybou
// volajícího. Počet řad jedné metriky má strop MAX_SERIES, další kombinace se sečtou do řady s hodnotami overflow.
export const MAX_SERIES = 200

// Povolené klíče štítků. Každý má omezený výčet hodnot daný kódem (operationId kontraktu, druh zprávy, kód chyby
// poskytovatele, název úlohy). Nový klíč se přidává sem, do dokumentace docs/marketing/provoz/observabilita.md a do testu
// s odůvodněním, proč nenese osobní údaj a nemá neomezenou kardinalitu. Metrika s jiným klíčem nevznikne.
export const ALLOWED_LABELS = [
  'action', 'channel', 'check', 'classification', 'client', 'code', 'event', 'job', 'journal', 'kind', 'loop', 'measure', 'method', 'metric',
  'mode', 'operation', 'outcome', 'pool', 'process', 'queue', 'reason', 'signal', 'source', 'state', 'status', 'stream', 'system', 'to', 'type', 'window',
] as const
const CODE_VALUE = /^[A-Za-z0-9_.:+-]{1,64}$/
const UUID_LIKE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
const IP_LIKE = /^\d{1,3}(\.\d{1,3}){3}$|:.*:/

export function labelValue(v: string): string {
  if (!CODE_VALUE.test(v) || UUID_LIKE.test(v) || IP_LIKE.test(v)) return 'invalid'
  return v
}

const esc = (v: string) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')
const key = (labels: Labels) =>
  Object.keys(labels)
    .sort()
    .map((k) => `${k}="${esc(labels[k]!)}"`)
    .join(',')

export type MetricType = 'counter' | 'gauge' | 'histogram'
export type MetricSpec = { name: string; type: MetricType; help: string; labels: readonly string[] }

abstract class Metric<V> {
  protected readonly values = new Map<string, V>()
  constructor(
    readonly name: string,
    readonly help: string,
    readonly labels: readonly string[],
    readonly type: MetricType,
  ) {
    if (!/^marketing_[a-z0-9_]+$/.test(name)) throw new Error(`Metrika ${name} nemá prefix marketing_`)
    for (const l of labels) if (!(ALLOWED_LABELS as readonly string[]).includes(l)) throw new Error(`Štítek ${l} metriky ${name} není v povoleném seznamu`)
  }

  spec(): MetricSpec {
    return { name: this.name, type: this.type, help: this.help, labels: this.labels }
  }

  // Klíč řady po kontrole klíčů, úpravě hodnot a stropu řad.
  protected seriesKey(input: Labels): string {
    const given = Object.keys(input).sort()
    const declared = [...this.labels].sort()
    if (given.length !== declared.length || given.some((k, i) => k !== declared[i])) throw new Error(`Metrika ${this.name} má štítky ${declared.join(', ')}, dostala ${given.join(', ')}`)
    const clean: Labels = {}
    for (const k of declared) clean[k] = labelValue(String(input[k]))
    const k = key(clean)
    if (this.values.has(k) || this.values.size < MAX_SERIES) return k
    return key(Object.fromEntries(declared.map((l) => [l, 'overflow'])))
  }
}

class Counter extends Metric<number> {
  constructor(name: string, help: string, labels: readonly string[] = []) {
    super(name, help, labels, 'counter')
  }
  inc(labels: Labels = {}, by = 1) {
    const k = this.seriesKey(labels)
    this.values.set(k, (this.values.get(k) ?? 0) + by)
  }
  render(): string[] {
    return [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`, ...[...this.values].map(([k, v]) => `${this.name}${k ? `{${k}}` : ''} ${v}`)]
  }
}

// Koše odpovědí API a krátkých volání v sekundách.
const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]
// Koše zpoždění ve frontách a předání v sekundách od sekundy po den. Hranice 60, 300, 900 a 3600 jsou prahy SLO (ADR-320).
export const DELAY_BUCKETS = [1, 5, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 21600, 86400]

class Histogram extends Metric<{ counts: number[]; sum: number; count: number }> {
  constructor(
    name: string,
    help: string,
    labels: readonly string[] = [],
    private readonly buckets: number[] = BUCKETS,
  ) {
    super(name, help, labels, 'histogram')
  }
  observe(labels: Labels, seconds: number) {
    const k = this.seriesKey(labels)
    const s = this.values.get(k) ?? { counts: this.buckets.map(() => 0), sum: 0, count: 0 }
    this.buckets.forEach((b, i) => {
      if (seconds <= b) s.counts[i]! += 1
    })
    s.sum += seconds
    s.count += 1
    this.values.set(k, s)
  }
  render(): string[] {
    const out = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`]
    for (const [k, s] of this.values) {
      const pre = k ? `${k},` : ''
      this.buckets.forEach((b, i) => out.push(`${this.name}_bucket{${pre}le="${b}"} ${s.counts[i]}`))
      out.push(`${this.name}_bucket{${pre}le="+Inf"} ${s.count}`, `${this.name}_sum${k ? `{${k}}` : ''} ${s.sum}`, `${this.name}_count${k ? `{${k}}` : ''} ${s.count}`)
    }
    return out
  }
}

// Hodnota nastavená kódem, například limity účtu poskytovatele z posledního čtení nebo čas posledního průchodu smyčky.
class SetGauge extends Metric<number> {
  constructor(name: string, help: string, labels: readonly string[] = []) {
    super(name, help, labels, 'gauge')
  }
  set(labels: Labels, value: number) {
    this.values.set(this.seriesKey(labels), value)
  }
  render(): string[] {
    if (!this.values.size) return []
    return [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} gauge`, ...[...this.values].map(([k, v]) => `${this.name}${k ? `{${k}}` : ''} ${v}`)]
  }
}

// Ukazatel čtený při sběru, například délka fronty z databáze. Čtení, které selže, řadu vynechá a zvýší
// marketing_metrics_read_errors_total, takže pomalá nebo nedostupná databáze nezastaví celý sběr.
class ReadGauge extends Metric<number> {
  constructor(
    name: string,
    help: string,
    labels: readonly string[],
    readonly read: () => Promise<{ labels: Labels; value: number }[]>,
  ) {
    super(name, help, labels, 'gauge')
  }
  async collect(): Promise<string[]> {
    this.values.clear()
    for (const v of await this.read()) this.values.set(this.seriesKey(v.labels), v.value)
    return [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} gauge`, ...[...this.values].map(([k, v]) => `${this.name}${k ? `{${k}}` : ''} ${v}`)]
  }
}

export type GaugeSpec = { name: string; help: string; labels: readonly string[]; read: () => Promise<{ labels: Labels; value: number }[]> }

export class Metrics {
  readonly httpRequests = new Counter('marketing_http_requests_total', 'Odpovědi API podle procesu, operace a stavového kódu', ['process', 'operation', 'status'])
  readonly httpDuration = new Histogram('marketing_http_request_duration_seconds', 'Doba odpovědi podle procesu a operace', ['process', 'operation'])
  readonly inbound = new Counter('marketing_inbound_requests_total', 'Příchozí webhooky podle zdroje a výsledku', ['source', 'outcome', 'reason'])
  readonly formSubmissions = new Counter('marketing_form_submissions_total', 'Odeslání formulářů podle výsledku, bez adresy a formuláře', ['outcome'])
  readonly consentChanges = new Counter('marketing_consent_changes_total', 'Změny souhlasu podle akce a kanálu', ['action', 'channel'])
  readonly journalWrites = new Counter('marketing_journal_writes_total', 'Zápisy do deníků souhlasů a výmazů podle deníku a výsledku', ['journal', 'outcome'])
  readonly queueProcessed = new Counter('marketing_queue_processed_total', 'Zpracované položky inboxu a outboxu podle fronty, typu a výsledku', ['queue', 'type', 'outcome'])
  readonly messagesSent = new Counter('marketing_messages_total', 'Zprávy podle druhu a výsledku', ['kind', 'stream', 'outcome'])
  readonly crmSync = new Counter('marketing_crm_sync_total', 'Synchronizace s CRM podle druhu a výsledku', ['kind', 'outcome'])
  readonly crmRequests = new Counter('marketing_crm_requests_total', 'Volání veřejného API CRM podle metody a stavu (třída 2xx, 4xx, 5xx, přesně 429 a error bez odpovědi), ADR-321', ['method', 'status'])
  readonly quotaFallback = new Counter('marketing_quota_backend_fallback_total', 'Rozhodnutí kvóty lokálně při nedostupném Valkey')
  readonly tokenRejected = new Counter('marketing_access_token_rejected_total', 'Odmítnuté přístupové tokeny s platností nad limit')
  readonly jobRuns = new Counter('marketing_job_runs_total', 'Běhy úloh workeru podle úlohy a výsledku', ['job', 'outcome'])
  readonly crmAttributeValues = new Counter('marketing_crm_attribute_values_total', 'Převod hodnot polí CRM na atributy podle výsledku a kódu varování, bez hodnot', ['outcome', 'code'])
  readonly erasureRequests = new Counter('marketing_erasure_requests_total', 'Žádosti o výmaz v Marketingu podle výsledku', ['outcome'])
  readonly providerEvents = new Counter('marketing_provider_events_total', 'Zpracované události poskytovatele e-mailu podle typu, bez adres (ADR-275)', ['type'])
  readonly providerEventDelay = new Histogram('marketing_provider_event_delay_seconds', 'Zpoždění zpracování události poskytovatele od jejího vzniku u poskytovatele podle typu (ADR-320)', ['type'], DELAY_BUCKETS)
  readonly deliveryDeduplicated = new Counter('marketing_delivery_deduplicated_total', 'Zprávy, které brána odesílání nezařadila podruhé podle dedupe_key (ADR-276)', ['kind'])
  readonly deliveryUncertainResent = new Counter('marketing_delivery_uncertain_resent_total', 'Nejisté zprávy vrácené do fronty po lhůtě bez události send (ADR-276)')
  readonly deliverySendDelay = new Histogram('marketing_delivery_send_delay_seconds', 'Doba od zařazení zprávy do brány odesílání po přijetí poskytovatelem podle proudu, u hromadných včetně záměrných odkladů (ADR-320)', ['stream'], DELAY_BUCKETS)
  readonly deliveryProviderDuration = new Histogram('marketing_delivery_provider_duration_seconds', 'Doba volání poskytovatele při odeslání zprávy včetně čekání v bráně odchozích volání podle proudu', ['stream'])
  readonly warmupTransitions = new Counter('marketing_delivery_warmup_transitions_total', 'Změny stavu hromadného odesílání podle cílového stavu a důvodu (ADR-278)', ['to', 'reason'])
  readonly providerAccountErrors = new Counter('marketing_provider_account_errors_total', 'Chyby účtu poskytovatele (pozastavení, přístup, konfigurační sada) podle kódu', ['code'])
  readonly outboundRequests = new Counter('marketing_outbound_requests_total', 'Odchozí volání brány podle systému, poolu a třídy stavu', ['system', 'pool', 'status'])
  readonly outboundThrottled = new Counter('marketing_outbound_throttled_total', 'Zdržení odchozích volání bránou podle systému a zdroje limitu', ['system', 'source'])
  readonly outboundWait = new Histogram('marketing_outbound_wait_seconds', 'Čekání odchozích volání na token a semafor podle systému a poolu', ['system', 'pool'])
  readonly trackingInstrumented = new Counter('marketing_tracking_instrumented_total', 'Zprávy s měřením podle druhu, jen se souhlasem s měřením (ADR-292)', ['kind'])
  readonly trackingEvents = new Counter('marketing_tracking_events_total', 'Zapsané události měření podle typu a označení human, machine, suspected_bot (ADR-294)', ['type', 'classification'])
  readonly trackingSignals = new Counter('marketing_tracking_signals_total', 'Signály rozpoznání strojových událostí podle typu události a signálu (ADR-294)', ['type', 'signal'])
  readonly trackingSkipped = new Counter('marketing_tracking_skipped_total', 'Nezapsané události měření podle typu a důvodu (odpojená zpráva, bez souhlasu, kvóta, chyba)', ['type', 'reason'])
  readonly trackingRejected = new Counter('marketing_tracking_rejected_total', 'Odmítnuté tokeny a odkazy měření podle důvodu (ADR-293)', ['reason'])
  readonly trackingDetached = new Counter('marketing_tracking_detached_total', 'Zprávy odpojené od odběratele odvoláním souhlasu s měřením nebo výmazem (ADR-295)')
  readonly trackingRetention = new Counter('marketing_tracking_retention_total', 'Zprávy shrnuté a smazané podle uchování (ADR-296)', ['action'])
  readonly sequenceRuns = new Counter('marketing_sequence_runs_total', 'Vstupy do řad a konce běhů podle události a důvodu, bez odběratelů (ADR-302, ADR-304)', ['event', 'reason'])
  readonly sequenceSteps = new Counter('marketing_sequence_steps_total', 'Proběhlé kroky řad podle druhu a výsledku (ADR-305)', ['kind', 'outcome'])
  readonly deliveryFrequencyCapped = new Counter('marketing_delivery_frequency_capped_total', 'Obchodní sdělení odložená stropem zpráv na odběratele podle okna (ADR-309)', ['window'])
  readonly scoringPoints = new Counter('marketing_scoring_points_total', 'Záznamy bodů skóre podle zdroje a výsledku (awarded, capped, duplicate), bez odběratelů (ADR-310)', ['source', 'outcome'])
  readonly scoringHandovers = new Counter('marketing_scoring_handovers_total', 'Předání do CRM podle způsobu (create, update) a výsledku nebo kódu zablokování (ADR-313)', ['mode', 'outcome'])
  readonly scoringHandoverDuration = new Histogram('marketing_scoring_handover_duration_seconds', 'Doba od požadavku na předání do potvrzení zápisu v CRM podle způsobu (ADR-320)', ['mode'], DELAY_BUCKETS)
  readonly scoringCrmWrites = new Counter('marketing_scoring_crm_writes_total', 'Zápisy skóre do polí CRM spravovaných integrací podle výsledku (ADR-313)', ['outcome'])
  readonly scoringResets = new Counter('marketing_scoring_resets_total', 'Vynulování skóre podle důvodu (ADR-314)', ['reason'])
  readonly providerLimit = new SetGauge('marketing_provider_limit', 'Limity účtu poskytovatele z posledního čtení (per_second, daily, sent_24h)', ['kind'])
  readonly loopRuns = new Counter('marketing_worker_loop_runs_total', 'Průchody smyček a plánovače workeru podle smyčky a výsledku (ADR-321)', ['loop', 'outcome'])
  readonly loopDuration = new Histogram('marketing_worker_loop_duration_seconds', 'Doba jednoho průchodu smyčky workeru podle smyčky', ['loop'], [0.01, 0.05, 0.1, 0.5, 1, 2.5, 5, 10, 30, 60, 120])
  readonly loopHeartbeat = new SetGauge('marketing_worker_loop_last_success_timestamp_seconds', 'Čas posledního dokončeného průchodu smyčky workeru v sekundách epochy podle smyčky (ADR-322)', ['loop'])
  readonly retentionDeleted = new Counter('marketing_retention_deleted_total', 'Položky v konečném stavu smazané úklidem podle úložiště (ADR-328)', ['kind'])
  readonly readErrors = new Counter('marketing_metrics_read_errors_total', 'Ukazatele, jejichž čtení při sběru selhalo, podle metriky', ['metric'])
  private readonly gauges = new Map<string, ReadGauge>()

  // Metriky brány odchozích volání sdíleného balíčku (ADR-255).
  outbound() {
    return {
      outboundRequest: (system: string, pool: string, statusClass: string) => this.outboundRequests.inc({ system, pool, status: statusClass }),
      outboundThrottled: (system: string, source: 'local' | 'remote') => this.outboundThrottled.inc({ system, source }),
      outboundWait: (system: string, pool: string, seconds: number) => this.outboundWait.observe({ system, pool }, seconds),
    }
  }

  gauge(g: GaugeSpec) {
    if (this.gauges.has(g.name) || this.fixed().some((m) => m.name === g.name)) throw new Error(`Metrika ${g.name} je registrovaná dvakrát`)
    this.gauges.set(g.name, new ReadGauge(g.name, g.help, g.labels, g.read))
  }

  // Průchod smyčky workeru s dobou, výsledkem a časem posledního úspěchu pro alert zastaveného workeru.
  async loop<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const started = performance.now()
    try {
      const r = await fn()
      this.loopRuns.inc({ loop: name, outcome: 'success' })
      this.loopHeartbeat.set({ loop: name }, Math.floor(Date.now() / 1000))
      return r
    } catch (e) {
      this.loopRuns.inc({ loop: name, outcome: 'error' })
      throw e
    } finally {
      this.loopDuration.observe({ loop: name }, (performance.now() - started) / 1000)
    }
  }

  private fixed(): (Counter | Histogram | SetGauge)[] {
    return Object.values(this).filter((v): v is Counter | Histogram | SetGauge => v instanceof Counter || v instanceof Histogram || v instanceof SetGauge)
  }

  // Katalog všech metrik s typem a povolenými štítky. Test ho porovná s dokumentací a s povoleným seznamem (ADR-321).
  catalog(): MetricSpec[] {
    return [...this.fixed().map((m) => m.spec()), ...[...this.gauges.values()].map((g) => g.spec())].sort((a, b) => a.name.localeCompare(b.name))
  }

  async render(): Promise<string> {
    const lines: string[] = []
    for (const m of this.fixed()) if (m !== this.readErrors) lines.push(...m.render())
    for (const g of this.gauges.values()) {
      try {
        lines.push(...(await g.collect()))
      } catch {
        this.readErrors.inc({ metric: g.name })
      }
    }
    // Chyby čtení se vypíšou až po průchodu ukazatelů, aby sběr ukázal i chybu z tohoto průchodu.
    lines.push(...this.readErrors.render())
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
