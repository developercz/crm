import pg from 'pg'
import { SETTINGS_CHANNEL, type SettingsNotice } from './settings-version.js'
import type { Metrics } from './metrics.js'

// Cache, kterou posluchač zahazuje: oprávnění rolí, politiky a po B3 feature flagy.
export type Invalidatable = { invalidate(): void }

export type InvalidationReason = 'connect' | 'notify' | 'check'

export type SettingsListenerOptions = {
  // Odstup kontrolního dotazu na čítač verze. Zachytí ztracenou notifikaci a polootevřené spojení.
  checkSeconds?: number
  // Horní mez rostoucího odstupu při novém připojení.
  maxBackoffSeconds?: number
  // Mez pro kontrolní dotaz. Dotaz bez odpovědi znamená polootevřené spojení a vede k novému připojení.
  queryTimeoutMs?: number
  metrics?: Metrics
  log?: (message: string, err?: unknown) => void
}

const FIRST_BACKOFF_MS = 500

// Posluchač změn nastavení (ADR-136). Drží vlastní spojení mimo pool, protože LISTEN na sdíleném spojení poolu
// nefunguje. Každá notifikace na kanálu crm_settings zahodí všechny registrované cache. Selektivní zneplatnění
// podle oblasti se nedělá, cache jsou levné a jednoduchost snižuje riziko chyby. Po každém připojení, tedy i po
// obnovení ztraceného spojení, zahodí cache hned, protože notifikace z doby výpadku se nedoručí.
// Spojení musí vést přímo na Postgres, LISTEN nefunguje přes pooler v režimu transakcí.
export class SettingsListener {
  private readonly targets: Invalidatable[] = []
  private readonly checkMs: number
  private readonly maxBackoffMs: number
  private readonly queryTimeoutMs: number
  private client: pg.Client | null = null
  private version: string | null = null
  private attempt = 0
  private checkTimer: NodeJS.Timeout | null = null
  private retryTimer: NodeJS.Timeout | null = null
  private stopped = false

  constructor(
    private readonly connectionString: string,
    private readonly opts: SettingsListenerOptions = {},
  ) {
    this.checkMs = (opts.checkSeconds ?? 30) * 1000
    this.maxBackoffMs = (opts.maxBackoffSeconds ?? 30) * 1000
    this.queryTimeoutMs = opts.queryTimeoutMs ?? 10_000
  }

  register(...targets: Invalidatable[]): this {
    this.targets.push(...targets)
    return this
  }

  // Je posluchač právě připojený a poslouchá?
  get connected(): boolean {
    return this.client !== null
  }

  // První připojení. Selhání zastaví start podu, bez posluchače by změny platily až po pojistné době.
  async start(): Promise<void> {
    this.stopped = false
    await this.connect()
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.checkTimer) clearTimeout(this.checkTimer)
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.checkTimer = this.retryTimer = null
    const client = this.client
    this.client = null
    this.opts.metrics?.settingsListenerConnected(false)
    await client?.end().catch(() => {})
  }

  private async connect(): Promise<void> {
    const client = new pg.Client({ connectionString: this.connectionString, keepAlive: true, query_timeout: this.queryTimeoutMs, application_name: 'crm-settings-listener' })
    // Posluchač chyb musí existovat vždy, jinak by chyba spojení ukončila proces.
    client.on('error', (e) => this.lost(client, e))
    client.on('end', () => this.lost(client))
    client.on('notification', (n) => {
      if (client === this.client && n.channel === SETTINGS_CHANNEL) this.notified(n.payload)
    })
    try {
      await client.connect()
      await client.query(`LISTEN ${SETTINGS_CHANNEL}`)
      const version = await this.readVersion(client)
      if (this.stopped) {
        await client.end().catch(() => {})
        return
      }
      this.client = client
      this.version = version
      // Až po LISTEN: změna potvrzená po něm přijde notifikací, dřívější pokryje toto zneplatnění.
      this.invalidateAll('connect')
      this.opts.metrics?.settingsListenerConnected(true)
      this.scheduleCheck()
    } catch (e) {
      await client.end().catch(() => {})
      throw e
    }
  }

  private async readVersion(client: pg.Client): Promise<string> {
    const r = await client.query<{ version: string }>('SELECT version FROM platform.settings_version WHERE id = 1')
    if (!r.rows[0]) throw new Error('Chybí řádek platform.settings_version')
    return String(r.rows[0].version)
  }

  private notified(payload: string | undefined) {
    let notice: Partial<SettingsNotice> = {}
    try {
      notice = JSON.parse(payload ?? '{}')
    } catch {
      // Nečitelný obsah cache stejně zahodí, verzi upřesní kontrolní dotaz.
    }
    if (typeof notice.version === 'string') this.version = notice.version
    this.invalidateAll('notify')
  }

  private invalidateAll(reason: InvalidationReason) {
    for (const t of this.targets) t.invalidate()
    this.opts.metrics?.settingsInvalidated(reason)
  }

  // Ztráta spojení: chyba, ukončení serverem nebo selhání kontrolního dotazu.
  private lost(client: pg.Client, err?: unknown) {
    if (client !== this.client || this.stopped) return
    this.client = null
    if (this.checkTimer) clearTimeout(this.checkTimer)
    this.checkTimer = null
    this.opts.metrics?.settingsListenerConnected(false)
    this.opts.log?.('posluchač změn nastavení ztratil spojení', err)
    client.end().catch(() => {})
    this.scheduleReconnect()
  }

  private scheduleReconnect() {
    if (this.stopped || this.retryTimer) return
    const delay = Math.min(this.maxBackoffMs, FIRST_BACKOFF_MS * 2 ** this.attempt)
    this.attempt += 1
    this.retryTimer = setTimeout(async () => {
      this.retryTimer = null
      if (this.stopped) return
      try {
        await this.connect()
        if (this.client) {
          this.attempt = 0
          this.opts.metrics?.settingsListenerReconnected()
        }
      } catch (e) {
        this.opts.log?.('posluchač změn nastavení se nepřipojil', e)
        this.scheduleReconnect()
      }
    }, delay)
  }

  // Jeden dotaz na pod za checkSeconds, ne kontrola u každého požadavku, kterou ADR-136 zamítá.
  private scheduleCheck() {
    if (this.stopped) return
    this.checkTimer = setTimeout(async () => {
      this.checkTimer = null
      const client = this.client
      if (!client) return
      try {
        const version = await this.readVersion(client)
        if (client !== this.client) return
        if (version !== this.version) {
          this.version = version
          this.invalidateAll('check')
        }
        this.scheduleCheck()
      } catch (e) {
        this.lost(client, e)
      }
    }, this.checkMs)
  }
}
