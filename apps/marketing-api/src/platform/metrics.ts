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
  private readonly gauges = new Map<string, { help: string; read: () => Promise<{ labels: Labels; value: number }[]> }>()

  gauge(name: string, help: string, read: () => Promise<{ labels: Labels; value: number }[]>) {
    this.gauges.set(name, { help, read })
  }

  async render(): Promise<string> {
    const lines: string[] = []
    for (const m of [this.httpRequests, this.httpDuration, this.inbound, this.formSubmissions, this.consentChanges, this.journalWrites, this.queueProcessed, this.messagesSent, this.crmSync, this.quotaFallback, this.tokenRejected, this.jobRuns, this.crmAttributeValues, this.erasureRequests]) lines.push(...m.render())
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
